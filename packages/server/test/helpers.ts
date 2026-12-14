import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { resolveBridgeEndpoint } from "../src/bridge-client.js";
import { LineDecoder, NativeMessageDecoder, encodeLine, encodeNativeMessage } from "@tabpilot/shared";

export const echoRecipe = {
  version: 0,
  name: "spike_echo",
  description: "Echo the query",
  domain: "example.com",
  effects: "read-only",
  params: { q: { type: "string", description: "Query" } },
  steps: [{ op: "goto", url: "https://example.com/?q={q}" }],
  extract: { target: { locators: [{ css: "h1" }] } },
};

export const isWindows = process.platform === "win32";

/**
 * Whether this process may create symlinks. Always true on POSIX; on Windows it needs
 * Developer Mode or elevation, so symlink-dependent tests are skipped when it is false.
 */
export const symlinksAvailable: boolean = await (async () => {
  const probe = await mkdtemp(path.join(tmpdir(), "rmcp-link-"));
  try {
    await writeFile(path.join(probe, "target"), "x");
    await symlink(path.join(probe, "target"), path.join(probe, "link"));
    return true;
  } catch {
    return false;
  } finally {
    await rm(probe, { recursive: true, force: true });
  }
})();

export async function tempDirs() {
  // Short base path: Unix socket paths are limited to ~108 bytes.
  const root = await mkdtemp(path.join(tmpdir(), "rmcp-"));
  const recipes = path.join(root, "recipes");
  await mkdir(recipes);
  return {
    root,
    recipes,
    // The bridge endpoint locator: a socket path on POSIX, the endpoint file naming the host's
    // random named pipe on Windows (see paths.ts socketPath).
    socket: path.join(root, "run", isWindows ? "endpoint" : "host.sock"),
    cleanup: () => rm(root, { recursive: true, force: true }),
  };
}

export async function writeRecipe(dir: string, recipe: Record<string, unknown>, file = `${recipe.name}.json`) {
  await writeFile(path.join(dir, file), JSON.stringify(recipe));
}

/** Simulates the browser end of native messaging. */
export function fakeExtension() {
  const input = new PassThrough(); // host stdin (browser -> host)
  const output = new PassThrough(); // host stdout (host -> browser)
  const decoder = new NativeMessageDecoder();
  const received: any[] = [];
  const waiters: Array<() => void> = [];
  output.on("data", (chunk: Buffer) => {
    received.push(...decoder.push(chunk));
    waiters.splice(0).forEach((w) => w());
  });
  return {
    input,
    output,
    received,
    async next(): Promise<any> {
      while (received.length === 0) await new Promise<void>((r) => waiters.push(r));
      return received.shift();
    },
    reply(message: unknown) {
      input.write(encodeNativeMessage(message));
    },
  };
}

/** A minimal NDJSON socket client like the MCP server's bridge client. */
export async function socketClient(endpoint: string) {
  const target = await resolveBridgeEndpoint(endpoint);
  if (!target) throw Object.assign(new Error(`no TabPilot host is published at ${endpoint}`), { code: "ENOENT" });
  const socket = net.connect(target);
  await new Promise<void>((resolve, reject) => socket.once("connect", resolve).once("error", reject));
  const decoder = new LineDecoder();
  const received: any[] = [];
  const waiters: Array<() => void> = [];
  let ended = false;
  const wake = () => waiters.splice(0).forEach((w) => w());
  socket.on("data", (chunk) => {
    received.push(...decoder.push(chunk));
    wake();
  });
  socket.on("close", () => {
    ended = true;
    wake();
  });
  return {
    socket,
    send: (value: unknown) => socket.write(encodeLine(value)),
    sendRaw: (text: string) => socket.write(text),
    async next(): Promise<any> {
      while (received.length === 0) {
        if (ended) throw new Error("socket closed");
        await new Promise<void>((r) => waiters.push(r));
      }
      return received.shift();
    },
    get closed() {
      return ended;
    },
    close: () => socket.destroy(),
  };
}

export const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));

/** Polls `condition` until it holds (named-pipe teardown is slower than a fixed 20 ms tick). */
export async function waitUntil(condition: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition() && Date.now() < deadline) await tick(10);
}
