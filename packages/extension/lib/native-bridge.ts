import {
  HostResponseSchema,
  NativeBrowserSchema,
  NativeRunSchema,
  RecipeSchema,
  UserConfigSchema,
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
