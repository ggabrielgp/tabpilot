import { randomUUID } from "node:crypto";
import { lstat, readdir, unlink } from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import {
  HostEntrySchema,
  LineDecoder,
  MAX_BROWSER_TO_HOST_BYTES,
  RunResponseSchema,
  StateStreamEventSchema,
  encodeLine,
  type BridgeError,
  type BrowserCommand,
  type BrowserInfo,
  type HostEntry,
  type RunResponse,
  type StateStreamEvent,
} from "@tabpilot/shared";
import type { LivePageEntry } from "./live-state.js";
import { UnsafeSocketDirError, checkPrivateDir, hostSocketPath, hostsDir, isTabPilotPipeName } from "./paths.js";
import { openRegularFile } from "./recipes.js";

export const DEFAULT_TIMEOUT_MS = 60_000;
/** The browsers TabPilot has a native messaging manifest for (install.ts); Arc is macOS-only and not named here. */
export const SUPPORTED_BROWSER_NAMES = ["Firefox", "Chrome", "Edge", "Brave", "Opera", "Vivaldi", "Chromium"] as const;
export const BRIDGE_UNAVAILABLE_MESSAGE = `TabPilot is not running: open a supported browser (${SUPPORTED_BROWSER_NAMES.slice(0, -1).join(", ")} or ${SUPPORTED_BROWSER_NAMES.at(-1)}) with the TabPilot extension enabled and connected`;
const HOST_CLOSED_MESSAGE = "the TabPilot native host closed the connection";

/**
 * Refuses to use a run directory (or its `hosts` subdirectory) that is not ours and private, so a
 * directory pre-created by another user (e.g. in a shared tmp dir) cannot impersonate a host. POSIX only:
 * Windows has no uid or mode bits, and the per-user profile ACL covers the directory.
 * Returns an error message, or `undefined` when it is fine to go on (including a missing directory, which
 * simply means no host has registered: "not running").
 */
async function unsafeRunDirProblem(run: string): Promise<string | undefined> {
  if (process.platform === "win32") return undefined;
  for (const dir of [run, hostsDir(run)]) {
    try {
      await checkPrivateDir(dir, { tighten: false });
    } catch (error) {
      if (error instanceof UnsafeSocketDirError) return `refusing to use an unsafe TabPilot run directory: ${error.message}`;
      // ENOENT and other errors surface as "no hosts" below.
    }
  }
  return undefined;
}

/** An entry is a few hundred bytes; anything much bigger is not one. */
const MAX_ENTRY_FILE_BYTES = 4096;
const ENTRY_FILE_PATTERN = /^([0-9a-f]{16})\.json$/;

/**
 * Whether `endpoint` is the one endpoint host `hostId` may have: a TabPilot random pipe name on Windows,
 * `<run>/<hostId>.sock` on POSIX. Nothing else is ever connected to, so a tampered entry cannot redirect
 * the client to some other pipe or socket.
 */
export function isAllowedHostEndpoint(endpoint: string, hostId: string, run: string): boolean {
  return process.platform === "win32" ? isTabPilotPipeName(endpoint) : endpoint === hostSocketPath(run, hostId);
}

/**
 * Reads one registry entry. Returns undefined, never throws, when the file is missing, is a symlink or not a
 * regular file (see `openRegularFile`), is too big, is not valid JSON of the expected shape, names a different
 * host than its file name does, or names an endpoint that is not that host's own.
 */
async function readHostEntryFile(file: string, hostId: string, run: string): Promise<HostEntry | undefined> {
  let handle;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      handle = await openRegularFile(file);
      break;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      // On Windows, concurrent atomic rename(tmp, target) by a live host can transiently return
      // EPERM/EBUSY/EACCES/ENOENT for a few milliseconds; retry briefly before skipping the entry.
      if (attempt < 3 && (code === "EPERM" || code === "EBUSY" || code === "EACCES" || code === "ENOENT")) {
        await new Promise((r) => setTimeout(r, 10));
        continue;
      }
      return undefined;
    }
  }
  if (!handle) return undefined;
  try {
    const buffer = Buffer.alloc(MAX_ENTRY_FILE_BYTES + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead > MAX_ENTRY_FILE_BYTES) return undefined;
    const parsed = HostEntrySchema.safeParse(JSON.parse(buffer.toString("utf8", 0, bytesRead)));
    if (!parsed.success || parsed.data.hostId !== hostId) return undefined;
    return isAllowedHostEndpoint(parsed.data.endpoint, hostId, run) ? parsed.data : undefined;
  } catch {
    return undefined;
  } finally {
    await handle.close().catch(() => {});
  }
}

/** Reads one registry entry by host id (used by the host to find its own entry again). */
export function readHostEntry(run: string, hostId: string): Promise<HostEntry | undefined> {
  return readHostEntryFile(path.join(hostsDir(run), `${hostId}.json`), hostId, run);
}

/**
 * Every well-formed entry in `<run>/hosts`, validated again here: nothing is trusted just because it sits in
 * the directory. A hosts directory that is a symlink or junction yields nothing. Entries that are refused are
 * left alone (only `pruneHostEntry` deletes, and only entries that were valid and whose host is gone).
 */
export async function readHostEntries(run: string): Promise<HostEntry[]> {
  const dir = hostsDir(run);
  let names: string[];
  try {
    const info = await lstat(dir);
    if (info.isSymbolicLink() || !info.isDirectory()) return [];
    names = await readdir(dir);
  } catch {
    return [];
  }
  const entries = await Promise.all(
    names.map(async (name) => {
      const match = ENTRY_FILE_PATTERN.exec(name);
      return match ? readHostEntryFile(path.join(dir, name), match[1]!, run) : undefined;
    }),
  );
  return entries.filter((entry): entry is HostEntry => entry !== undefined);
}

/** Connects once to `endpoint`: `dead` when nothing listens there any more, `error` when it could not be told. */
export function probeEndpoint(endpoint: string): Promise<"alive" | "dead" | "error"> {
  return new Promise((resolve) => {
    const probe = net.connect(endpoint);
    probe.once("connect", () => {
      probe.destroy();
      resolve("alive");
    });
    probe.once("error", (error: NodeJS.ErrnoException) => {
      probe.destroy();
      resolve(error.code === "ENOENT" || error.code === "ECONNREFUSED" ? "dead" : "error");
    });
  });
}

/** Deletes the entry of a host that is gone, plus its leftover socket file on POSIX (only if it is a socket). */
async function pruneHostEntry(run: string, entry: HostEntry): Promise<void> {
  await unlink(path.join(hostsDir(run), `${entry.hostId}.json`)).catch(() => {});
  if (process.platform === "win32") return;
  const socket = hostSocketPath(run, entry.hostId);
  const info = await lstat(socket).catch(() => undefined);
  if (info?.isSocket()) await unlink(socket).catch(() => {});
}

type Failure = { code: BridgeError["code"]; message: string };

/** Handlers of one in-flight request, as registered on its connection. */
interface InFlight {
  /** A reply carrying this request's id arrived. */
  resolve(response: RunResponse): void;
  /** The connection went away (or sent garbage) before a reply arrived. */
  fail(code: BridgeError["code"], message: string): void;
}

/** Failure for a connection attempt that did not get as far as a connection. */
function connectFailure(error: NodeJS.ErrnoException): Failure {
  if (error.code === "ENOENT" || error.code === "ECONNREFUSED") return { code: "bridge_unavailable", message: BRIDGE_UNAVAILABLE_MESSAGE };
  return { code: "bridge_unavailable", message: `cannot reach the TabPilot native host: ${error.message}` };
}

/**
 * One live connection to the native host. Requests are multiplexed on it by request id: any number may
 * be in flight, replies may arrive in any order. When the connection ends for any reason (host gone,
 * reset, corrupt stream, close()) every in-flight request fails and the connection is unusable; the
 * owning `BridgeClient` opens a fresh one for the next call.
 *
 * The socket is unref'd while nothing is in flight, so an idle connection never keeps the process alive.
 */
class Connection {
  closed = false;
  private readonly pending = new Map<string, InFlight>();
  private readonly decoder = new LineDecoder(MAX_BROWSER_TO_HOST_BYTES);

  constructor(
    private readonly socket: net.Socket,
    private readonly onClosed: () => void,
  ) {
    socket.unref();
    socket.on("data", (chunk) => this.onData(chunk));
    socket.on("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "ECONNRESET" || error.code === "EPIPE") this.shutdown("extension_unavailable", HOST_CLOSED_MESSAGE);
      else this.shutdown("bridge_unavailable", `cannot reach the TabPilot native host: ${error.message}`);
    });
    socket.on("close", () => this.shutdown("extension_unavailable", HOST_CLOSED_MESSAGE));
  }

  /** Registers an in-flight request; false when the connection already ended. */
  track(id: string, handlers: InFlight): boolean {
    if (this.closed) return false;
    if (this.pending.size === 0) this.socket.ref();
    this.pending.set(id, handlers);
    return true;
  }

  /** Stops waiting for `id` (answered, timed out or failed); a later reply for it is dropped. */
  forget(id: string): void {
    this.pending.delete(id);
    if (this.pending.size === 0 && !this.closed) this.socket.unref();
  }

  write(text: string): void {
    this.socket.write(text);
  }

  /** Ends the connection and fails everything still in flight. Idempotent. */
  shutdown(code: BridgeError["code"], message: string): void {
    if (this.closed) return;
    this.closed = true;
    this.onClosed();
    const inFlight = [...this.pending.values()];
    this.pending.clear();
    this.socket.destroy();
    for (const handlers of inFlight) handlers.fail(code, message);
  }

  private onData(chunk: Buffer): void {
    let messages: unknown[];
    try {
      messages = this.decoder.push(chunk);
    } catch (error) {
      // The byte stream cannot be trusted any more: drop the connection, not just one call.
      return this.shutdown("internal", `invalid reply from the native host: ${(error as Error).message}`);
    }
    for (const message of messages) {
      const parsed = RunResponseSchema.safeParse(message);
      if (!parsed.success) {
        const rawId = (message as { id?: unknown } | null)?.id;
        const handlers = typeof rawId === "string" ? this.pending.get(rawId) : undefined;
        handlers?.fail("internal", "invalid reply from the native host");
        continue;
      }
      let handlers = this.pending.get(parsed.data.id);
      // "?" answers a request the host could not parse at all: only attributable when one request is in flight.
      if (!handlers && parsed.data.id === "?" && this.pending.size === 1) handlers = [...this.pending.values()][0];
      // Anything else is a late reply to a call that already timed out: dropped.
      handlers?.resolve(parsed.data);
    }
  }
}

/** Where a call may be sent, besides the default. */
export interface RouteOptions {
  /** Per-call timeout in milliseconds. */
  timeoutMs?: number;
  /** Which browser to use: a host id from `listBrowsers()` or a browser name ("chrome", "edge", "firefox", ...). Default: the most recently active. */
  browser?: string;
}

/** One connected browser, as `listBrowsers()` reports it. */
export interface BrowserSummary {
  /** The host id: pass it as `browser` to route to exactly this one. */
  id: string;
  /** What the extension reported; absent until it has identified itself. */
  browser?: BrowserInfo;
  pid: number;
  startedAt: number;
  /** Epoch milliseconds of the last request routed to it (by any client) or of its identification. */
  lastActiveAt: number;
  /** Whether a call without a `browser` selector would go here. */
  isDefault: boolean;
}

/** Cached live page state returned by `BridgeClient.getLiveState()`. */
export interface LiveStateQueryResult {
  entry: LivePageEntry | null;
  tabs: LivePageEntry[];
}

/** Reactive live-state subscription returned by `BridgeClient.subscribeState()`. */
export interface StateSubscription {
  current: LivePageEntry | null;
  close(): void;
  waitForNext(options?: { tabId?: number; afterSeq?: number; timeoutMs?: number }): Promise<StateStreamEvent | null>;
}

type ConnectResult = Connection | { failure: Failure; stale: boolean };

/**
 * Client of the native hosts' bridge endpoints. Every browser with the extension connected runs its own host,
 * which registers `<run>/hosts/<hostId>.json`; the client discovers them there, keeps ONE multiplexed connection
 * per host and reuses it for every call to that host, instead of opening a socket per call.
 *
 * - Lazy: nothing connects until the first call.
 * - Routing: a call goes to the browser named by `browser` (a host id, or a name such as "chrome"; the most
 *   recently active one when several share a name) or, by default, to the most recently active browser.
 *   An explicit selector never falls back to another browser.
 * - Every (re)connect re-reads the registry and repeats the security checks (POSIX private-directory
 *   ownership, entry files via `openRegularFile`, the endpoint must be that host's own pipe name or socket), so
 *   a host that restarted is picked up and a tampered entry is refused.
 * - A host that is gone (nothing listens on its endpoint) is pruned from the registry when it is met.
 * - Calls are multiplexed by request id; replies are matched by id, in any order.
 * - Each call has its own timeout; a timed-out call's late reply is dropped without touching others.
 * - If a connection drops, its in-flight calls fail (`extension_unavailable`/`bridge_unavailable`) and the next
 *   call to that browser reconnects.
 *
 * Methods never throw: failures come back as error responses.
 */
export class BridgeClient {
  private readonly connections = new Map<string, Connection>();
  private readonly connecting = new Map<string, Promise<ConnectResult>>();
  private readonly subscriptions = new Set<() => void>();
  /** When this client last routed a call to each host: it counts as activity before the host's own entry catches up. */
  private readonly lastUsed = new Map<string, number>();
  /** Monotonic routing order within this client so same-tick activity (e.g. Windows 15.6 ms clock) breaks ties cleanly. */
  private readonly lastUsedOrder = new Map<string, number>();
  private useSeq = 0;
  /** Bumped by `close()` so a connection attempt that was in flight is discarded. */
  private epoch = 0;
  /** Calls pick their browser one at a time, in call order, so requests reach a host in the order they were made. */
  private routing: Promise<unknown> = Promise.resolve();

  /** `runDir` is the per-user run directory (paths.ts `runDir()`), where the hosts register. */
  constructor(private readonly runDir: string) {}

  /** Runs a saved recipe on the host and waits for the matching response. */
  runRecipe(name: string, args: Record<string, unknown>, options: RouteOptions = {}): Promise<RunResponse> {
    return this.request((id) => ({ id, type: "run", name, args }), options, "the recipe");
  }

  /** Sends one live browser command to the host and waits for the matching response. */
  runBrowserCommand(command: BrowserCommand, options: RouteOptions = {}): Promise<RunResponse> {
    return this.request((id) => ({ id, type: "browser", command }), options, "the browser command");
  }

  /** Queries the host's in-RAM cached live page state with zero extension round-trip. */
  async getLiveState(tabId?: number, selector?: string): Promise<LiveStateQueryResult> {
    const response = await this.request(
      (id) => (tabId !== undefined ? { id, type: "get_live_state", tabId } : { id, type: "get_live_state" }),
      selector !== undefined ? { browser: selector } : {},
      "the live state query",
    );
    if (!response.ok || typeof response.result !== "object" || response.result === null) {
      return { entry: null, tabs: [] };
    }
    const result = response.result as { entry?: LivePageEntry | null; tabs?: LivePageEntry[] };
    return {
      entry: result.entry ?? null,
      tabs: Array.isArray(result.tabs) ? result.tabs : [],
    };
  }

  /**
   * Opens a persistent local IPC connection to the selected host and subscribes to reactive live page state events.
   */
  async subscribeState(options?: {
    tabId?: number;
    browser?: string;
    onEvent?: (event: StateStreamEvent) => void;
  }): Promise<StateSubscription> {
    const connected = await this.connectDedicatedSocket(options?.browser);
    if ("code" in connected) {
      throw new Error(connected.message);
    }
    const { socket } = connected;
    const decoder = new LineDecoder(MAX_BROWSER_TO_HOST_BYTES);
    const id = randomUUID();

    type Waiter = {
      tabId: number | undefined;
      afterSeq: number | undefined;
      resolve: (event: StateStreamEvent | null) => void;
      timer: ReturnType<typeof setTimeout> | undefined;
    };

    const waiters = new Set<Waiter>();
    const latestStateByTab = new Map<number, Extract<StateStreamEvent, { event: "page_state" }>>();
    let closed = false;
    let current: LivePageEntry | null = null;
    let handshakeResolved = false;
    let resolveHandshake!: (initial: LivePageEntry | null) => void;
    let rejectHandshake!: (error: Error) => void;
    const handshake = new Promise<LivePageEntry | null>((resolve, reject) => {
      resolveHandshake = resolve;
      rejectHandshake = reject;
    });

    const cleanup = () => {
      if (closed) return;
      closed = true;
      this.subscriptions.delete(cleanup);
      for (const waiter of [...waiters]) {
        waiters.delete(waiter);
        if (waiter.timer) clearTimeout(waiter.timer);
        waiter.resolve(null);
      }
      if (!handshakeResolved) {
        handshakeResolved = true;
        rejectHandshake(new Error(HOST_CLOSED_MESSAGE));
      }
      socket.destroy();
    };
    this.subscriptions.add(cleanup);

    const matchesWaiter = (waiter: Waiter, event: StateStreamEvent): boolean => {
      if (waiter.tabId !== undefined && event.tabId !== waiter.tabId) return false;
      if (event.event === "page_closed") return true;
      if (waiter.afterSeq !== undefined && event.seq <= waiter.afterSeq) return false;
      return true;
    };

    const dispatchStateEvent = (event: StateStreamEvent) => {
      if (event.event === "page_state") {
        latestStateByTab.set(event.tabId, event);
        if (options?.tabId === undefined || options.tabId === event.tabId) {
          current = {
            tabId: event.tabId,
            seq: event.seq,
            timestamp: event.timestamp,
            updatedAt: Date.now(),
            snapshot: event.snapshot,
          };
        }
      } else {
        latestStateByTab.delete(event.tabId);
        if (current?.tabId === event.tabId) {
          current = null;
        }
      }

      if (options?.onEvent) {
        try {
          options.onEvent(event);
        } catch {
          // Isolate callback errors from socket stream handling.
        }
      }

      for (const waiter of [...waiters]) {
        if (!matchesWaiter(waiter, event)) continue;
        waiters.delete(waiter);
        if (waiter.timer) clearTimeout(waiter.timer);
        waiter.resolve(event);
      }
      if (waiters.size === 0 && !closed) socket.unref();
    };

    socket.on("data", (chunk) => {
      let messages: unknown[];
      try {
        messages = decoder.push(chunk);
      } catch (error) {
        if (!handshakeResolved) {
          handshakeResolved = true;
          rejectHandshake(new Error(`invalid reply from the native host: ${(error as Error).message}`));
        }
        cleanup();
        return;
      }
      for (const message of messages) {
        const parsedEvent = StateStreamEventSchema.safeParse(message);
        if (parsedEvent.success) {
          dispatchStateEvent(parsedEvent.data);
          continue;
        }
        if (!handshakeResolved) {
          const parsedRes = RunResponseSchema.safeParse(message);
          if (parsedRes.success && parsedRes.data.id === id) {
            handshakeResolved = true;
            if (!parsedRes.data.ok) {
              rejectHandshake(new Error(parsedRes.data.error.message));
              cleanup();
              return;
            }
            const result = parsedRes.data.result as { current?: LivePageEntry | null } | undefined;
            current = result?.current ?? null;
            socket.unref();
            resolveHandshake(current);
          }
        }
      }
    });

    socket.on("error", () => cleanup());
    socket.on("close", () => cleanup());

    const handshakeTimer = setTimeout(() => {
      if (!handshakeResolved) {
        handshakeResolved = true;
        rejectHandshake(new Error(`subscribe_state did not finish within ${DEFAULT_TIMEOUT_MS} ms`));
        cleanup();
      }
    }, DEFAULT_TIMEOUT_MS);

    try {
      socket.write(
        encodeLine(options?.tabId !== undefined ? { id, type: "subscribe_state", tabId: options.tabId } : { id, type: "subscribe_state" }),
      );
      await handshake;
    } finally {
      clearTimeout(handshakeTimer);
    }

    return {
      get current() {
        return current;
      },
      set current(value: LivePageEntry | null) {
        current = value;
      },
      close() {
        cleanup();
      },
      waitForNext(waitOptions?: { tabId?: number; afterSeq?: number; timeoutMs?: number }): Promise<StateStreamEvent | null> {
        if (closed) return Promise.resolve(null);
        const targetTabId = waitOptions?.tabId ?? options?.tabId;
        const afterSeq = waitOptions?.afterSeq;
        if (afterSeq !== undefined) {
          if (targetTabId !== undefined) {
            const latest = latestStateByTab.get(targetTabId);
            if (latest && latest.seq > afterSeq) return Promise.resolve(latest);
          } else {
            for (const latest of latestStateByTab.values()) {
              if (latest.seq > afterSeq) return Promise.resolve(latest);
            }
          }
        }
        return new Promise<StateStreamEvent | null>((resolve) => {
          const waiter: Waiter = {
            tabId: targetTabId,
            afterSeq,
            resolve,
            timer: undefined,
          };
          const timeoutMs = waitOptions?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
          waiter.timer = setTimeout(() => {
            waiters.delete(waiter);
            if (waiters.size === 0 && !closed) socket.unref();
            resolve(null);
          }, timeoutMs);
          if (waiters.size === 0) socket.ref();
          waiters.add(waiter);
        });
      },
    };
  }

  /**
   * The browsers that are connected right now, most recently active first. Entries whose host is gone are
   * pruned. Empty when nothing is connected (or when the run directory is not safe to use).
   */
  async listBrowsers(): Promise<BrowserSummary[]> {
    if (await unsafeRunDirProblem(this.runDir)) return [];
    const entries = await readHostEntries(this.runDir);
    const alive = await Promise.all(
      entries.map(async (entry) => {
        const connection = this.connections.get(entry.hostId);
        if (connection && !connection.closed) return true;
        const state = await probeEndpoint(entry.endpoint);
        if (state === "dead") await pruneHostEntry(this.runDir, entry);
        return state === "alive";
      }),
    );
    return this.rank(entries.filter((_, index) => alive[index])).map((entry, index) => ({
      id: entry.hostId,
      ...(entry.browser ? { browser: entry.browser } : {}),
      pid: entry.pid,
      startedAt: entry.startedAt,
      lastActiveAt: this.activity(entry),
      isDefault: index === 0,
    }));
  }

  /** Drops every connection (failing anything in flight). The client stays usable: the next call reconnects. */
  close(): void {
    this.epoch += 1;
    for (const unsub of [...this.subscriptions]) {
      unsub();
    }
    this.subscriptions.clear();
    for (const connection of [...this.connections.values()]) {
      connection.shutdown("bridge_unavailable", "the TabPilot bridge client was closed");
    }
  }

  private activity(entry: HostEntry): number {
    return Math.max(entry.lastActiveAt, this.lastUsed.get(entry.hostId) ?? 0);
  }

  /** Most recently active first; ties go to this client's most recently routed host, then newer host, then lower id. */
  private rank(entries: HostEntry[]): HostEntry[] {
    return [...entries].sort(
      (a, b) =>
        this.activity(b) - this.activity(a) ||
        (this.lastUsedOrder.get(b.hostId) ?? 0) - (this.lastUsedOrder.get(a.hostId) ?? 0) ||
        b.startedAt - a.startedAt ||
        a.hostId.localeCompare(b.hostId),
    );
  }

  private request(payload: (id: string) => Record<string, unknown>, options: RouteOptions, subject: string): Promise<RunResponse> {
    const { timeoutMs = DEFAULT_TIMEOUT_MS, browser } = options;
    const id = randomUUID();
    return new Promise((resolve) => {
      let settled = false;
      let connection: Connection | undefined;
      const finish = (response: RunResponse) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        connection?.forget(id);
        resolve(response);
      };
      const failWith = (code: BridgeError["code"], message: string) => finish({ id, ok: false, error: { code, message } });
      // Covers discovering and connecting too: a connection that never completes must not hang the call.
      const timer = setTimeout(() => failWith("timeout", `${subject} did not finish within ${timeoutMs} ms`), timeoutMs);

      const routed = this.routing.then(() => this.acquire(browser));
      this.routing = routed.catch(() => {});
      void routed.then((result) => {
        if (settled) return;
        if (!(result instanceof Connection)) return failWith(result.code, result.message);
        connection = result;
        const tracked = connection.track(id, {
          resolve: (response) => finish({ ...response, id }),
          fail: failWith,
        });
        if (!tracked) return failWith("extension_unavailable", HOST_CLOSED_MESSAGE);
        try {
          connection.write(encodeLine(payload(id)));
        } catch (error) {
          failWith("internal", `could not send the request: ${(error as Error).message}`);
        }
      });
    });
  }

  /** Opens a dedicated socket to the selected host using the same security & routing checks as `acquire`. */
  private async connectDedicatedSocket(selector?: string): Promise<{ socket: net.Socket; hostId: string } | Failure> {
    const epoch = this.epoch;
    const problem = await unsafeRunDirProblem(this.runDir);
    if (problem) return { code: "bridge_unavailable", message: problem };

    const wanted = selector?.trim().toLowerCase();
    let entries = await readHostEntries(this.runDir);
    const tried = new Set<string>();
    let failure: Failure | undefined;
    for (;;) {
      const next = this.rank(entries).find(
        (entry) => !tried.has(entry.hostId) && (wanted === undefined || entry.hostId === wanted || entry.browser?.name === wanted),
      );
      if (!next) break;
      tried.add(next.hostId);
      const result = await new Promise<{ socket: net.Socket } | { failure: Failure; stale: boolean }>((resolve) => {
        const socket = net.connect(next.endpoint);
        const onError = (error: NodeJS.ErrnoException) => {
          socket.destroy();
          resolve({ failure: connectFailure(error), stale: error.code === "ENOENT" || error.code === "ECONNREFUSED" });
        };
        socket.once("error", onError);
        socket.once("connect", () => {
          socket.off("error", onError);
          if (epoch !== this.epoch) {
            socket.destroy();
            return resolve({ failure: { code: "bridge_unavailable", message: "the TabPilot bridge client was closed" }, stale: false });
          }
          resolve({ socket });
        });
      });
      if ("socket" in result) {
        const maxActivity = entries.reduce((max, entry) => Math.max(max, this.activity(entry)), 0);
        this.lastUsed.set(next.hostId, Math.max(Date.now(), maxActivity + 1));
        this.lastUsedOrder.set(next.hostId, ++this.useSeq);
        return { socket: result.socket, hostId: next.hostId };
      }
      if (result.stale) {
        await pruneHostEntry(this.runDir, next);
        entries = entries.filter((entry) => entry.hostId !== next.hostId);
      } else {
        failure = result.failure;
      }
    }
    if (failure) return failure;
    if (entries.length === 0) return { code: "bridge_unavailable", message: BRIDGE_UNAVAILABLE_MESSAGE };
    const connected = this.rank(entries)
      .map((entry) => `${entry.browser ? `${entry.browser.name} ${entry.browser.version}` : "unidentified browser"} (id ${entry.hostId})`)
      .join(", ");
    return { code: "invalid_request", message: `no connected browser matches ${JSON.stringify(selector)}; connected browsers: ${connected}` };
  }

  /** Picks the browser for a call and returns its live connection, connecting if needed. */
  private async acquire(selector?: string): Promise<Connection | Failure> {
    const epoch = this.epoch;
    const problem = await unsafeRunDirProblem(this.runDir);
    if (problem) return { code: "bridge_unavailable", message: problem };

    const wanted = selector?.trim().toLowerCase();
    let entries = await readHostEntries(this.runDir);
    const tried = new Set<string>();
    let failure: Failure | undefined;
    for (;;) {
      const next = this.rank(entries).find(
        (entry) => !tried.has(entry.hostId) && (wanted === undefined || entry.hostId === wanted || entry.browser?.name === wanted),
      );
      if (!next) break;
      tried.add(next.hostId);
      const result = await this.connectTo(next, epoch);
      if (result instanceof Connection) {
        const maxActivity = entries.reduce((max, entry) => Math.max(max, this.activity(entry)), 0);
        this.lastUsed.set(next.hostId, Math.max(Date.now(), maxActivity + 1));
        this.lastUsedOrder.set(next.hostId, ++this.useSeq);
        return result;
      }
      if (result.stale) {
        await pruneHostEntry(this.runDir, next);
        entries = entries.filter((entry) => entry.hostId !== next.hostId);
      } else {
        failure = result.failure;
      }
    }
    if (failure) return failure;
    if (entries.length === 0) return { code: "bridge_unavailable", message: BRIDGE_UNAVAILABLE_MESSAGE };
    const connected = this.rank(entries)
      .map((entry) => `${entry.browser ? `${entry.browser.name} ${entry.browser.version}` : "unidentified browser"} (id ${entry.hostId})`)
      .join(", ");
    return { code: "invalid_request", message: `no connected browser matches ${JSON.stringify(selector)}; connected browsers: ${connected}` };
  }

  /** The live connection to `entry`'s host, opening (and sharing) one if there is none. */
  private connectTo(entry: HostEntry, epoch: number): Promise<ConnectResult> {
    const existing = this.connections.get(entry.hostId);
    if (existing && !existing.closed) return Promise.resolve(existing);
    let pending = this.connecting.get(entry.hostId);
    if (!pending) {
      pending = this.connect(entry, epoch).finally(() => {
        this.connecting.delete(entry.hostId);
      });
      this.connecting.set(entry.hostId, pending);
    }
    return pending;
  }

  private connect(entry: HostEntry, epoch: number): Promise<ConnectResult> {
    return new Promise((resolve) => {
      const socket = net.connect(entry.endpoint);
      const onError = (error: NodeJS.ErrnoException) => {
        socket.destroy();
        resolve({ failure: connectFailure(error), stale: error.code === "ENOENT" || error.code === "ECONNREFUSED" });
      };
      socket.once("error", onError);
      socket.once("connect", () => {
        socket.off("error", onError);
        if (epoch !== this.epoch) {
          socket.destroy();
          return resolve({ failure: { code: "bridge_unavailable", message: "the TabPilot bridge client was closed" }, stale: false });
        }
        const connection = new Connection(socket, () => {
          if (this.connections.get(entry.hostId) === connection) this.connections.delete(entry.hostId);
        });
        this.connections.set(entry.hostId, connection);
        resolve(connection);
      });
    });
  }
}

/**
 * One-shot helpers: open a connection, make one call, close it. For callers that do not hold a
 * `BridgeClient` (the MCP server entry point does, to reuse its connections across calls).
 */
export async function runRecipe(
  runDir: string,
  name: string,
  args: Record<string, unknown>,
  options: RouteOptions = {},
): Promise<RunResponse> {
  const client = new BridgeClient(runDir);
  try {
    return await client.runRecipe(name, args, options);
  } finally {
    client.close();
  }
}

export async function runBrowserCommand(runDir: string, command: BrowserCommand, options: RouteOptions = {}): Promise<RunResponse> {
  const client = new BridgeClient(runDir);
  try {
    return await client.runBrowserCommand(command, options);
  } finally {
    client.close();
  }
}
