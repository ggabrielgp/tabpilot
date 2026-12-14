import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chmod, mkdir, symlink, writeFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { MAX_BROWSER_TO_HOST_BYTES, encodeNativeMessage } from "@tabpilot/shared";
import { readEndpointFile, resolveBridgeEndpoint, runBrowserCommand, runRecipe } from "../src/bridge-client.js";
import { startHost, type Host } from "../src/host.js";
import { echoRecipe, fakeExtension, isWindows, symlinksAvailable, tempDirs, tick, writeRecipe } from "./helpers.js";

let dirs: Awaited<ReturnType<typeof tempDirs>>;
let host: Host | undefined;

beforeEach(async () => {
  dirs = await tempDirs();
  await writeRecipe(dirs.recipes, echoRecipe);
});
afterEach(async () => {
  await host?.close();
  host = undefined;
  await dirs.cleanup();
});

describe("bridge client", () => {
  it("reports a missing host clearly", async () => {
    expect(await runRecipe(dirs.socket, "spike_echo", {})).toEqual({
      id: expect.any(String),
      ok: false,
      error: { code: "bridge_unavailable", message: "TabPilot is not running: open Firefox with the TabPilot extension enabled" },
    });
  });

  it("completes a round trip through the host and the extension", async () => {
    const ext = fakeExtension();
    host = await startHost({ input: ext.input, output: ext.output, socketPath: dirs.socket, recipesDir: dirs.recipes, log: () => {} });
    const pending = runRecipe(dirs.socket, "spike_echo", { q: "hola" });
    const run = await ext.next();
    ext.reply({ id: run.id, ok: true, result: { echoed: run.args.q } });
    expect(await pending).toMatchObject({ ok: true, result: { echoed: "hola" } });
  });

  it("times out when the extension never answers", async () => {
    const ext = fakeExtension();
    host = await startHost({ input: ext.input, output: ext.output, socketPath: dirs.socket, recipesDir: dirs.recipes, log: () => {} });
    const started = Date.now();
    const response = await runRecipe(dirs.socket, "spike_echo", { q: "x" }, { timeoutMs: 150 });
    expect(response).toMatchObject({ ok: false, error: { code: "timeout", message: "the recipe did not finish within 150 ms" } });
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it("reports the host closing mid-run as extension_unavailable", async () => {
    const ext = fakeExtension();
    host = await startHost({ input: ext.input, output: ext.output, socketPath: dirs.socket, recipesDir: dirs.recipes, log: () => {} });
    const pending = runRecipe(dirs.socket, "spike_echo", { q: "x" });
    await ext.next();
    ext.input.end();
    expect(await pending).toMatchObject({ ok: false, error: { code: "extension_unavailable" } });
  });

  it("reports a missing host for runBrowserCommand", async () => {
    expect(await runBrowserCommand(dirs.socket, { action: "tabs" })).toEqual({
      id: expect.any(String),
      ok: false,
      error: { code: "bridge_unavailable", message: "TabPilot is not running: open Firefox with the TabPilot extension enabled" },
    });
  });

  it("completes a browser command round trip through host and extension", async () => {
    const ext = fakeExtension();
    host = await startHost({ input: ext.input, output: ext.output, socketPath: dirs.socket, recipesDir: dirs.recipes, log: () => {} });
    const pending = runBrowserCommand(dirs.socket, { action: "open", url: "https://example.com", newTab: true });
    const msg = await ext.next();
    expect(msg).toMatchObject({
      type: "browser",
      command: { action: "open", url: "https://example.com", newTab: true },
    });
    ext.reply({ id: msg.id, ok: true, result: { tabId: 7, url: "https://example.com" } });
    expect(await pending).toMatchObject({ ok: true, result: { tabId: 7, url: "https://example.com" } });
  });

  it("times out a browser command when the extension never answers", async () => {
    const ext = fakeExtension();
    host = await startHost({ input: ext.input, output: ext.output, socketPath: dirs.socket, recipesDir: dirs.recipes, log: () => {} });
    const started = Date.now();
    const response = await runBrowserCommand(dirs.socket, { action: "tabs" }, { timeoutMs: 150 });
    expect(response).toMatchObject({ ok: false, error: { code: "timeout" } });
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it("reports the host closing mid-browser-command as extension_unavailable", async () => {
    const ext = fakeExtension();
    host = await startHost({ input: ext.input, output: ext.output, socketPath: dirs.socket, recipesDir: dirs.recipes, log: () => {} });
    const pending = runBrowserCommand(dirs.socket, { action: "snapshot" });
    await ext.next();
    ext.input.end();
    expect(await pending).toMatchObject({ ok: false, error: { code: "extension_unavailable" } });
  });

  it("accepts a >1 MiB browser_screenshot reply end-to-end over the bridge endpoint", async () => {
    const ext = fakeExtension();
    host = await startHost({ input: ext.input, output: ext.output, socketPath: dirs.socket, recipesDir: dirs.recipes, log: () => {} });
    const pending = runBrowserCommand(dirs.socket, { action: "screenshot" });
    const msg = await ext.next();
    expect(msg).toMatchObject({ type: "browser", command: { action: "screenshot" } });

    const largeData = "A".repeat(1_260_000);
    ext.input.write(
      encodeNativeMessage(
        {
          id: msg.id,
          ok: true,
          result: {
            tabId: 7,
            url: "https://example.com",
            title: "Example",
            mimeType: "image/jpeg",
            data: largeData,
          },
        },
        MAX_BROWSER_TO_HOST_BYTES,
      ),
    );

    const response = await pending;
    expect(response).toEqual({
      id: expect.any(String),
      ok: true,
      result: {
        tabId: 7,
        url: "https://example.com",
        title: "Example",
        mimeType: "image/jpeg",
        data: largeData,
      },
    });
  });
});

// POSIX-only: a Windows named pipe has no directory, owner or mode to verify.
describe.skipIf(isWindows)("bridge client refuses an unsafe socket directory (POSIX)", () => {
  it("does not connect when the socket directory is writable by other users", async () => {
    const dir = path.dirname(dirs.socket);
    await mkdir(dir);
    await chmod(dir, 0o777);
    let connections = 0;
    const impostor = net.createServer(() => {
      connections += 1;
    });
    await new Promise<void>((resolve) => impostor.listen(dirs.socket, resolve));
    try {
      const response = await runRecipe(dirs.socket, "spike_echo", {});
      expect(response).toMatchObject({ ok: false, error: { code: "bridge_unavailable" } });
      expect((response as { error: { message: string } }).error.message).toContain("writable by other users");
      await tick(20);
      expect(connections).toBe(0);
    } finally {
      impostor.close();
    }
  });

  it("does not follow a symlinked socket directory", async () => {
    const real = path.join(dirs.root, "real-run");
    await mkdir(real, { mode: 0o700 });
    await symlink(real, path.dirname(dirs.socket));
    expect(await runBrowserCommand(dirs.socket, { action: "tabs" })).toMatchObject({
      ok: false,
      error: { code: "bridge_unavailable" },
    });
  });
});

const PIPE_A = String.raw`\\.\pipe\tabpilot-0123456789abcdef0123456789abcdef`;

describe("endpoint file (readEndpointFile; pure file logic, runs on every OS)", () => {
  const endpointFile = () => path.join(dirs.root, "run", "endpoint");
  const publish = async (text: string) => {
    await mkdir(path.dirname(endpointFile()), { recursive: true });
    await writeFile(endpointFile(), text);
  };

  it("returns the pipe name, ignoring a trailing newline", async () => {
    await publish(`${PIPE_A}\n`);
    expect(await readEndpointFile(endpointFile())).toBe(PIPE_A);
    await publish(PIPE_A);
    expect(await readEndpointFile(endpointFile())).toBe(PIPE_A);
  });

  it("treats a missing file as not running", async () => {
    expect(await readEndpointFile(endpointFile())).toBeUndefined();
  });

  it.each([
    ["the old predictable name", String.raw`\\.\pipe\tabpilot-ana`],
    ["somebody else's pipe", String.raw`\\.\pipe\other`],
    ["a remote pipe", String.raw`\\evil\pipe\tabpilot-0123456789abcdef0123456789abcdef`],
    ["garbage", "not a pipe\n"],
    ["empty", ""],
    ["two lines", `${PIPE_A}\n${PIPE_A}\n`],
  ])("refuses a file naming %s", async (_label, text) => {
    await publish(text);
    expect(await readEndpointFile(endpointFile())).toBeUndefined();
  });

  it("refuses a directory in place of the file", async () => {
    await mkdir(endpointFile(), { recursive: true });
    expect(await readEndpointFile(endpointFile())).toBeUndefined();
  });

  it.skipIf(!symlinksAvailable)("refuses a symlink in place of the file", async () => {
    const real = path.join(dirs.root, "real-endpoint");
    await writeFile(real, PIPE_A);
    await mkdir(path.dirname(endpointFile()), { recursive: true });
    await symlink(real, endpointFile());
    expect(await readEndpointFile(endpointFile())).toBeUndefined();
  });

  it("resolves a POSIX endpoint to itself and a Windows endpoint through its file", async () => {
    expect(await resolveBridgeEndpoint("/run/user/1000/tabpilot/host.sock", "linux")).toBe("/run/user/1000/tabpilot/host.sock");
    await publish(PIPE_A);
    expect(await resolveBridgeEndpoint(endpointFile(), "win32")).toBe(PIPE_A);
    expect(await resolveBridgeEndpoint(path.join(dirs.root, "nope"), "win32")).toBeUndefined();
  });
});

// Windows only: named pipes are what the endpoint file points at, and squatting is a Windows-only threat.
describe.skipIf(!isWindows)("bridge client on Windows named pipes", () => {
  const unavailable = { ok: false, error: { code: "bridge_unavailable", message: "TabPilot is not running: open Firefox with the TabPilot extension enabled" } };

  /** The pre-endpoint-file name `\\.\pipe\tabpilot-<user>` that any local process could create first. */
  const oldPredictableName = () => String.raw`\\.\pipe\tabpilot-` + os.userInfo().username.toLowerCase();

  const listenImpostor = async (name: string) => {
    let connections = 0;
    let bytes = 0;
    const server = net.createServer((socket) => {
      connections += 1;
      socket.on("data", (chunk) => (bytes += chunk.length));
      socket.on("error", () => {});
    });
    await new Promise<void>((resolve, reject) => server.once("error", reject).listen(name, resolve));
    return { stats: () => ({ connections, bytes }), close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
  };

  it("never talks to an impostor squatting the old predictable pipe name", async () => {
    const impostor = await listenImpostor(oldPredictableName());
    try {
      expect(await runRecipe(dirs.socket, "spike_echo", {})).toMatchObject(unavailable);
      expect(await runBrowserCommand(dirs.socket, { action: "tabs" })).toMatchObject(unavailable);
      await tick(50);
      expect(impostor.stats()).toEqual({ connections: 0, bytes: 0 });
    } finally {
      await impostor.close();
    }
  });

  it("still reaches the real host while an impostor squats the old name", async () => {
    const impostor = await listenImpostor(oldPredictableName());
    try {
      const ext = fakeExtension();
      host = await startHost({ input: ext.input, output: ext.output, socketPath: dirs.socket, recipesDir: dirs.recipes, log: () => {} });
      const pending = runRecipe(dirs.socket, "spike_echo", { q: "real" });
      const run = await ext.next();
      ext.reply({ id: run.id, ok: true, result: { echoed: run.args.q } });
      expect(await pending).toMatchObject({ ok: true, result: { echoed: "real" } });
      expect(impostor.stats()).toEqual({ connections: 0, bytes: 0 });
    } finally {
      await impostor.close();
    }
  });

  it("reports a stale endpoint file (nothing listens on the pipe it names) as not running", async () => {
    await mkdir(path.dirname(dirs.socket), { recursive: true });
    await writeFile(dirs.socket, `${PIPE_A}\n`);
    expect(await runRecipe(dirs.socket, "spike_echo", {})).toMatchObject(unavailable);
  });

  it("reports an endpoint file that is a directory as not running", async () => {
    await mkdir(dirs.socket, { recursive: true });
    expect(await runRecipe(dirs.socket, "spike_echo", {})).toMatchObject(unavailable);
  });

  it("does not connect to a pipe that is not a TabPilot random name, even if the endpoint file says so", async () => {
    const other = String.raw`\\.\pipe\tabpilot-test-impostor-` + process.pid;
    const impostor = await listenImpostor(other);
    try {
      await mkdir(path.dirname(dirs.socket), { recursive: true });
      await writeFile(dirs.socket, other);
      expect(await runRecipe(dirs.socket, "spike_echo", {})).toMatchObject(unavailable);
      await tick(50);
      expect(impostor.stats().connections).toBe(0);
    } finally {
      await impostor.close();
    }
  });
});
