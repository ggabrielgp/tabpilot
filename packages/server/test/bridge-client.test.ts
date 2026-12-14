import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chmod, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { MAX_BROWSER_TO_HOST_BYTES, encodeNativeMessage } from "@tabpilot/shared";
import { BridgeClient, readEndpointFile, resolveBridgeEndpoint, runBrowserCommand, runRecipe } from "../src/bridge-client.js";
import { startHost, type Host } from "../src/host.js";
import { echoRecipe, fakeBridgeHost, fakeExtension, isWindows, symlinksAvailable, tempDirs, tick, waitUntil, writeRecipe } from "./helpers.js";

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

/** Reply lines for several messages in one string, so they are written in a single chunk. */
function lines(...messages: unknown[]): string {
  return messages.map((m) => JSON.stringify(m) + "\n").join("");
}

describe("persistent connection (BridgeClient)", () => {
  const unavailable = { ok: false, error: { code: "bridge_unavailable", message: "TabPilot is not running: open Firefox with the TabPilot extension enabled" } };
  let fake: ReturnType<typeof fakeBridgeHost>;
  let client: BridgeClient;

  beforeEach(() => {
    fake = fakeBridgeHost(dirs.socket);
    client = new BridgeClient(dirs.socket);
  });
  afterEach(async () => {
    client.close();
    await fake.stop();
  });

  /** Answers the next request on `connection` with `result`. */
  const answer = async (connection: (typeof fake.connections)[number], result: unknown) => {
    const request = await connection.next();
    connection.reply({ id: request.id, ok: true, result });
    return request;
  };
  /** One completed call, so a connection exists. */
  const warmUp = async () => {
    const first = client.runBrowserCommand({ action: "tabs" });
    await waitUntil(() => fake.connections.length >= 1);
    await answer(fake.connections[fake.connections.length - 1]!, 0);
    await first;
  };

  it("connects lazily, on the first call", async () => {
    await fake.start();
    await tick(50);
    expect(fake.connections).toHaveLength(0);
    const pending = client.runBrowserCommand({ action: "tabs" });
    await waitUntil(() => fake.connections.length === 1);
    await answer(fake.connections[0]!, []);
    expect(await pending).toMatchObject({ ok: true, result: [] });
  });

  it("serves sequential calls over ONE connection, with a distinct request id each", async () => {
    await fake.start();
    const first = client.runRecipe("spike_echo", { q: 1 });
    await waitUntil(() => fake.connections.length === 1);
    const a = await answer(fake.connections[0]!, "one");
    expect(await first).toMatchObject({ ok: true, result: "one" });

    const second = client.runBrowserCommand({ action: "tabs" });
    const b = await answer(fake.connections[0]!, "two");
    expect(await second).toMatchObject({ ok: true, result: "two" });

    expect(fake.connections).toHaveLength(1);
    expect(a).toMatchObject({ type: "run", name: "spike_echo", args: { q: 1 } });
    expect(b).toMatchObject({ type: "browser", command: { action: "tabs" } });
    expect(a.id).not.toBe(b.id);
  });

  it("answers with the id of the request that was sent", async () => {
    await fake.start();
    const pending = client.runBrowserCommand({ action: "tabs" });
    await waitUntil(() => fake.connections.length === 1);
    const request = await answer(fake.connections[0]!, "x");
    expect(await pending).toEqual({ id: request.id, ok: true, result: "x" });
  });

  it("matches concurrent calls to their replies when replies arrive out of order", async () => {
    await fake.start();
    const calls = ["a", "b", "c"].map((q) => client.runRecipe("spike_echo", { q }));
    await waitUntil(() => fake.connections[0]?.requests.length === 3);
    expect(fake.connections).toHaveLength(1);
    const requests = fake.connections[0]!.requests;
    expect(new Set(requests.map((r) => r.id)).size).toBe(3);

    // Reversed; the last two travel in a single chunk (several lines per chunk).
    const reply = (r: any) => ({ id: r.id, ok: true, result: `got-${r.args.q}` });
    fake.connections[0]!.reply(lines(reply(requests[2]), reply(requests[1])));
    await tick(20);
    fake.connections[0]!.reply(reply(requests[0]));

    expect((await Promise.all(calls)).map((r) => (r as any).result)).toEqual(["got-a", "got-b", "got-c"]);
  });

  it("reassembles a reply split across several chunks, even inside a multi-byte character", async () => {
    await fake.start();
    const pending = client.runBrowserCommand({ action: "tabs" });
    await waitUntil(() => fake.connections.length === 1);
    const request = await fake.connections[0]!.next();
    const text = "ñandú ".repeat(50);
    const bytes = Buffer.from(JSON.stringify({ id: request.id, ok: true, result: { text } }) + "\n");
    const cut = Math.floor(bytes.length / 3);
    const socket = fake.connections[0]!.socket;
    socket.write(bytes.subarray(0, cut));
    await tick(20);
    socket.write(bytes.subarray(cut, cut * 2 + 1));
    await tick(20);
    socket.write(bytes.subarray(cut * 2 + 1));
    expect(await pending).toMatchObject({ ok: true, result: { text } });
  });

  it("fails every in-flight call when the host drops, then reconnects on the next call (to a NEW pipe name on Windows)", async () => {
    await fake.start();
    const calls = [client.runBrowserCommand({ action: "tabs" }), client.runRecipe("spike_echo", {})];
    await waitUntil(() => fake.connections[0]?.requests.length === 2);
    const firstAddress = fake.address;

    await fake.stop();
    for (const response of await Promise.all(calls)) {
      expect(response).toMatchObject({ ok: false, error: { code: "extension_unavailable" } });
    }

    await fake.start();
    if (isWindows) expect(fake.address).not.toBe(firstAddress);
    const again = client.runBrowserCommand({ action: "tabs" });
    await waitUntil(() => fake.connections.length === 2);
    await answer(fake.connections[1]!, "back");
    expect(await again).toMatchObject({ ok: true, result: "back" });
  });

  it("reports a host that is gone as not running, and uses it again as soon as it is back", async () => {
    await fake.start();
    await warmUp();
    await fake.stop();
    await rm(dirs.socket, { force: true });
    expect(await client.runBrowserCommand({ action: "tabs" })).toMatchObject(unavailable);

    await fake.start();
    const back = client.runBrowserCommand({ action: "tabs" });
    await waitUntil(() => fake.connections.length === 2);
    await answer(fake.connections[1]!, 2);
    expect(await back).toMatchObject({ ok: true, result: 2 });
  });

  it("times out one call without disturbing the others and drops its late reply", async () => {
    await fake.start();
    const slow = client.runRecipe("spike_echo", { q: "slow" }, { timeoutMs: 100 });
    const other = client.runRecipe("spike_echo", { q: "other" }, { timeoutMs: 5000 });
    await waitUntil(() => fake.connections[0]?.requests.length === 2);
    const [slowRequest, otherRequest] = fake.connections[0]!.requests;

    expect(await slow).toMatchObject({ ok: false, error: { code: "timeout", message: "the recipe did not finish within 100 ms" } });
    // The late reply to the timed-out call arrives before the live one's.
    fake.connections[0]!.reply({ id: slowRequest.id, ok: true, result: "late" });
    fake.connections[0]!.reply({ id: otherRequest.id, ok: true, result: "on time" });
    expect(await other).toMatchObject({ ok: true, result: "on time" });

    // The connection survived the timeout and keeps working.
    const next = client.runBrowserCommand({ action: "tabs" });
    await waitUntil(() => fake.connections[0]!.requests.length === 3);
    fake.connections[0]!.reply({ id: fake.connections[0]!.requests[2].id, ok: true, result: "still here" });
    expect(await next).toMatchObject({ ok: true, result: "still here" });
    expect(fake.connections).toHaveLength(1);
  });

  it("applies each call's own timeout", async () => {
    await fake.start();
    const short = client.runBrowserCommand({ action: "tabs" }, { timeoutMs: 80 });
    const long = client.runBrowserCommand({ action: "tabs" }, { timeoutMs: 3000 });
    await waitUntil(() => fake.connections[0]?.requests.length === 2);
    expect(await short).toMatchObject({ ok: false, error: { code: "timeout" } });
    fake.connections[0]!.reply({ id: fake.connections[0]!.requests[1].id, ok: true, result: "ok" });
    expect(await long).toMatchObject({ ok: true, result: "ok" });
  });

  it("fails everything in flight and reconnects after the host sends a corrupt line", async () => {
    await fake.start();
    const calls = [client.runBrowserCommand({ action: "tabs" }), client.runBrowserCommand({ action: "tabs" })];
    await waitUntil(() => fake.connections[0]?.requests.length === 2);
    fake.connections[0]!.reply("this is not json\n");
    for (const response of await Promise.all(calls)) {
      expect(response).toMatchObject({ ok: false, error: { code: "internal" } });
    }
    const again = client.runBrowserCommand({ action: "tabs" });
    await waitUntil(() => fake.connections.length === 2);
    await answer(fake.connections[1]!, "fresh");
    expect(await again).toMatchObject({ ok: true, result: "fresh" });
  });

  it("fails only the call whose reply is malformed", async () => {
    await fake.start();
    const bad = client.runBrowserCommand({ action: "tabs" });
    const good = client.runBrowserCommand({ action: "tabs" });
    await waitUntil(() => fake.connections[0]?.requests.length === 2);
    const [badRequest, goodRequest] = fake.connections[0]!.requests;
    fake.connections[0]!.reply({ id: badRequest.id, ok: "nope" });
    fake.connections[0]!.reply({ id: goodRequest.id, ok: true, result: "fine" });
    expect(await bad).toMatchObject({ ok: false, error: { code: "internal", message: "invalid reply from the native host" } });
    expect(await good).toMatchObject({ ok: true, result: "fine" });
  });

  it("ignores a reply for an id nobody is waiting for", async () => {
    await fake.start();
    const pending = client.runBrowserCommand({ action: "tabs" });
    await waitUntil(() => fake.connections.length === 1);
    const request = await fake.connections[0]!.next();
    fake.connections[0]!.reply({ id: "never-sent", ok: true, result: "stray" });
    fake.connections[0]!.reply({ id: request.id, ok: true, result: "mine" });
    expect(await pending).toMatchObject({ ok: true, result: "mine" });
  });

  it("close() fails in-flight calls and closes the socket; the client reconnects if used again", async () => {
    await fake.start();
    const pending = client.runBrowserCommand({ action: "tabs" });
    await waitUntil(() => fake.connections[0]?.requests.length === 1);
    client.close();
    expect(await pending).toMatchObject({ ok: false, error: { code: "bridge_unavailable" } });
    await waitUntil(() => fake.connections[0]!.closed);
    expect(fake.connections[0]!.closed).toBe(true);

    const again = client.runBrowserCommand({ action: "tabs" });
    await waitUntil(() => fake.connections.length === 2);
    await answer(fake.connections[1]!, "reopened");
    expect(await again).toMatchObject({ ok: true, result: "reopened" });
  });

  it("does not keep the process alive while idle: the socket is ref'd only while a call is in flight", async () => {
    await fake.start();
    await warmUp();
    await tick(20);
    const handles = () => process.getActiveResourcesInfo().filter((r) => r.endsWith("Wrap")).length;
    const idle = handles();

    const pending = client.runBrowserCommand({ action: "tabs" });
    await waitUntil(() => fake.connections[0]!.requests.length === 2);
    expect(handles()).toBeGreaterThan(idle);

    await answer(fake.connections[0]!, 1);
    await pending;
    await tick(20);
    expect(handles()).toBe(idle);
  });

  // The endpoint resolution and its security checks run on EVERY connect, reconnects included.
  describe.skipIf(!isWindows)("reconnect re-reads the endpoint file (Windows)", () => {
    it("treats a stale endpoint file left behind by a dead host as not running", async () => {
      await fake.start();
      await warmUp();
      await fake.stop();
      await writeFile(dirs.socket, `${PIPE_A}\n`);
      expect(await client.runBrowserCommand({ action: "tabs" })).toMatchObject(unavailable);
    });

    it("refuses a replaced endpoint file naming a pipe that is not a TabPilot name, and never connects to it", async () => {
      await fake.start();
      await warmUp();
      await fake.stop();

      const other = String.raw`\\.\pipe\tabpilot-test-impostor-` + process.pid;
      let impostorConnections = 0;
      const impostor = net.createServer((socket) => {
        impostorConnections += 1;
        socket.on("error", () => {});
      });
      await new Promise<void>((resolve) => impostor.listen(other, resolve));
      try {
        await writeFile(dirs.socket, other);
        expect(await client.runBrowserCommand({ action: "tabs" })).toMatchObject(unavailable);
        await tick(50);
        expect(impostorConnections).toBe(0);
      } finally {
        await new Promise<void>((resolve) => impostor.close(() => resolve()));
      }
    });

    it("refuses an endpoint file turned into a directory", async () => {
      await fake.start();
      await warmUp();
      await fake.stop();
      await rm(dirs.socket, { force: true });
      await mkdir(dirs.socket);
      expect(await client.runBrowserCommand({ action: "tabs" })).toMatchObject(unavailable);
    });
  });

  describe.skipIf(isWindows)("reconnect re-checks the socket directory (POSIX)", () => {
    it("refuses to reconnect once the socket directory became writable by others", async () => {
      await fake.start();
      await warmUp();
      await fake.stop();
      await fake.start();
      await chmod(path.dirname(dirs.socket), 0o777);
      const response = await client.runBrowserCommand({ action: "tabs" });
      expect(response).toMatchObject({ ok: false, error: { code: "bridge_unavailable" } });
      expect((response as { error: { message: string } }).error.message).toContain("writable by other users");
      await tick(30);
      expect(fake.connections).toHaveLength(1);
    });
  });
});

describe.skipIf(!process.env.TABPILOT_BENCH)("round-trip latency, per-call connection vs persistent (opt-in: TABPILOT_BENCH=1)", () => {
  const N = 50;
  const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;

  it(`times ${N} sequential round trips against an instantly answering fake host`, async () => {
    const fake = fakeBridgeHost(dirs.socket);
    await fake.start();
    // Answer every request on every connection as soon as it shows up.
    const answered = new WeakMap<object, number>();
    let stopped = false;
    const responder = (async () => {
      while (!stopped) {
        for (const connection of fake.connections) {
          let done = answered.get(connection) ?? 0;
          while (done < connection.requests.length) {
            connection.reply({ id: connection.requests[done].id, ok: true, result: 1 });
            done += 1;
          }
          answered.set(connection, done);
        }
        await new Promise((r) => setImmediate(r));
      }
    })();
    const time = async (call: () => Promise<unknown>) => {
      const samples: number[] = [];
      for (let i = 0; i < N; i++) {
        const start = performance.now();
        await call();
        samples.push(performance.now() - start);
      }
      return { total: samples.reduce((a, b) => a + b, 0), median: median(samples) };
    };
    try {
      await runBrowserCommand(dirs.socket, { action: "tabs" }); // warm up
      const perCall = await time(() => runBrowserCommand(dirs.socket, { action: "tabs" }));
      const persistent = new BridgeClient(dirs.socket);
      await persistent.runBrowserCommand({ action: "tabs" }); // the one connect
      const reused = await time(() => persistent.runBrowserCommand({ action: "tabs" }));
      persistent.close();
      console.log(
        `BENCH N=${N} per-call: total ${perCall.total.toFixed(1)} ms, median ${perCall.median.toFixed(2)} ms | persistent: total ${reused.total.toFixed(1)} ms, median ${reused.median.toFixed(2)} ms`,
      );
      expect(reused.total).toBeLessThan(perCall.total);
    } finally {
      stopped = true;
      await responder;
      await fake.stop();
    }
  });
});
