import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { BRIDGE_UNAVAILABLE_MESSAGE, BridgeClient } from "./bridge-client.js";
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

// One connection to the native host, opened on the first call and reused by every later one (the
// endpoint is re-resolved and re-checked whenever it has to reconnect). It never keeps the process alive.
let bridge: BridgeClient | undefined;
let bridgePath: string | undefined;
function bridgeFor(endpoint: string): BridgeClient {
  if (!bridge || bridgePath !== endpoint) {
    bridge?.close();
    bridge = new BridgeClient(endpoint);
    bridgePath = endpoint;
  }
  return bridge;
}

const server = createMcpServer({
  recipesDir: recipesDir(),
  warn,
  run: async (name, args) => {
    const resolved = resolveSocketPath();
    if (!resolved.ok) return { id: "?", ok: false, error: { code: "bridge_unavailable", message: resolved.message } };
    return bridgeFor(resolved.path).runRecipe(name, args);
  },
  browser: async (command) => {
    const resolved = resolveSocketPath();
    if (!resolved.ok) return { id: "?", ok: false, error: { code: "bridge_unavailable", message: resolved.message } };
    const timeoutMs =
      command.action === "wait_for_human"
        ? Math.max((command.timeoutMs ?? 120_000) + 10_000, 130_000)
        : undefined;
    return bridgeFor(resolved.path).runBrowserCommand(command, timeoutMs ? { timeoutMs } : undefined);
  },
});

// Closing the MCP server (the agent went away) closes the bridge connection with it.
server.onclose = () => bridge?.close();

await server.connect(new StdioServerTransport());
