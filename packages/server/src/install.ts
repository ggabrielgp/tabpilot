import { execFile } from "node:child_process";
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, rmdir, stat, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { dataHome } from "./paths.js";

type Env = Record<string, string | undefined>;

export const HOST_NAME = "tabpilot";
export const EXTENSION_ID = "tabpilot@tabpilot.local";
export const BROWSER_TARGETS = ["firefox", "chrome", "chromium", "brave", "edge", "opera", "vivaldi", "arc"] as const;
export type BrowserTarget = (typeof BROWSER_TARGETS)[number];
export type InstallPlatform = "win32" | "darwin" | "linux";

const CHROMIUM_EXTENSION_ID_PATTERN = /^[a-p]{32}$/;
const CHROMIUM_EXTENSION_ORIGIN_PATTERN = /^chrome-extension:\/\/([a-p]{32})\/$/;

/** Chromium-family user data directories relative to `~/.config` (or `$XDG_CONFIG_HOME`) on Linux. */
const LINUX_CHROMIUM_DIRS: Partial<Record<BrowserTarget, string[]>> = {
  chrome: ["google-chrome"],
  chromium: ["chromium"],
  brave: ["BraveSoftware", "Brave-Browser"],
  edge: ["microsoft-edge"],
  opera: ["opera"],
  vivaldi: ["vivaldi"],
};

/** Browser user data directories relative to `~/Library/Application Support` on macOS. */
const DARWIN_DIRS: Record<BrowserTarget, string[]> = {
  firefox: ["Mozilla"],
  chrome: ["Google", "Chrome"],
  chromium: ["Chromium"],
  brave: ["BraveSoftware", "Brave-Browser"],
  edge: ["Microsoft Edge"],
  opera: ["com.operasoftware.Opera"],
  vivaldi: ["Vivaldi"],
  arc: ["Arc", "User Data"],
};

/**
 * HKCU subkeys (parent of the `tabpilot` key) per browser on Windows. Firefox, Chrome, Chromium
 * and Edge are documented (MDN, developer.chrome.com, Microsoft Learn). Upstream Chromium's
 * launch_context_win.cc reads `Software\Google\Chrome\NativeMessagingHosts` (and, in Chromium
 * branding builds, `Software\Chromium\...` first), so Brave, Opera and Vivaldi share the Chrome key.
 * Arc has no Windows build we can justify; it is macOS-only here.
 */
const WINDOWS_REGISTRY_PARENTS: Partial<Record<BrowserTarget, string>> = {
  firefox: "Software\\Mozilla\\NativeMessagingHosts",
  chrome: "Software\\Google\\Chrome\\NativeMessagingHosts",
  chromium: "Software\\Chromium\\NativeMessagingHosts",
  edge: "Software\\Microsoft\\Edge\\NativeMessagingHosts",
  brave: "Software\\Google\\Chrome\\NativeMessagingHosts",
  opera: "Software\\Google\\Chrome\\NativeMessagingHosts",
  vivaldi: "Software\\Google\\Chrome\\NativeMessagingHosts",
};

/** Browsers sharing one registry key share one manifest file on Windows; this names that file. */
const WINDOWS_MANIFEST_GROUP: Partial<Record<BrowserTarget, string>> = {
  firefox: "firefox",
  chrome: "chrome",
  brave: "chrome",
  opera: "chrome",
  vivaldi: "chrome",
  chromium: "chromium",
  edge: "edge",
};

// ---------------------------------------------------------------------------
// Injectable dependencies
// ---------------------------------------------------------------------------

/** The filesystem operations the installer needs; injectable so every platform is testable anywhere. */
export interface InstallFs {
  mkdir(dir: string): Promise<void>;
  copyFile(source: string, destination: string): Promise<void>;
  readFile?(file: string): Promise<string | undefined>;
  writeFile(file: string, data: string): Promise<void>;
  chmod(file: string, mode: number): Promise<void>;
  /** Removes a single file; returns false when it did not exist. Never removes directories. */
  remove(file: string): Promise<boolean>;
  exists(file: string): Promise<boolean>;
  /** Removes a directory only when it is empty; silently keeps it otherwise. */
  removeDirIfEmpty(dir: string): Promise<void>;
}

function isErrno(error: unknown, ...codes: string[]): boolean {
  return codes.includes((error as NodeJS.ErrnoException | undefined)?.code ?? "");
}

export const nodeInstallFs: InstallFs = {
  async mkdir(dir) {
    await mkdir(dir, { recursive: true });
  },
  copyFile,
  async readFile(file) {
    try {
      return await readFile(file, "utf8");
    } catch (error) {
      if (isErrno(error, "ENOENT")) return undefined;
      throw error;
    }
  },
  writeFile: (file, data) => writeFile(file, data),
  chmod,
  async remove(file) {
    try {
      await unlink(file);
      return true;
    } catch (error) {
      if (isErrno(error, "ENOENT")) return false;
      throw error;
    }
  },
  async exists(file) {
    try {
      await stat(file);
      return true;
    } catch (error) {
      if (isErrno(error, "ENOENT")) return false;
      throw error;
    }
  },
  async removeDirIfEmpty(dir) {
    try {
      await rmdir(dir);
    } catch (error) {
      if (!isErrno(error, "ENOENT", "ENOTEMPTY", "EEXIST")) throw error;
    }
  },
};

/** Per-user (HKCU) registry access limited to what native messaging registration needs. */
export interface RegistryClient {
  /** Reads the `(Default)` value of `HKCU\<key>`; undefined when the key or value is absent. */
  getDefault(key: string): Promise<string | undefined>;
  /** Creates `HKCU\<key>` if needed and sets its `(Default)` value. */
  setDefault(key: string, value: string): Promise<void>;
  /** Deletes `HKCU\<key>`; a no-op when absent. */
  deleteKey(key: string): Promise<void>;
}

export interface RegRunResult {
  code: number;
  stdout: string;
  stderr: string;
}
export type RegRunner = (file: string, args: string[]) => Promise<RegRunResult>;

/** Runs reg.exe without a shell: arguments are passed as an array. Non-zero exits resolve, spawn failures reject. */
export const execFileRegRunner: RegRunner = (file, args) =>
  new Promise((resolve, reject) => {
    execFile(file, args, { windowsHide: true, encoding: "utf8" }, (error, stdout, stderr) => {
      if (!error) return resolve({ code: 0, stdout, stderr });
      const code = (error as NodeJS.ErrnoException).code;
      if (typeof code === "number") return resolve({ code, stdout, stderr });
      reject(error);
    });
  });

/**
 * The `(Default)` string of the first key in a `reg export` file (UTF-16LE text with a BOM), or undefined
 * when that key has no string default. Locale-independent: only the `.reg` file syntax is read. Values
 * of subkeys exported after it are ignored; `\\` and `\"` inside the value are unescaped.
 */
function parseRegDefault(file: Buffer, hiveKey: string): string | undefined {
  const text = (file[0] === 0xff && file[1] === 0xfe ? file.subarray(2) : file).toString("utf16le");
  let inKey = false;
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith("[")) {
      if (inKey) return undefined;
      inKey = line.slice(1, line.lastIndexOf("]")).toLowerCase() === hiveKey.toLowerCase();
      continue;
    }
    if (!inKey) continue;
    const value = /^@="((?:[^"\\]|\\.)*)"$/.exec(line.trimEnd())?.[1];
    if (value !== undefined) return value.replace(/\\(.)/g, "$1");
  }
  return undefined;
}

/**
 * Registry client backed by `%SystemRoot%\System32\reg.exe` (absolute path, never resolved through PATH).
 * The default value is read with `reg export` into a private temporary directory rather than parsed from
 * `reg query`, whose output is in the OEM codepage and whose "value not set" text is localized.
 */
export function createRegExeClient(
  { env = process.env, run = execFileRegRunner, tempDir = tmpdir() }: { env?: Env; run?: RegRunner; tempDir?: string } = {},
): RegistryClient {
  const regExe = path.win32.join(env.SystemRoot || env.windir || "C:\\Windows", "System32", "reg.exe");
  const full = (key: string) => `HKCU\\${key}`;
  return {
    async getDefault(key) {
      const directory = await mkdtemp(path.join(tempDir, "tabpilot-reg-"));
      try {
        const file = path.join(directory, "key.reg");
        const result = await run(regExe, ["export", full(key), file, "/y"]);
        if (result.code !== 0) return undefined;
        return parseRegDefault(await readFile(file), `HKEY_CURRENT_USER\\${key}`);
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    },
    async setDefault(key, value) {
      const result = await run(regExe, ["add", full(key), "/ve", "/t", "REG_SZ", "/d", value, "/f"]);
      if (result.code !== 0) {
        throw new Error(`reg add ${full(key)} failed (exit ${result.code}): ${result.stderr.trim()}`);
      }
    },
    async deleteKey(key) {
      if ((await run(regExe, ["query", full(key)])).code !== 0) return;
      const result = await run(regExe, ["delete", full(key), "/f"]);
      if (result.code !== 0) {
        throw new Error(`reg delete ${full(key)} failed (exit ${result.code}): ${result.stderr.trim()}`);
      }
    },
  };
}

interface PlatformDeps {
  /** Defaults to `process.env`. */
  env?: Env;
  /** Defaults to `process.platform` (anything but win32/darwin is treated as Linux). */
  platform?: NodeJS.Platform;
  /** User home directory; defaults to `env.HOME`. Not needed on Windows. */
  home?: string;
  /** Filesystem; defaults to node:fs/promises. */
  fs?: InstallFs;
  /** Windows only; defaults to a reg.exe client. */
  registry?: RegistryClient;
  /** Browser native messaging target. Defaults to "firefox". */
  browser?: BrowserTarget;
}

export interface InstallOptions extends PlatformDeps {
  /** Absolute path of the Node binary that will run the host (process.execPath). */
  nodePath: string;
  /** The bundled host (dist/tabpilot-host.mjs); copied so the install survives rebuilds. */
  hostScript: string;
  /** 32-character Chromium extension ID (a-p). Required for Chromium-family browsers. */
  extensionId?: string;
}

export type UninstallOptions = PlatformDeps;

export interface InstallResult {
  manifest: string;
  launcher: string;
  hostScript: string;
  /** Windows only: the HKCU key (including the `HKCU\` prefix) that points at the manifest. */
  registryKey?: string;
}

export interface UninstallResult {
  /** Files and registry keys that were removed. */
  removed: string[];
  /** Things deliberately left in place, each with the reason. */
  kept: string[];
}

// ---------------------------------------------------------------------------
// CLI argument parsing
// ---------------------------------------------------------------------------

export interface ParsedInstallArgs {
  browser: BrowserTarget;
  extensionId?: string;
  uninstall: boolean;
  help: boolean;
}

function isBrowserTarget(value: string): value is BrowserTarget {
  return (BROWSER_TARGETS as readonly string[]).includes(value);
}

/** Parses CLI flags for `tabpilot-install` (`--browser`, `--extension-id`, `--uninstall`, `--help`). */
export function parseInstallArgs(argv: string[]): ParsedInstallArgs {
  let browser: BrowserTarget = "firefox";
  let extensionId: string | undefined;
  let uninstall = false;
  let help = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--help" || arg === "-h") {
      help = true;
      continue;
    }
    if (arg === "--uninstall") {
      uninstall = true;
      continue;
    }
    if (arg === "--browser" || arg.startsWith("--browser=")) {
      const value = arg === "--browser" ? argv[++i] : arg.slice("--browser=".length);
      if (!value) throw new Error("--browser requires a value");
      if (!isBrowserTarget(value)) {
        throw new Error(`unsupported browser ${JSON.stringify(value)}; expected one of: ${BROWSER_TARGETS.join(", ")}`);
      }
      browser = value;
      continue;
    }
    if (arg === "--extension-id" || arg.startsWith("--extension-id=")) {
      const value = arg === "--extension-id" ? argv[++i] : arg.slice("--extension-id=".length);
      if (!value) throw new Error("--extension-id requires a value");
      extensionId = value;
      continue;
    }
    throw new Error(`unknown argument: ${arg}`);
  }

  if (uninstall && extensionId !== undefined) {
    throw new Error("--extension-id cannot be combined with --uninstall");
  }
  return { browser, extensionId, uninstall, help };
}

// ---------------------------------------------------------------------------
// Layout
// ---------------------------------------------------------------------------

interface Layout {
  platform: InstallPlatform;
  p: path.PlatformPath;
  /** `<data home>/tabpilot`: where the host copy, launcher and (on Windows) manifests live. */
  dataDir: string;
  lib: string;
  launcher: string;
  manifest: string;
  /** Windows shared manifest group only: sibling state file tracking per-browser extension IDs. */
  stateFile?: string;
  /** Windows shared manifest group only: browsers sharing this manifest in BROWSER_TARGETS order. */
  sharedGroup?: readonly BrowserTarget[];
  /** Windows only: subkey under HKCU whose default value is the manifest path. */
  registryKey?: string;
}

type GroupBrowserState = Partial<Record<BrowserTarget, string>>;

function sharedWindowsGroupBrowsers(browser: BrowserTarget): BrowserTarget[] {
  const group = WINDOWS_MANIFEST_GROUP[browser];
  if (!group) return [];
  const members = BROWSER_TARGETS.filter((b) => WINDOWS_MANIFEST_GROUP[b] === group);
  return members.length > 1 ? members : [];
}

function parseGroupBrowserState(raw: string, groupBrowsers: readonly BrowserTarget[]): GroupBrowserState {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {};
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
  const state: GroupBrowserState = {};
  for (const browser of groupBrowsers) {
    const value = (parsed as Record<string, unknown>)[browser];
    if (typeof value === "string" && CHROMIUM_EXTENSION_ID_PATTERN.test(value)) {
      state[browser] = value;
    }
  }
  return state;
}

function extractLegacyOriginIds(raw: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return [];
  const record = parsed as Record<string, unknown>;
  if (record.name !== HOST_NAME || !Array.isArray(record.allowed_origins)) return [];
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const entry of record.allowed_origins) {
    if (typeof entry !== "string") continue;
    const id = CHROMIUM_EXTENSION_ORIGIN_PATTERN.exec(entry)?.[1];
    if (id && !seen.has(id)) {
      seen.add(id);
      ids.push(id);
    }
  }
  return ids;
}

function buildChromiumManifest(launcher: string, allowedOrigins: string[]) {
  return {
    name: HOST_NAME,
    description: "TabPilot native messaging host",
    path: launcher,
    type: "stdio",
    allowed_origins: allowedOrigins,
  };
}

function buildGroupOrigins(
  state: GroupBrowserState,
  groupBrowsers: readonly BrowserTarget[],
  extraIds: readonly string[] = [],
): string[] {
  const origins: string[] = [];
  const seen = new Set<string>();
  for (const browser of groupBrowsers) {
    const id = state[browser];
    if (!id || seen.has(id)) continue;
    seen.add(id);
    origins.push(`chrome-extension://${id}/`);
  }
  for (const id of extraIds) {
    if (seen.has(id)) continue;
    seen.add(id);
    origins.push(`chrome-extension://${id}/`);
  }
  return origins;
}

function serializeGroupState(state: GroupBrowserState, groupBrowsers: readonly BrowserTarget[]): string {
  const ordered: GroupBrowserState = {};
  for (const browser of groupBrowsers) {
    if (state[browser]) ordered[browser] = state[browser];
  }
  return `${JSON.stringify(ordered, null, 2)}\n`;
}

function normalizePlatform(platform: NodeJS.Platform): InstallPlatform {
  return platform === "win32" || platform === "darwin" ? platform : "linux";
}

/** Browsers this installer can register on `platform` (Arc is macOS-only). */
export function supportedBrowsers(platform: NodeJS.Platform): readonly BrowserTarget[] {
  return normalizePlatform(platform) === "darwin" ? BROWSER_TARGETS : BROWSER_TARGETS.filter((b) => b !== "arc");
}

function assertBrowser(browser: string, platform: InstallPlatform): asserts browser is BrowserTarget {
  if (!isBrowserTarget(browser)) {
    throw new Error(`unsupported browser ${JSON.stringify(browser)}; expected one of: ${BROWSER_TARGETS.join(", ")}`);
  }
  if (!supportedBrowsers(platform).includes(browser)) {
    throw new Error(`browser ${JSON.stringify(browser)} is not supported on ${platform}; it is only supported on macOS`);
  }
}

function resolveLayout(browser: BrowserTarget, platform: InstallPlatform, env: Env, homeOption: string | undefined): Layout {
  if (platform === "win32") {
    const p = path.win32;
    const dataDir = p.join(dataHome(env, platform), "tabpilot");
    const group = WINDOWS_MANIFEST_GROUP[browser];
    const sharedGroup = sharedWindowsGroupBrowsers(browser);
    return {
      platform,
      p,
      dataDir,
      lib: p.join(dataDir, "lib", "tabpilot-host.mjs"),
      launcher: p.join(dataDir, "bin", "tabpilot-host.cmd"),
      manifest: p.join(dataDir, "manifests", `${group}.json`),
      ...(sharedGroup.length > 1
        ? {
            stateFile: p.join(dataDir, "manifests", `${group}.browsers.json`),
            sharedGroup,
          }
        : {}),
      registryKey: `${WINDOWS_REGISTRY_PARENTS[browser]}\\${HOST_NAME}`,
    };
  }

  const p = path.posix;
  const home = homeOption ?? env.HOME;
  if (!home) throw new Error("HOME is not set");
  // The data dir stays XDG-style on macOS too: it is the server's data home (paths.ts dataHome, shared
  // so they cannot drift), which keeps recipes and config under `$XDG_DATA_HOME` or `~/.local/share`.
  const dataDir = p.join(dataHome({ ...env, HOME: home }, platform), "tabpilot");
  const lib = p.join(dataDir, "lib", "tabpilot-host.mjs");
  const launcher = p.join(dataDir, "bin", "tabpilot-host");
  const file = `${HOST_NAME}.json`;

  let manifest: string;
  if (platform === "darwin") {
    manifest = p.join(home, "Library", "Application Support", ...DARWIN_DIRS[browser], "NativeMessagingHosts", file);
  } else if (browser === "firefox") {
    manifest = p.join(home, ".mozilla", "native-messaging-hosts", file);
  } else {
    const configHome = env.XDG_CONFIG_HOME || p.join(home, ".config");
    manifest = p.join(configHome, ...LINUX_CHROMIUM_DIRS[browser]!, "NativeMessagingHosts", file);
  }
  return { platform, p, dataDir, lib, launcher, manifest };
}

/** Rejects paths that would break the launcher script (and, on Windows, cmd.exe quoting). */
function assertLauncherSafePath(value: string, layout: Layout): void {
  if (!layout.p.isAbsolute(value)) throw new Error(`path must be absolute: ${JSON.stringify(value)}`);
  // POSIX: inside "..." the shell still expands $ ` \ and ends the string at ".
  // Windows: inside "..." cmd still expands %VAR% (and !VAR! when delayed expansion is on).
  const unsafe = layout.platform === "win32" ? /["%!\x00-\x1f]/ : /["$`\\\x00-\x1f]/;
  if (unsafe.test(value)) throw new Error(`unsupported character in path ${JSON.stringify(value)}`);
}

/**
 * The Windows `.cmd` launcher. It is a UTF-8 file but cmd.exe reads batch files in the OEM codepage, so
 * every non-ASCII byte it contains would turn into mojibake. Two consequences:
 * - The host is referenced relative to the launcher (`%~dp0` is the launcher's own directory, expanded
 *   by cmd from its Unicode path), so a profile such as `C:\Users\José` never appears in the file.
 * - The Node path has to appear in the file; when it is not ASCII, `chcp 65001` makes cmd read the rest of
 *   the file as UTF-8 (verified with the real cmd.exe in install.test.ts). Its output is discarded because
 *   stdout carries native messages.
 */
function windowsLauncher(nodePath: string, layout: Layout): string {
  const host = layout.p.relative(layout.p.dirname(layout.launcher), layout.lib);
  const lines = ["@echo off"];
  if (/[^\x00-\x7f]/.test(nodePath)) lines.push("chcp 65001 >nul 2>nul");
  lines.push(`"${nodePath}" "%~dp0${host}" %*`, "");
  return lines.join("\r\n");
}

// ---------------------------------------------------------------------------
// Install
// ---------------------------------------------------------------------------

/**
 * Installs the native messaging host.
 *
 * Linux / macOS:
 *   <data>/tabpilot/lib/tabpilot-host.mjs   copy of the bundled host
 *   <data>/tabpilot/bin/tabpilot-host       /bin/sh launcher pinning the Node binary
 *   <browser NativeMessagingHosts dir>/tabpilot.json
 * Windows (`<data>` = `%LOCALAPPDATA%\tabpilot`):
 *   <data>\lib\tabpilot-host.mjs            copy of the bundled host
 *   <data>\bin\tabpilot-host.cmd            launcher pinning the Node binary
 *   <data>\manifests\<firefox|chrome|chromium|edge>.json
 *   HKCU\Software\<vendor>\NativeMessagingHosts\tabpilot  (Default) = manifest path
 */
export async function installHost({
  env = process.env,
  platform = process.platform,
  home,
  fs = nodeInstallFs,
  registry,
  nodePath,
  hostScript,
  browser = "firefox",
  extensionId,
}: InstallOptions): Promise<InstallResult> {
  const os = normalizePlatform(platform);
  assertBrowser(browser, os);
  if (browser === "firefox") {
    if (extensionId !== undefined) {
      throw new Error(
        `extensionId is only supported for Chromium-family browsers (chrome, chromium, brave, edge, opera, vivaldi, arc), not "firefox"`,
      );
    }
  } else if (!extensionId || !CHROMIUM_EXTENSION_ID_PATTERN.test(extensionId)) {
    throw new Error(
      `browser ${JSON.stringify(browser)} requires a valid 32-character lowercase (a-p) extensionId`,
    );
  }

  const layout = resolveLayout(browser, os, env, home);
  for (const p of [nodePath, layout.lib, layout.launcher]) assertLauncherSafePath(p, layout);

  await fs.mkdir(layout.p.dirname(layout.lib));
  await fs.copyFile(hostScript, layout.lib);

  await fs.mkdir(layout.p.dirname(layout.launcher));
  if (os === "win32") {
    await fs.writeFile(layout.launcher, windowsLauncher(nodePath, layout));
  } else {
    await fs.writeFile(layout.launcher, `#!/bin/sh\nexec "${nodePath}" "${layout.lib}" "$@"\n`);
    await fs.chmod(layout.launcher, 0o755);
  }

  await fs.mkdir(layout.p.dirname(layout.manifest));
  let body: Record<string, unknown>;
  let serializedState: string | undefined;
  if (browser === "firefox") {
    body = {
      name: HOST_NAME,
      description: "TabPilot native messaging host",
      path: layout.launcher,
      type: "stdio",
      allowed_extensions: [EXTENSION_ID],
    };
  } else if (layout.stateFile && layout.sharedGroup) {
    const rawState = await fs.readFile?.(layout.stateFile);
    const state = rawState !== undefined ? parseGroupBrowserState(rawState, layout.sharedGroup) : {};
    let extraLegacyIds: string[] = [];
    if (rawState === undefined && browser !== "chrome") {
      const rawManifest = await fs.readFile?.(layout.manifest);
      if (rawManifest !== undefined) {
        const legacyIds = extractLegacyOriginIds(rawManifest);
        if (legacyIds.length > 0) {
          state.chrome = legacyIds[0];
          extraLegacyIds = legacyIds.slice(1);
        }
      }
    }
    state[browser] = extensionId!;
    body = buildChromiumManifest(layout.launcher, buildGroupOrigins(state, layout.sharedGroup, extraLegacyIds));
    serializedState = serializeGroupState(state, layout.sharedGroup);
  } else {
    body = buildChromiumManifest(layout.launcher, [`chrome-extension://${extensionId}/`]);
  }
  await fs.writeFile(layout.manifest, `${JSON.stringify(body, null, 2)}\n`);
  if (layout.stateFile && serializedState !== undefined) {
    await fs.writeFile(layout.stateFile, serializedState);
  }

  const result: InstallResult = { manifest: layout.manifest, launcher: layout.launcher, hostScript: layout.lib };
  if (layout.registryKey) {
    await (registry ?? createRegExeClient({ env })).setDefault(layout.registryKey, layout.manifest);
    result.registryKey = `HKCU\\${layout.registryKey}`;
  }
  return result;
}

// ---------------------------------------------------------------------------
// Uninstall
// ---------------------------------------------------------------------------

/**
 * Removes what `installHost` wrote for `browser`: its manifest file and (Windows) its registry key.
 * The launcher and the copied host are shared by every browser, so they are removed only when no
 * other browser's manifest remains; then the directories this installer created (`lib`, `bin`,
 * `manifests`) are removed if empty. The data dir itself (recipes, config) and the browsers'
 * NativeMessagingHosts directories are never removed. A registry key whose value points somewhere
 * other than our manifest is not ours and is left alone.
 */
export async function uninstallHost({
  env = process.env,
  platform = process.platform,
  home,
  fs = nodeInstallFs,
  registry,
  browser = "firefox",
}: UninstallOptions = {}): Promise<UninstallResult> {
  const os = normalizePlatform(platform);
  assertBrowser(browser, os);
  const layout = resolveLayout(browser, os, env, home);
  const removed: string[] = [];
  const kept: string[] = [];

  if (layout.stateFile && layout.sharedGroup) {
    const rawState = await fs.readFile?.(layout.stateFile);
    if (rawState !== undefined) {
      const state = parseGroupBrowserState(rawState, layout.sharedGroup);
      const hadBrowser = state[browser] !== undefined;
      delete state[browser];
      const remaining = layout.sharedGroup.filter((member) => state[member] !== undefined);
      if (remaining.length > 0) {
        if (hadBrowser) {
          const body = buildChromiumManifest(layout.launcher, buildGroupOrigins(state, layout.sharedGroup));
          await fs.writeFile(layout.manifest, `${JSON.stringify(body, null, 2)}\n`);
          await fs.writeFile(layout.stateFile, serializeGroupState(state, layout.sharedGroup));
          removed.push(`${browser} entry from ${layout.manifest}`);
        }
        const remainingLabel = remaining.join(", ");
        kept.push(`${layout.manifest} (still used by ${remainingLabel})`);
        if (layout.registryKey) {
          kept.push(`HKCU\\${layout.registryKey} (still used by ${remainingLabel})`);
        }
        kept.push(`${layout.launcher} and ${layout.lib} (still used by ${remainingLabel})`);
        return { removed, kept };
      }
    }
  }

  if (layout.registryKey) {
    const client = registry ?? createRegExeClient({ env });
    const display = `HKCU\\${layout.registryKey}`;
    const current = await client.getDefault(layout.registryKey);
    if (current === undefined) {
      // Nothing registered.
    } else if (current.toLowerCase() === layout.manifest.toLowerCase()) {
      await client.deleteKey(layout.registryKey);
      removed.push(display);
    } else {
      kept.push(`${display} (points to ${current}, not to the TabPilot manifest)`);
    }
  }

  if (layout.stateFile && (await fs.remove(layout.stateFile))) removed.push(layout.stateFile);
  if (await fs.remove(layout.manifest)) removed.push(layout.manifest);

  for (const other of supportedBrowsers(os)) {
    if (other === browser) continue;
    const otherManifest = resolveLayout(other, os, env, home).manifest;
    if (otherManifest !== layout.manifest && (await fs.exists(otherManifest))) {
      kept.push(`${layout.launcher} and ${layout.lib} (still used by the ${other} install)`);
      return { removed, kept };
    }
  }

  if (await fs.remove(layout.launcher)) removed.push(layout.launcher);
  if (await fs.remove(layout.lib)) removed.push(layout.lib);
  const dirs = [layout.p.dirname(layout.launcher), layout.p.dirname(layout.lib)];
  if (os === "win32") dirs.push(layout.p.dirname(layout.manifest));
  for (const dir of dirs) await fs.removeDirIfEmpty(dir);
  return { removed, kept };
}
