import { randomUUID } from "node:crypto";
import net from "node:net";
import path from "node:path";
import {
  LineDecoder,
  MAX_BROWSER_TO_HOST_BYTES,
  RunResponseSchema,
  encodeLine,
  type BridgeError,
  type BrowserCommand,
  type RunResponse,
} from "@tabpilot/shared";
import { UnsafeSocketDirError, checkPrivateDir } from "./paths.js";

export const DEFAULT_TIMEOUT_MS = 60_000;
export const BRIDGE_UNAVAILABLE_MESSAGE = "TabPilot is not running: open Firefox with the TabPilot extension enabled";

/**
 * POSIX only: refuses to talk to a socket whose directory is not ours and private, so a
 * directory pre-created by another user (e.g. in a shared tmp dir) cannot impersonate the host.
 * Returns an error message, or `undefined` when it is fine to connect (including a missing directory,
 * which `net.connect` reports as "not running").
 */
async function unsafeSocketDirProblem(socketPath: string): Promise<string | undefined> {
  if (process.platform === "win32") return undefined;
  try {
    await checkPrivateDir(path.dirname(socketPath), { tighten: false });
  } catch (error) {
    if (error instanceof UnsafeSocketDirError) return `refusing to use an unsafe TabPilot socket directory: ${error.message}`;
    // ENOENT and other errors surface through the connection attempt below.
  }
  return undefined;
}

async function sendBridgeRequest(
  socketPath: string,
  payload: (id: string) => Record<string, unknown>,
  timeoutMs: number,
  timeoutSubject: string,
): Promise<RunResponse> {
  const id = randomUUID();
  const problem = await unsafeSocketDirProblem(socketPath);
  if (problem) return { id, ok: false, error: { code: "bridge_unavailable", message: problem } };
  return new Promise((resolve) => {
    let settled = false;
    const socket = net.connect(socketPath);
    const finish = (response: RunResponse) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(response);
    };
    const failWith = (code: BridgeError["code"], message: string) => finish({ id, ok: false, error: { code, message } });

    const timer = setTimeout(() => failWith("timeout", `${timeoutSubject} did not finish within ${timeoutMs} ms`), timeoutMs);

    socket.once("connect", () => socket.write(encodeLine(payload(id))));
    socket.on("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT" || error.code === "ECONNREFUSED") failWith("bridge_unavailable", BRIDGE_UNAVAILABLE_MESSAGE);
      else failWith("bridge_unavailable", `cannot reach the TabPilot native host: ${error.message}`);
    });
    socket.on("close", () => failWith("extension_unavailable", "the TabPilot native host closed the connection"));

    const decoder = new LineDecoder(MAX_BROWSER_TO_HOST_BYTES);
    socket.on("data", (chunk) => {
      let messages: unknown[];
      try {
        messages = decoder.push(chunk);
      } catch (error) {
        return failWith("internal", `invalid reply from the native host: ${(error as Error).message}`);
      }
      for (const message of messages) {
        const parsed = RunResponseSchema.safeParse(message);
        if (!parsed.success) return failWith("internal", "invalid reply from the native host");
        // "?" answers a request the host could not parse at all.
        if (parsed.data.id === id || parsed.data.id === "?") return finish({ ...parsed.data, id });
      }
    });
  });
}

/**
 * Sends one run request to the native host over its local endpoint (Unix socket or Windows named pipe) and waits for
 * the matching response. Never throws: failures come back as error responses.
 */
export function runRecipe(
  socketPath: string,
  name: string,
  args: Record<string, unknown>,
  { timeoutMs = DEFAULT_TIMEOUT_MS }: { timeoutMs?: number } = {},
): Promise<RunResponse> {
  return sendBridgeRequest(socketPath, (id) => ({ id, type: "run", name, args }), timeoutMs, "the recipe");
}

/**
 * Sends one live browser command to the native host over its local endpoint and
 * waits for the matching response. Never throws: failures come back as error responses.
 */
export function runBrowserCommand(
  socketPath: string,
  command: BrowserCommand,
  { timeoutMs = DEFAULT_TIMEOUT_MS }: { timeoutMs?: number } = {},
): Promise<RunResponse> {
  return sendBridgeRequest(socketPath, (id) => ({ id, type: "browser", command }), timeoutMs, "the browser command");
}
