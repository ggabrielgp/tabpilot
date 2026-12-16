import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { BRIDGE_UNAVAILABLE_MESSAGE, BridgeClient, DEFAULT_TIMEOUT_MS } from "./bridge-client.js";
import { createMcpServer } from "./mcp.js";
import { recipesDir, runDir } from "./paths.js";

// Entry point launched by the agent (Claude Code, pi, Cursor) over stdio.
// stdout carries MCP messages only; diagnostics go to stderr.
const warn = (message: string) => process.stderr.write(`tabpilot-mcp: ${message}\n`);

function resolveRunDir(): { ok: true; path: string } | { ok: false; message: string } {
  try {
    return { ok: true, path: runDir() };
  } catch (error) {
    return { ok: false, message: `${BRIDGE_UNAVAILABLE_MESSAGE} (${(error as Error).message})` };
  }
}

// One client for the whole session: it discovers the browsers that are connected (one native host each), keeps
// one connection per browser, opened on the first call to it and reused by every later one (the registry is
// re-read and re-checked whenever it has to reconnect). It never keeps the process alive. Calls carry no browser
// selector yet, so they go to the most recently active browser; `bridge.listBrowsers()` and the `browser` option
// of `runRecipe`/`runBrowserCommand` are there for the tools that will expose them.
let bridge: BridgeClient | undefined;
let bridgePath: string | undefined;
function bridgeFor(run: string): BridgeClient {
  if (!bridge || bridgePath !== run) {
    bridge?.close();
    bridge = new BridgeClient(run);
    bridgePath = run;
  }
  return bridge;
}

const server = createMcpServer({
  recipesDir: recipesDir(),
  warn,
  listBrowsers: async () => {
    const resolved = resolveRunDir();
    if (!resolved.ok) return [];
    return bridgeFor(resolved.path).listBrowsers();
  },
  getLiveState: async (tabId, selector) => {
    const resolved = resolveRunDir();
    if (!resolved.ok) return { entry: null, tabs: [] };
    return bridgeFor(resolved.path).getLiveState(tabId, selector);
  },
  subscribeState: async (options) => {
    const resolved = resolveRunDir();
    if (!resolved.ok) throw new Error(resolved.message);
    return bridgeFor(resolved.path).subscribeState(options);
  },
  run: async (name, args, options) => {
    const resolved = resolveRunDir();
    if (!resolved.ok) return { id: "?", ok: false, error: { code: "bridge_unavailable", message: resolved.message } };
    return bridgeFor(resolved.path).runRecipe(name, args, options);
  },
  browser: async (command, options) => {
    const resolved = resolveRunDir();
    if (!resolved.ok) return { id: "?", ok: false, error: { code: "bridge_unavailable", message: resolved.message } };
    let timeoutMs: number | undefined;
    if (command.action === "wait_for_human") {
      timeoutMs = Math.max((command.timeoutMs ?? 120_000) + 10_000, 130_000);
    } else if (command.action === "act") {
      const waitBudget = command.actions.reduce(
        (sum, action) =>
          action.op === "waitFor" ? sum + (action.timeoutMs ?? (action.settled ? 10_000 : 5_000)) : sum,
        0,
      );
      if (waitBudget > 0) timeoutMs = Math.max(DEFAULT_TIMEOUT_MS, waitBudget + 30_000);
    }
    return bridgeFor(resolved.path).runBrowserCommand(command, {
      ...(options?.browser ? { browser: options.browser } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    });
  },
});

// Closing the MCP server (the agent went away) closes the bridge connections with it.
server.onclose = () => bridge?.close();

await server.connect(new StdioServerTransport());
