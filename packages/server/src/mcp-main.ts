import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { BRIDGE_UNAVAILABLE_MESSAGE, runBrowserCommand, runRecipe } from "./bridge-client.js";
import { createMcpServer } from "./mcp.js";
import { recipesDir, socketPath } from "./paths.js";

// Entry point launched by the agent (Claude Code, pi, Cursor) over stdio.
// stdout carries MCP messages only; diagnostics go to stderr.
const warn = (message: string) => process.stderr.write(`tabpilot-mcp: ${message}\n`);

function resolveSocketPath(): { ok: true; path: string } | { ok: false; message: string } {
  try {
    return { ok: true, path: socketPath() };
  } catch (error) {
    return { ok: false, message: `${BRIDGE_UNAVAILABLE_MESSAGE} (${(error as Error).message})` };
  }
}

const server = createMcpServer({
  recipesDir: recipesDir(),
  warn,
  run: async (name, args) => {
    const resolved = resolveSocketPath();
    if (!resolved.ok) return { id: "?", ok: false, error: { code: "bridge_unavailable", message: resolved.message } };
    return runRecipe(resolved.path, name, args);
  },
  browser: async (command) => {
    const resolved = resolveSocketPath();
    if (!resolved.ok) return { id: "?", ok: false, error: { code: "bridge_unavailable", message: resolved.message } };
    const timeoutMs =
      command.action === "wait_for_human"
        ? Math.max((command.timeoutMs ?? 120_000) + 10_000, 130_000)
        : undefined;
    return runBrowserCommand(resolved.path, command, timeoutMs ? { timeoutMs } : undefined);
  },
});

await server.connect(new StdioServerTransport());
