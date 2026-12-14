import { createHash } from "node:crypto";
import { chmod, lstat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

type Env = Record<string, string | undefined>;

/** The `path` flavor that matches `platform`, so Windows paths can be built and tested on any OS. */
function flavor(platform: NodeJS.Platform): path.PlatformPath {
  return platform === "win32" ? path.win32 : path.posix;
}

/**
 * `<dataHome>/tabpilot/recipes`. The data directory contract (shared with the installer):
 * `%LOCALAPPDATA%\tabpilot` on Windows, `$XDG_DATA_HOME/tabpilot` or `~/.local/share/tabpilot` elsewhere.
 */
export function recipesDir(env: Env = process.env, platform: NodeJS.Platform = process.platform): string {
  return flavor(platform).join(dataHome(env, platform), "tabpilot", "recipes");
}

/**
 * `$XDG_DATA_HOME` when set (any platform); otherwise `%LOCALAPPDATA%` on Windows
 * (falling back to `%USERPROFILE%\AppData\Local`) and `~/.local/share` elsewhere. Always absolute.
 */
export function dataHome(env: Env = process.env, platform: NodeJS.Platform = process.platform): string {
  const p = flavor(platform);
  if (env.XDG_DATA_HOME) return absolute(env.XDG_DATA_HOME, "XDG_DATA_HOME", p);
  if (platform === "win32") {
    if (env.LOCALAPPDATA) return absolute(env.LOCALAPPDATA, "LOCALAPPDATA", p);
    if (env.USERPROFILE) return p.join(absolute(env.USERPROFILE, "USERPROFILE", p), "AppData", "Local");
    throw new Error("LOCALAPPDATA is not set");
  }
  if (!env.HOME) throw new Error("HOME is not set");
  return p.join(absolute(env.HOME, "HOME", p), ".local", "share");
}

function absolute(value: string, name: string, p: path.PlatformPath): string {
  if (!p.isAbsolute(value)) throw new Error(`${name} must be an absolute path, got ${JSON.stringify(value)}`);
  return value;
}

export interface SocketPathOptions {
  /** Windows user name used in the pipe name; defaults to the OS account name. */
  username?: string;
  /** Unix uid used in the private fallback directory; defaults to `process.getuid()`. */
  uid?: number;
  /** Base directory for the private fallback directory; defaults to `$TMPDIR`, then `os.tmpdir()`. */
  tmpdir?: string;
}

/**
 * The local bridge endpoint between the MCP server and the native host.
 *
 * - Windows: a per-user named pipe `\\.\pipe\tabpilot-<user>`. Node creates it with the
 *   default DACL and rejects remote clients, so it is local-only.
 * - macOS/Linux: `$XDG_RUNTIME_DIR/tabpilot/host.sock` when set; otherwise
 *   `<tmpdir>/tabpilot-<uid>/host.sock`. The directory is created 0700 and its owner and
 *   mode are verified by the host and the client before use (see `checkPrivateDir`); there
 *   is never a bare shared path such as `/tmp/host.sock`.
 */
export function socketPath(
  env: Env = process.env,
  platform: NodeJS.Platform = process.platform,
  options: SocketPathOptions = {},
): string {
  if (platform === "win32") return pipeName(options.username ?? currentUsername(env));

  const p = flavor(platform);
  if (env.XDG_RUNTIME_DIR) return p.join(absolute(env.XDG_RUNTIME_DIR, "XDG_RUNTIME_DIR", p), "tabpilot", "host.sock");

  const uid = options.uid ?? process.getuid?.();
  if (uid === undefined) throw new Error("cannot determine the current user id for the TabPilot socket directory");
  const base = options.tmpdir ?? (env.TMPDIR ? env.TMPDIR : os.tmpdir());
  return p.join(absolute(base, "TMPDIR", p), `tabpilot-${uid}`, "host.sock");
}

function currentUsername(env: Env): string {
  try {
    return os.userInfo().username;
  } catch {
    if (env.USERNAME) return env.USERNAME;
    throw new Error("cannot determine the current user name for the TabPilot pipe");
  }
}

/** `\\.\pipe\tabpilot-<user>`; the name is limited to safe characters, with a short hash when it had to be altered. */
function pipeName(username: string): string {
  const safe = username.toLowerCase().replace(/[^a-z0-9._-]/g, "_").slice(0, 64) || "user";
  const suffix = safe === username.toLowerCase() ? "" : `-${createHash("sha256").update(username).digest("hex").slice(0, 8)}`;
  return `\\\\.\\pipe\\tabpilot-${safe}${suffix}`;
}

/** Whether `endpoint` is a Windows named pipe path rather than a filesystem path. */
export function isPipePath(endpoint: string): boolean {
  return /^\\\\[.?]\\pipe\\/i.test(endpoint);
}

export class UnsafeSocketDirError extends Error {
  override name = "UnsafeSocketDirError";
}

/**
 * Verifies that `dir` is a real directory (not a symlink) owned by the current user.
 * With `tighten` (host side, which owns the directory) group/other access is removed;
 * without it (client side) a directory writable by others is refused. A missing directory
 * rejects with the original ENOENT. POSIX only: Windows has no uid or mode bits.
 */
export async function checkPrivateDir(dir: string, { tighten }: { tighten: boolean }): Promise<void> {
  const info = await lstat(dir);
  if (!info.isDirectory()) throw new UnsafeSocketDirError(`${dir} is not a directory`);
  const uid = process.getuid?.();
  if (uid !== undefined && info.uid !== uid) throw new UnsafeSocketDirError(`${dir} is not owned by the current user`);
  if ((info.mode & 0o077) === 0) return;
  if (tighten) await chmod(dir, 0o700);
  else if ((info.mode & 0o022) !== 0) throw new UnsafeSocketDirError(`${dir} is writable by other users`);
}
