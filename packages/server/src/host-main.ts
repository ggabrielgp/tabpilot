import { startHost } from "./host.js";
import { recipesDir, socketPath } from "./paths.js";

// Entry point Firefox launches for connectNative("tabpilot").
// stdout carries native messages only; diagnostics go to stderr (shown in the browser console).
const log = (message: string) => process.stderr.write(`tabpilot-host: ${message}\n`);

try {
  const host = await startHost({
    input: process.stdin,
    output: process.stdout,
    socketPath: socketPath(),
    recipesDir: recipesDir(),
    log,
  });
  await host.closed;
  process.exit(0);
} catch (error) {
  log((error as Error).message);
  process.exit(1);
}
