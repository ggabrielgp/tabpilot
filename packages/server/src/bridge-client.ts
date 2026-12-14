import { randomUUID } from "node:crypto";
import net from "node:net";
import path from "node:path";
import {
  LineDecoder,
  MAX_BROWSER_TO_HOST_BYTES,
  RunResponseSchema,
  encodeLine,
  type BridgeError,
  type BrowserCommand,
  type RunResponse,
} from "@tabpilot/shared";
import { UnsafeSocketDirError, checkPrivateDir, isTabPilotPipeName } from "./paths.js";
import { openRegularFile } from "./recipes.js";

export const DEFAULT_TIMEOUT_MS = 60_000;
export const BRIDGE_UNAVAILABLE_MESSAGE = "TabPilot is not running: open Firefox with the TabPilot extension enabled";
const HOST_CLOSED_MESSAGE = "the TabPilot native host closed the connection";

/**
 * POSIX only: refuses to talk to a socket whose directory is not ours and private, so a
 * directory pre-created by another user (e.g. in a shared tmp dir) cannot impersonate the host.
 * Returns an error message, or `undefined` when it is fine to connect (including a missing directory,
 * which `net.connect` reports as "not running").
 */
async function unsafeSocketDirProblem(socketPath: string): Promise<string | undefined> {
  if (process.platform === "win32") return undefined;
  try {
    await checkPrivateDir(path.dirname(socketPath), { tighten: false });
  } catch (error) {
    if (error instanceof UnsafeSocketDirError) return `refusing to use an unsafe TabPilot socket directory: ${error.message}`;
    // ENOENT and other errors surface through the connection attempt below.
  }
  return undefined;
}

/** A pipe name is 41 characters; anything much bigger is not an endpoint file. */
const MAX_ENDPOINT_FILE_BYTES = 256;

/**
 * Reads the endpoint file the Windows host publishes: the host's random named pipe name, optionally
 * followed by one newline. Returns undefined, never throws, when the file is missing, is a symlink or
 * not a regular file (see `openRegularFile`), or does not hold exactly a TabPilot pipe name, so a
 * tampered file can never redirect the client to some other pipe.
 */
export async function readEndpointFile(file: string): Promise<string | undefined> {
  let handle;
  try {
    handle = await openRegularFile(file);
  } catch {
    return undefined;
  }
  try {
    const buffer = Buffer.alloc(MAX_ENDPOINT_FILE_BYTES + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead > MAX_ENDPOINT_FILE_BYTES) return undefined;
    const name = buffer.toString("utf8", 0, bytesRead).replace(/\r?\n$/, "");
    return isTabPilotPipeName(name) ? name : undefined;
  } catch {
    return undefined;
  } finally {
    await handle.close().catch(() => {});
  }
}

/**
 * Turns the bridge endpoint locator from `socketPath()` into something to connect to: the socket path
 * itself on POSIX, the named pipe published in the endpoint file on Windows. Undefined means no host
 * has published an endpoint, i.e. TabPilot is not running.
 */
export async function resolveBridgeEndpoint(
  endpoint: string,
  platform: NodeJS.Platform = process.platform,
): Promise<string | undefined> {
  return platform === "win32" ? readEndpointFile(endpoint) : endpoint;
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

/**
 * Client of the native host's bridge endpoint that keeps ONE connection open and reuses it for every
 * call, instead of opening a socket per call.
 *
 * - Lazy: nothing connects until the first call.
 * - Every (re)connect resolves the endpoint again and repeats the security checks (POSIX private-dir
 *   ownership, Windows endpoint file via `openRegularFile` and the pipe-name check), so a host that
 *   restarted and published a new random pipe name is picked up, and a tampered endpoint is refused.
 * - Calls are multiplexed by request id; replies are matched by id, in any order.
 * - Each call has its own timeout; a timed-out call's late reply is dropped without touching others.
 * - If the connection drops, all in-flight calls fail (`extension_unavailable`/`bridge_unavailable`)
 *   and the next call reconnects.
 *
 * Methods never throw: failures come back as error responses.
 */
export class BridgeClient {
  private connection?: Connection;
  private connecting?: Promise<Connection | Failure>;
  /** Bumped by `close()` so a connection attempt that was in flight is discarded. */
  private epoch = 0;

  constructor(private readonly endpoint: string) {}

  /** Runs a saved recipe on the host and waits for the matching response. */
  runRecipe(
    name: string,
    args: Record<string, unknown>,
    { timeoutMs = DEFAULT_TIMEOUT_MS }: { timeoutMs?: number } = {},
  ): Promise<RunResponse> {
    return this.request((id) => ({ id, type: "run", name, args }), timeoutMs, "the recipe");
  }

  /** Sends one live browser command to the host and waits for the matching response. */
  runBrowserCommand(
    command: BrowserCommand,
    { timeoutMs = DEFAULT_TIMEOUT_MS }: { timeoutMs?: number } = {},
  ): Promise<RunResponse> {
    return this.request((id) => ({ id, type: "browser", command }), timeoutMs, "the browser command");
  }

  /** Drops the connection (failing anything in flight). The client stays usable: the next call reconnects. */
  close(): void {
    this.epoch += 1;
    this.connection?.shutdown("bridge_unavailable", "the TabPilot bridge client was closed");
  }

  private request(payload: (id: string) => Record<string, unknown>, timeoutMs: number, subject: string): Promise<RunResponse> {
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
      // Covers connecting too: a connection that never completes must not hang the call.
      const timer = setTimeout(() => failWith("timeout", `${subject} did not finish within ${timeoutMs} ms`), timeoutMs);

      void this.acquire().then((result) => {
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

  private acquire(): Promise<Connection | Failure> {
    if (this.connection && !this.connection.closed) return Promise.resolve(this.connection);
    this.connecting ??= this.connect().finally(() => {
      this.connecting = undefined;
    });
    return this.connecting;
  }

  /** Resolves the endpoint, runs the security checks and connects. Runs on every (re)connect. */
  private async connect(): Promise<Connection | Failure> {
    const epoch = this.epoch;
    const problem = await unsafeSocketDirProblem(this.endpoint);
    if (problem) return { code: "bridge_unavailable", message: problem };
    const target = await resolveBridgeEndpoint(this.endpoint);
    if (!target) return { code: "bridge_unavailable", message: BRIDGE_UNAVAILABLE_MESSAGE };
    return new Promise((resolve) => {
      const socket = net.connect(target);
      const onError = (error: NodeJS.ErrnoException) => {
        socket.destroy();
        resolve(connectFailure(error));
      };
      socket.once("error", onError);
      socket.once("connect", () => {
        socket.off("error", onError);
        if (epoch !== this.epoch) {
          socket.destroy();
          return resolve({ code: "bridge_unavailable", message: "the TabPilot bridge client was closed" });
        }
        const connection = new Connection(socket, () => {
          if (this.connection === connection) this.connection = undefined;
        });
        this.connection = connection;
        resolve(connection);
      });
    });
  }
}

/**
 * One-shot helpers: open a connection, make one call, close it. For callers that do not hold a
 * `BridgeClient` (the MCP server entry point does, to reuse one connection across calls).
 */
export async function runRecipe(
  socketPath: string,
  name: string,
  args: Record<string, unknown>,
  options: { timeoutMs?: number } = {},
): Promise<RunResponse> {
  const client = new BridgeClient(socketPath);
  try {
    return await client.runRecipe(name, args, options);
  } finally {
    client.close();
  }
}

export async function runBrowserCommand(
  socketPath: string,
  command: BrowserCommand,
  options: { timeoutMs?: number } = {},
): Promise<RunResponse> {
  const client = new BridgeClient(socketPath);
  try {
    return await client.runBrowserCommand(command, options);
  } finally {
    client.close();
  }
}
