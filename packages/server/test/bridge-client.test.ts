import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chmod, mkdir, symlink } from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { MAX_BROWSER_TO_HOST_BYTES, encodeNativeMessage } from "@tabpilot/shared";
import { runBrowserCommand, runRecipe } from "../src/bridge-client.js";
import { startHost, type Host } from "../src/host.js";
import { echoRecipe, fakeExtension, isWindows, tempDirs, tick, writeRecipe } from "./helpers.js";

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
