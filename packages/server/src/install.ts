import { chmod, copyFile, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

type Env = Record<string, string | undefined>;

export const HOST_NAME = "tabpilot";
export const EXTENSION_ID = "tabpilot@tabpilot.local";
export const BROWSER_TARGETS = ["firefox", "chrome", "chromium", "brave", "edge"] as const;
export type BrowserTarget = (typeof BROWSER_TARGETS)[number];

const CHROMIUM_EXTENSION_ID_PATTERN = /^[a-p]{32}$/;

const CHROMIUM_CONFIG_DIRS: Record<Exclude<BrowserTarget, "firefox">, string[]> = {
  chrome: ["google-chrome", "NativeMessagingHosts"],
  chromium: ["chromium", "NativeMessagingHosts"],
  brave: ["BraveSoftware", "Brave-Browser", "NativeMessagingHosts"],
  edge: ["microsoft-edge", "NativeMessagingHosts"],
};

export interface InstallOptions {
  env?: Env;
  /** Absolute path of the Node binary that will run the host (process.execPath). */
  nodePath: string;
  /** The bundled host (dist/tabpilot-host.mjs); copied so the install survives rebuilds. */
  hostScript: string;
  /** Browser native messaging target. Defaults to "firefox". */
  browser?: BrowserTarget;
  /** 32-character Chromium extension ID (a-p). Required for Chromium-family browsers. */
  extensionId?: string;
}

export interface ParsedInstallArgs {
  browser: BrowserTarget;
  extensionId?: string;
  help: boolean;
}

function isBrowserTarget(value: string): value is BrowserTarget {
  return (BROWSER_TARGETS as readonly string[]).includes(value);
}

/** Parses CLI flags for `tabpilot-install` (`--browser`, `--extension-id`, `--help`). */
export function parseInstallArgs(argv: string[]): ParsedInstallArgs {
  let browser: BrowserTarget = "firefox";
  let extensionId: string | undefined;
  let help = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--help" || arg === "-h") {
      help = true;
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

  return { browser, extensionId, help };
}

function resolveManifestPath(home: string, env: Env, browser: BrowserTarget): string {
  if (browser === "firefox") {
    return path.join(home, ".mozilla", "native-messaging-hosts", `${HOST_NAME}.json`);
  }
  const configHome = env.XDG_CONFIG_HOME || path.join(home, ".config");
  return path.join(configHome, ...CHROMIUM_CONFIG_DIRS[browser], `${HOST_NAME}.json`);
}

/**
 * Installs the native messaging host for Firefox (default) or Chromium-family
 * browsers (`chrome`, `chromium`, `brave`, `edge`) on Linux:
 *   <data>/tabpilot/lib/tabpilot-host.mjs   copy of the bundled host
 *   <data>/tabpilot/bin/tabpilot-host       launcher pinning the Node binary
 *   <browser-native-messaging-dir>/tabpilot.json
 */
export async function installHost({
  env = process.env,
  nodePath,
  hostScript,
  browser = "firefox",
  extensionId,
}: InstallOptions) {
  if (!isBrowserTarget(browser)) {
    throw new Error(`unsupported browser ${JSON.stringify(browser)}; expected one of: ${BROWSER_TARGETS.join(", ")}`);
  }
  if (browser === "firefox") {
    if (extensionId !== undefined) {
      throw new Error(
        `extensionId is only supported for Chromium-family browsers (chrome, chromium, brave, edge), not "firefox"`,
      );
    }
  } else if (!extensionId || !CHROMIUM_EXTENSION_ID_PATTERN.test(extensionId)) {
    throw new Error(
      `browser ${JSON.stringify(browser)} requires a valid 32-character lowercase (a-p) extensionId`,
    );
  }

  const home = env.HOME;
  if (!home) throw new Error("HOME is not set");
  const dataDir = path.join(env.XDG_DATA_HOME || path.join(home, ".local", "share"), "tabpilot");
  const lib = path.join(dataDir, "lib", "tabpilot-host.mjs");
  const launcher = path.join(dataDir, "bin", "tabpilot-host");
  const manifest = resolveManifestPath(home, env, browser);

  for (const p of [nodePath, lib]) {
    if (/["$`\\\n]/.test(p)) throw new Error(`unsupported character in path ${JSON.stringify(p)}`);
  }

  await mkdir(path.dirname(lib), { recursive: true });
  await copyFile(hostScript, lib);

  await mkdir(path.dirname(launcher), { recursive: true });
  await writeFile(launcher, `#!/bin/sh\nexec "${nodePath}" "${lib}" "$@"\n`);
  await chmod(launcher, 0o755);

  await mkdir(path.dirname(manifest), { recursive: true });
  const body =
    browser === "firefox"
      ? {
          name: HOST_NAME,
          description: "TabPilot native messaging host",
          path: launcher,
          type: "stdio",
          allowed_extensions: [EXTENSION_ID],
        }
      : {
          name: HOST_NAME,
          description: "TabPilot native messaging host",
          path: launcher,
          type: "stdio",
          allowed_origins: [`chrome-extension://${extensionId}/`],
        };
  await writeFile(manifest, `${JSON.stringify(body, null, 2)}\n`);

  return { manifest, launcher, hostScript: lib };
}
