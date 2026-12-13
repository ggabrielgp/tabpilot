import { fileURLToPath } from "node:url";
import { BROWSER_TARGETS, installHost, parseInstallArgs } from "./install.js";

const USAGE = `Usage: tabpilot-install [--browser <${BROWSER_TARGETS.join("|")}>] [--extension-id <32-char-id>]

Options:
  --browser <target>      Target browser (default: firefox)
  --extension-id <id>     Chromium extension ID (32 chars a-p; required for chrome/chromium/brave/edge)
  -h, --help              Show this help message
`;

// Run from the bundle: node packages/server/dist/tabpilot-install.mjs
try {
  const { browser, extensionId, help } = parseInstallArgs(process.argv.slice(2));
  if (help) {
    process.stdout.write(USAGE);
    process.exit(0);
  }
  const hostScript = fileURLToPath(new URL("./tabpilot-host.mjs", import.meta.url));
  const { manifest, launcher } = await installHost({
    nodePath: process.execPath,
    hostScript,
    browser,
    extensionId,
  });
  console.log(`Installed native messaging host (${browser}):\n  manifest: ${manifest}\n  launcher: ${launcher}`);
} catch (error) {
  process.stderr.write(`tabpilot-install: ${(error as Error).message}\n${USAGE}`);
  process.exit(1);
}
