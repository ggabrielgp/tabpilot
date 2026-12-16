import { randomBytes } from "node:crypto";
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
 * Windows: `%LOCALAPPDATA%` (falling back to `%USERPROFILE%\AppData\Local`). `XDG_DATA_HOME` is deliberately
 * ignored there: the host Firefox launches never sees a shell's XDG variables, so honouring it for an MCP
 * server started from Git Bash would split one user's data across two places (and move the bridge endpoint
 * file out of the per-user profile ACL).
 * macOS/Linux: `$XDG_DATA_HOME` when set, otherwise `~/.local/share`. Always absolute.
 * The installer (install.ts) uses this same function, so installer and server cannot disagree.
 */
export function dataHome(env: Env = process.env, platform: NodeJS.Platform = process.platform): string {
  const p = flavor(platform);
  if (platform === "win32") {
    if (env.LOCALAPPDATA) return absolute(env.LOCALAPPDATA, "LOCALAPPDATA", p);
    if (env.USERPROFILE) return p.join(absolute(env.USERPROFILE, "USERPROFILE", p), "AppData", "Local");
    throw new Error("LOCALAPPDATA is not set");
  }
  if (env.XDG_DATA_HOME) return absolute(env.XDG_DATA_HOME, "XDG_DATA_HOME", p);
  if (!env.HOME) throw new Error("HOME is not set");
  return p.join(absolute(env.HOME, "HOME", p), ".local", "share");
}

function absolute(value: string, name: string, p: path.PlatformPath): string {
  if (!p.isAbsolute(value)) throw new Error(`${name} must be an absolute path, got ${JSON.stringify(value)}`);
  return value;
}

export interface SocketPathOptions {
  /** Unix uid used in the private fallback directory; defaults to `process.getuid()`. */
  uid?: number;
  /** Base directory for the private fallback directory; defaults to `$TMPDIR`, then `os.tmpdir()`. */
  tmpdir?: string;
}

/**
 * The per-user run directory where every native host registers itself and, on POSIX, owns its socket:
 * the directory of `socketPath()`. `<run>/hosts/<hostId>.json` is the host's registry entry (see `hostsDir`),
 * `<run>/<hostId>.sock` its socket (POSIX; see `hostSocketPath`). It is the only thing the MCP server and the
 * host have to agree on, so any number of browsers can be connected at once.
 */
export function runDir(
  env: Env = process.env,
  platform: NodeJS.Platform = process.platform,
  options: SocketPathOptions = {},
): string {
  return flavor(platform).dirname(socketPath(env, platform, options));
}

/** `<run>/hosts`: one `<hostId>.json` registry entry per running native host. */
export function hostsDir(run: string): string {
  return path.join(run, "hosts");
}

/** A fresh host id: 16 random lowercase hex digits (matches `HOST_ID_PATTERN`). */
export function newHostId(): string {
  return randomBytes(8).toString("hex");
}

/** POSIX: the socket of host `hostId`, `<run>/<hostId>.sock`. The only socket path a client will accept for that host. */
export function hostSocketPath(run: string, hostId: string): string {
  return path.join(run, `${hostId}.sock`);
}

/**
 * Legacy single-endpoint locator, kept only because `runDir` is derived from it and recipes.test.ts pins its
 * directory rules. Nothing connects to or listens on the path it returns any more.
 *
 * Where the MCP server used to find the native host: the bridge endpoint locator.
 *
 * - Windows: the endpoint file `<dataHome>\tabpilot\run\endpoint`. The host listens on a named pipe
 *   with an unpredictable name (`newPipeName`) and publishes that name in this file; clients read it
 *   (bridge-client.ts `resolveBridgeEndpoint`). A fixed per-user pipe name would let any local process
 *   that starts first squat it, receive agent commands and forge replies. The `run` directory lives in
 *   the per-user profile, whose default ACL grants access only to the user, SYSTEM and administrators,
 *   and Node creates the pipe with the default pipe DACL (other users get at most read access, so they
 *   cannot send commands) and rejects remote clients.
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
  const p = flavor(platform);
  if (platform === "win32") return p.join(dataHome(env, platform), "tabpilot", "run", "endpoint");

  if (env.XDG_RUNTIME_DIR) return p.join(absolute(env.XDG_RUNTIME_DIR, "XDG_RUNTIME_DIR", p), "tabpilot", "host.sock");

  const uid = options.uid ?? process.getuid?.();
  if (uid === undefined) throw new Error("cannot determine the current user id for the TabPilot socket directory");
  const base = options.tmpdir ?? (env.TMPDIR ? env.TMPDIR : os.tmpdir());
  return p.join(absolute(base, "TMPDIR", p), `tabpilot-${uid}`, "host.sock");
}

const PIPE_PREFIX = String.raw`\\.\pipe\tabpilot-`;
const PIPE_NAME_PATTERN = /^\\\\\.\\pipe\\tabpilot-[0-9a-f]{32}$/;

/** `\\.\pipe\tabpilot-<32 random hex digits>`: a fresh, unguessable name for every host start. */
export function newPipeName(): string {
  return `${PIPE_PREFIX}${randomBytes(16).toString("hex")}`;
}

/** Whether `name` is exactly a pipe name made by `newPipeName` (nothing else is ever published or connected to). */
export function isTabPilotPipeName(name: string): boolean {
  return PIPE_NAME_PATTERN.test(name);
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
