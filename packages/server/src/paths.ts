import path from "node:path";

type Env = Record<string, string | undefined>;

/** `$XDG_DATA_HOME/tabpilot/recipes`, defaulting to `~/.local/share/tabpilot/recipes`. */
export function recipesDir(env: Env = process.env): string {
  return path.join(dataHome(env), "tabpilot", "recipes");
}

/** `$XDG_DATA_HOME`, defaulting to `~/.local/share`; always absolute. */
export function dataHome(env: Env = process.env): string {
  if (env.XDG_DATA_HOME) return absolute(env.XDG_DATA_HOME, "XDG_DATA_HOME");
  if (!env.HOME) throw new Error("HOME is not set");
  return path.join(absolute(env.HOME, "HOME"), ".local", "share");
}

function absolute(value: string, name: string): string {
  if (!path.isAbsolute(value)) throw new Error(`${name} must be an absolute path, got ${JSON.stringify(value)}`);
  return value;
}

/**
 * `$XDG_RUNTIME_DIR/tabpilot/host.sock`. There is deliberately no /tmp fallback:
 * XDG_RUNTIME_DIR is per-user and private, /tmp is shared.
 */
export function socketPath(env: Env = process.env): string {
  if (!env.XDG_RUNTIME_DIR) {
    throw new Error("XDG_RUNTIME_DIR is not set; TabPilot needs a private per-user runtime directory");
  }
  return path.join(absolute(env.XDG_RUNTIME_DIR, "XDG_RUNTIME_DIR"), "tabpilot", "host.sock");
}
