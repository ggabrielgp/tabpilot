import { fileURLToPath } from "node:url";
import { BROWSER_TARGETS, installHost, parseInstallArgs, uninstallHost } from "./install.js";

const USAGE = `Usage: tabpilot-install [--browser <${BROWSER_TARGETS.join("|")}>] [--extension-id <32-char-id>]
       tabpilot-install --uninstall [--browser <${BROWSER_TARGETS.join("|")}>]

Options:
  --browser <target>      Target browser (default: firefox). "arc" is macOS-only.
  --extension-id <id>     Chromium extension ID (32 chars a-p; required for every browser except firefox)
  --uninstall             Remove what install wrote for the target browser (manifest, Windows registry key and,
                          once no other browser uses them, the launcher and the copied host)
  -h, --help              Show this help message
`;

// Run from the bundle: node packages/server/dist/tabpilot-install.mjs
try {
  const { browser, extensionId, uninstall, help } = parseInstallArgs(process.argv.slice(2));
  if (help) {
    process.stdout.write(USAGE);
    process.exit(0);
  }
  if (uninstall) {
    const { removed, kept } = await uninstallHost({ browser });
    const lines = [`Uninstalled native messaging host (${browser}):`];
    lines.push(...(removed.length ? removed.map((item) => `  removed: ${item}`) : ["  nothing to remove"]));
    lines.push(...kept.map((item) => `  kept: ${item}`));
    console.log(lines.join("\n"));
  } else {
    const hostScript = fileURLToPath(new URL("./tabpilot-host.mjs", import.meta.url));
    const { manifest, launcher, registryKey } = await installHost({
      nodePath: process.execPath,
      hostScript,
      browser,
      extensionId,
    });
    console.log(
      `Installed native messaging host (${browser}):\n  manifest: ${manifest}\n  launcher: ${launcher}` +
        (registryKey ? `\n  registry: ${registryKey}` : ""),
    );
  }
} catch (error) {
  process.stderr.write(`tabpilot-install: ${(error as Error).message}\n${USAGE}`);
  process.exit(1);
}
