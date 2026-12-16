import {
  BrowserInfoSchema,
  HostResponseSchema,
  NativeBrowserSchema,
  NativeRunSchema,
  PageClosedPushEventSchema,
  PageStatePushEventSchema,
  RecipeSchema,
  UserConfigSchema,
  type BrowserInfo,
  type HostRequest,
  type Recipe,
  type RunResponse,
  type UserConfig,
  type UserConfigInput,
} from "@tabpilot/shared";
import type { AgentSpace } from "./agent-space.js";
import { runRecipe, type TabDriver } from "./run.js";

/** Native messaging host name; must match the host manifest's "name". */
export const NATIVE_HOST = "tabpilot";

/**
 * Handles one message from the native host. Both recipes and live browser
 * commands are re-validated here (defense in depth: the extension does not
 * trust the host's validation). Returns undefined for messages without an id.
 */
export async function handleNativeMessage(
  message: unknown,
  driver: TabDriver,
  agentSpace?: Pick<AgentSpace, "execute">,
): Promise<RunResponse | undefined> {
  const id = (message as { id?: unknown } | null)?.id;
  if (typeof id !== "string" || id === "") return undefined;

  if ((message as { type?: unknown } | null)?.type === "browser") {
    const parsed = NativeBrowserSchema.safeParse(message);
    if (!parsed.success) {
      const detail = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
      return { id, ok: false, error: { code: "invalid_request", message: `invalid browser message: ${detail}` } };
    }
    if (!agentSpace) {
      return { id, ok: false, error: { code: "internal", message: "live agent space is not available" } };
    }
    const outcome = await agentSpace.execute(parsed.data.command);
    return outcome.ok ? { id, ok: true, result: outcome.result } : { id, ok: false, error: outcome.error };
  }

  const parsed = NativeRunSchema.safeParse(message);
  if (!parsed.success) {
    const detail = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
    return { id, ok: false, error: { code: "invalid_request", message: `invalid run message: ${detail}` } };
  }
  const outcome = await runRecipe(parsed.data.recipe, parsed.data.args, driver);
  return outcome.ok ? { id, ok: true, result: outcome.result } : { id, ok: false, error: outcome.error };
}

export interface NativePortLike {
  postMessage(message: unknown): void;
}

/**
 * Validates and posts a fire-and-forget live DOM snapshot push event to the native host (S2, S5).
 * Returns true if posted, false if no port is connected, validation fails, or posting throws.
 */
export function pushPageState(
  port: NativePortLike | undefined,
  tabId: number,
  seq: number,
  snapshot: Record<string, unknown>,
  timestamp = Date.now(),
): boolean {
  if (!port) return false;
  const parsed = PageStatePushEventSchema.safeParse({
    type: "page_state",
    tabId,
    seq,
    timestamp,
    snapshot,
  });
  if (!parsed.success) return false;
  try {
    port.postMessage(parsed.data);
    return true;
  } catch {
    return false;
  }
}

/**
 * Validates and posts a fire-and-forget owned-tab closed/released push event to the native host (S2, S5).
 * Returns true if posted, false if no port is connected, validation fails, or posting throws.
 */
export function pushPageClosed(
  port: NativePortLike | undefined,
  tabId: number,
  timestamp = Date.now(),
): boolean {
  if (!port) return false;
  const parsed = PageClosedPushEventSchema.safeParse({
    type: "page_closed",
    tabId,
    timestamp,
  });
  if (!parsed.success) return false;
  try {
    port.postMessage(parsed.data);
    return true;
  } catch {
    return false;
  }
}

export interface HostClient {
  /** Consumes `host_response` messages and resolves pending requests. Returns true if consumed. */
  handleIncoming(message: unknown): boolean;
  /** Rejects all in-flight requests when the native messaging port disconnects. */
  onDisconnect(reason?: string): void;
  saveRecipe(recipe: Recipe): Promise<Recipe>;
  listRecipes(): Promise<Recipe[]>;
  deleteRecipe(name: string): Promise<boolean>;
  getConfig(): Promise<UserConfig>;
  setConfig(config: UserConfigInput): Promise<UserConfig>;
  /** Tells the host which browser this is (it cannot know); the agent lists browsers by it. */
  identify(browser: BrowserInfo): Promise<{ hostId: string }>;
}

/**
 * Extension-initiated request/response client over the existing native messaging port.
 * Uses `type: "host_response"` on replies so host->extension run requests (`type: "run"`)
 * stay completely unambiguous on the shared port.
 */
export function createHostClient(getPort: () => NativePortLike | undefined, timeoutMs = 10_000): HostClient {
  let seq = 0;
  const pending = new Map<
    string,
    { resolve: (data: unknown) => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout> }
  >();

  const request = (build: (id: string) => HostRequest): Promise<unknown> => {
    const port = getPort();
    if (!port) {
      return Promise.reject(new Error("Native host is not connected."));
    }
    const id = `ext-${++seq}-${Date.now().toString(36)}`;
    const payload = build(id);

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Native host timed out after ${timeoutMs} ms.`));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      try {
        port.postMessage(payload);
      } catch (err) {
        clearTimeout(timer);
        pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  };

  const handleIncoming = (message: unknown): boolean => {
    if (!message || typeof message !== "object" || (message as { type?: unknown }).type !== "host_response") {
      return false;
    }
    const parsed = HostResponseSchema.safeParse(message);
    if (!parsed.success) return true;
    const entry = pending.get(parsed.data.id);
    if (!entry) return true;
    clearTimeout(entry.timer);
    pending.delete(parsed.data.id);
    if (parsed.data.ok) {
      entry.resolve(parsed.data.data);
    } else {
      entry.reject(new Error(`${parsed.data.error.code}: ${parsed.data.error.message}`));
    }
    return true;
  };

  const onDisconnect = (reason?: string) => {
    const message = reason ? `Native host disconnected: ${reason}` : "Native host disconnected.";
    for (const [id, entry] of pending) {
      clearTimeout(entry.timer);
      pending.delete(id);
      entry.reject(new Error(message));
    }
  };

  return {
    handleIncoming,
    onDisconnect,
    async saveRecipe(recipe: Recipe): Promise<Recipe> {
      const data = await request((id) => ({ id, type: "save_recipe", recipe }));
      return RecipeSchema.parse(data);
    },
    async listRecipes(): Promise<Recipe[]> {
      const data = await request((id) => ({ id, type: "list_recipes" }));
      if (!Array.isArray(data)) throw new Error("Invalid list_recipes response from native host.");
      return data.map((item) => RecipeSchema.parse(item));
    },
    async deleteRecipe(name: string): Promise<boolean> {
      const data = await request((id) => ({ id, type: "delete_recipe", name }));
      const deleted = (data as { deleted?: unknown } | null)?.deleted;
      if (typeof deleted !== "boolean") throw new Error("Invalid delete_recipe response from native host.");
      return deleted;
    },
    async getConfig(): Promise<UserConfig> {
      const data = await request((id) => ({ id, type: "get_config" }));
      return UserConfigSchema.parse(data);
    },
    async identify(browser: BrowserInfo): Promise<{ hostId: string }> {
      const validated = BrowserInfoSchema.parse(browser);
      const data = await request((id) => ({ id, type: "identify", browser: validated }));
      const hostId = (data as { hostId?: unknown } | null)?.hostId;
      if (typeof hostId !== "string") throw new Error("Invalid identify response from native host.");
      return { hostId };
    },
    async setConfig(config: UserConfigInput): Promise<UserConfig> {
      const validated = UserConfigSchema.parse(config);
      const data = await request((id) => ({ id, type: "set_config", config: validated }));
      return UserConfigSchema.parse(data);
    },
  };
}

/** A port that stayed up this long counts as healthy: backoff starts over. */
export const HEALTHY_UPTIME_MS = 10_000;

/**
 * Exponential backoff for reconnecting to the native host: 1 s, 2 s, 4 s ... 60 s,
 * restarting at 1 s when the previous port stayed up for HEALTHY_UPTIME_MS.
 */
export function nextReconnectDelay(previousMs: number, uptimeMs: number): number {
  if (previousMs <= 0 || uptimeMs >= HEALTHY_UPTIME_MS) return 1000;
  return Math.min(previousMs * 2, 60_000);
}

/** What a browser exposes about itself; everything is optional so each browser can supply what it has. */
export interface BrowserIdentityEnv {
  /** Firefox: `browser.runtime.getBrowserInfo`. */
  getBrowserInfo?: () => Promise<{ name: string; version: string }>;
  /** Chromium: `navigator.userAgentData`. */
  userAgentData?: { brands: ReadonlyArray<{ brand: string; version: string }> };
  userAgent?: string;
  /** Brave hides behind Chrome's brands; `navigator.brave.isBrave()` is the only tell. */
  isBrave?: () => Promise<boolean>;
}

const UNKNOWN_BROWSER: BrowserInfo = { name: "unknown", version: "" };

/** Lowercase, `[a-z0-9-]` only, starting with a letter, at most 32 characters: what the host accepts as a name. */
function sanitizeBrowserName(name: string): string {
  const cleaned = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32)
    .replace(/-+$/g, "");
  return /^[a-z]/.test(cleaned) ? cleaned : "unknown";
}

/** Brand (as in `userAgentData.brands`) -> selector name, most specific first: Edge, Opera, Vivaldi and Brave all also say Chromium. */
const CHROMIUM_BRANDS: ReadonlyArray<readonly [RegExp, string]> = [
  [/^Microsoft Edge$/i, "edge"],
  [/^Opera( GX)?$/i, "opera"],
  [/^Vivaldi$/i, "vivaldi"],
  [/^Brave$/i, "brave"],
  [/^Google Chrome$/i, "chrome"],
  [/^Chromium$/i, "chromium"],
];

/** User agent token -> selector name, in the order they must be tried (Edge and Opera also say Chrome). */
const USER_AGENT_TOKENS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\bFirefox\/([\d.]+)/, "firefox"],
  [/\bEdg(?:e|A|iOS)?\/([\d.]+)/, "edge"],
  [/\bOPR\/([\d.]+)/, "opera"],
  [/\bVivaldi\/([\d.]+)/, "vivaldi"],
  [/\bChrome\/([\d.]+)/, "chrome"],
];

/**
 * Works out which browser this extension runs in, to tell the native host (which cannot know) so the agent can
 * list and choose between browsers. Never throws: an unrecognised browser is reported as "unknown".
 */
export async function detectBrowserIdentity(env: BrowserIdentityEnv): Promise<BrowserInfo> {
  if (env.getBrowserInfo) {
    try {
      const info = await env.getBrowserInfo();
      const name = sanitizeBrowserName(info.name);
      if (name !== "unknown") return { name, version: String(info.version).slice(0, 64) };
    } catch {
      // Not Firefox, or the API is blocked: fall through to the Chromium signals.
    }
  }

  const brands = env.userAgentData?.brands ?? [];
  const baseVersion = brands.find((b) => /^(Google Chrome|Chromium)$/i.test(b.brand))?.version ?? "";
  let braveSelf = false;
  try {
    braveSelf = (await env.isBrave?.()) === true;
  } catch {
    braveSelf = false;
  }
  if (braveSelf) return { name: "brave", version: baseVersion.slice(0, 64) };
  for (const [pattern, name] of CHROMIUM_BRANDS) {
    const match = brands.find((b) => pattern.test(b.brand));
    if (match) return { name, version: match.version.slice(0, 64) };
  }

  for (const [pattern, name] of USER_AGENT_TOKENS) {
    const match = pattern.exec(env.userAgent ?? "");
    if (match) return { name, version: match[1]!.slice(0, 64) };
  }
  return UNKNOWN_BROWSER;
}

/**
 * The real state of the link to the native host, as the sidebar shows it:
 * - connected: the native port is open.
 * - disconnected: the user chose Disconnect; nothing reconnects until they choose Connect.
 * - unavailable: the port could not be opened or went away; `cause` is what the browser said, and a retry is
 *   scheduled in `retryInMs`.
 */
export type ConnectionState =
  | { status: "connected" }
  | { status: "disconnected" }
  | { status: "unavailable"; cause: string; retryInMs?: number };

/** The slice of a native messaging port the manager drives (browser.runtime.Port satisfies it). */
export interface ManagedPort extends NativePortLike {
  disconnect(): void;
  onMessage: { addListener(listener: (message: unknown) => void): void };
  onDisconnect: { addListener(listener: (port: unknown) => void): void };
  /** Firefox reports why the port closed here; Chromium on runtime.lastError. */
  error?: { message?: string } | null;
}

export interface ConnectionManagerDeps<P extends ManagedPort = ManagedPort> {
  connectNative(): P;
  /** Chromium's `runtime.lastError` message, read while handling the port's disconnect. */
  lastError?(): string | undefined;
  /** The persisted "user pressed Disconnect" flag. */
  loadDisconnectedByUser(): Promise<boolean>;
  saveDisconnectedByUser(value: boolean): Promise<void>;
  setTimer(callback: () => void, ms: number): unknown;
  clearTimer(handle: unknown): void;
  now(): number;
  onMessage(port: P, message: unknown): void;
  /** A port was just opened: introduce the browser, sync config. */
  onConnected?(port: P): void;
  /** A port is gone (host exited or user disconnected): fail what was in flight. */
  onPortClosed?(reason: string): void;
}

export interface ConnectionManager<P extends ManagedPort = ManagedPort> {
  /** Reads the persisted choice, then connects unless the user had disconnected. */
  start(): Promise<void>;
  /** The user pressed Connect: forget the Disconnect choice and connect now, with a fresh backoff. */
  connect(): Promise<void>;
  /** The user pressed Disconnect: close the port, stop reconnecting, remember it across restarts. */
  disconnect(): Promise<void>;
  /** The periodic alarm: reconnect if it is allowed and nothing is connected. */
  ensure(): Promise<void>;
  getState(): ConnectionState;
  getPort(): P | undefined;
  subscribe(listener: (state: ConnectionState) => void): () => void;
}

const HOST_EXITED_CAUSE = "The native host exited without saying why.";

/**
 * Owns the single native messaging port: opens it, reports what happened to it and reconnects with backoff
 * (see `nextReconnectDelay`) until the user chooses Disconnect. A disconnect by the user is persisted, so the
 * periodic alarm and a browser restart do not undo it.
 */
export function createConnectionManager<P extends ManagedPort>(deps: ConnectionManagerDeps<P>): ConnectionManager<P> {
  let port: P | undefined;
  let state: ConnectionState = { status: "unavailable", cause: "Not started yet." };
  let disconnectedByUser = false;
  let delay = 0;
  let retry: unknown;
  let started: Promise<void> | undefined;
  const listeners = new Set<(state: ConnectionState) => void>();

  const setState = (next: ConnectionState) => {
    state = next;
    for (const listener of [...listeners]) listener(next);
  };
  const cancelRetry = () => {
    if (retry !== undefined) deps.clearTimer(retry);
    retry = undefined;
  };

  /** The backoff timer fired: reconnect unless the user disconnected meanwhile. Synchronous on purpose. */
  const reconnect = () => {
    retry = undefined;
    if (disconnectedByUser || port) return;
    open();
  };

  const open = () => {
    cancelRetry();
    if (port) return;
    let current: P;
    try {
      current = deps.connectNative();
    } catch (error) {
      const cause = (error as Error).message || HOST_EXITED_CAUSE;
      delay = nextReconnectDelay(delay, 0);
      setState({ status: "unavailable", cause, retryInMs: delay });
      retry = deps.setTimer(reconnect, delay);
      return;
    }
    const connectedAt = deps.now();
    port = current;
    current.onMessage.addListener((message) => deps.onMessage(current, message));
    current.onDisconnect.addListener((closed) => {
      // The port we closed ourselves (Disconnect) or an older one: its late event must not change anything.
      if (port !== current) return;
      port = undefined;
      const reason = (closed as ManagedPort | undefined)?.error?.message ?? current.error?.message ?? deps.lastError?.();
      const cause = reason && reason.trim() ? reason : HOST_EXITED_CAUSE;
      delay = nextReconnectDelay(delay, deps.now() - connectedAt);
      deps.onPortClosed?.(cause);
      setState({ status: "unavailable", cause, retryInMs: delay });
      retry = deps.setTimer(reconnect, delay);
    });
    setState({ status: "connected" });
    deps.onConnected?.(current);
  };

  const ensure = async (): Promise<void> => {
    await started;
    if (disconnectedByUser || port) return;
    open();
  };

  return {
    start() {
      started ??= (async () => {
        disconnectedByUser = await deps.loadDisconnectedByUser().catch(() => false);
        if (disconnectedByUser) setState({ status: "disconnected" });
        else open();
      })();
      return started;
    },
    async connect() {
      await started;
      disconnectedByUser = false;
      delay = 0;
      await deps.saveDisconnectedByUser(false).catch(() => {});
      open();
    },
    async disconnect() {
      await started;
      disconnectedByUser = true;
      cancelRetry();
      const closing = port;
      port = undefined;
      if (closing) {
        try {
          closing.disconnect();
        } catch {
          // Already closed.
        }
        deps.onPortClosed?.("Disconnected by the user.");
      }
      setState({ status: "disconnected" });
      await deps.saveDisconnectedByUser(true).catch(() => {});
    },
    ensure,
    getState: () => state,
    getPort: () => port,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
