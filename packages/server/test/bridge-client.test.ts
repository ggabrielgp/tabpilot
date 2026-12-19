import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chmod, lstat, mkdir, readdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { MAX_BROWSER_TO_HOST_BYTES, encodeNativeMessage, type HostEntry } from "@tabpilot/shared";
import { BRIDGE_UNAVAILABLE_MESSAGE, BridgeClient, runBrowserCommand, runRecipe } from "../src/bridge-client.js";
import { startHost, type Host } from "../src/host.js";
import { echoRecipe, fakeBridgeHost, fakeExtension, hostsPath, isWindows, symlinksAvailable, tempDirs, tick, waitUntil, writeHostEntryFile, writeRecipe } from "./helpers.js";

const unavailable = { ok: false, error: { code: "bridge_unavailable", message: BRIDGE_UNAVAILABLE_MESSAGE } };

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
    expect(await runRecipe(dirs.run, "spike_echo", {})).toEqual({
      id: expect.any(String),
      ok: false,
      error: { code: "bridge_unavailable", message: BRIDGE_UNAVAILABLE_MESSAGE },
    });
  });

  it("completes a round trip through the host and the extension", async () => {
    const ext = fakeExtension();
    host = await startHost({ input: ext.input, output: ext.output, runDir: dirs.run, recipesDir: dirs.recipes, log: () => {} });
    const pending = runRecipe(dirs.run, "spike_echo", { q: "hola" });
    const run = await ext.next();
    ext.reply({ id: run.id, ok: true, result: { echoed: run.args.q } });
    expect(await pending).toMatchObject({ ok: true, result: { echoed: "hola" } });
  });

  it("times out when the extension never answers", async () => {
    const ext = fakeExtension();
    host = await startHost({ input: ext.input, output: ext.output, runDir: dirs.run, recipesDir: dirs.recipes, log: () => {} });
    const started = Date.now();
    const response = await runRecipe(dirs.run, "spike_echo", { q: "x" }, { timeoutMs: 150 });
    expect(response).toMatchObject({ ok: false, error: { code: "timeout", message: "the recipe did not finish within 150 ms" } });
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it("reports the host closing mid-run as extension_unavailable", async () => {
    const ext = fakeExtension();
    host = await startHost({ input: ext.input, output: ext.output, runDir: dirs.run, recipesDir: dirs.recipes, log: () => {} });
    const pending = runRecipe(dirs.run, "spike_echo", { q: "x" });
    await ext.next();
    ext.input.end();
    expect(await pending).toMatchObject({ ok: false, error: { code: "extension_unavailable" } });
  });

  it("reports a missing host for runBrowserCommand", async () => {
    expect(await runBrowserCommand(dirs.run, { action: "tabs" })).toEqual({
      id: expect.any(String),
      ok: false,
      error: { code: "bridge_unavailable", message: BRIDGE_UNAVAILABLE_MESSAGE },
    });
  });

  it("completes a browser command round trip through host and extension", async () => {
    const ext = fakeExtension();
    host = await startHost({ input: ext.input, output: ext.output, runDir: dirs.run, recipesDir: dirs.recipes, log: () => {} });
    const pending = runBrowserCommand(dirs.run, { action: "open", url: "https://example.com", newTab: true });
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
    host = await startHost({ input: ext.input, output: ext.output, runDir: dirs.run, recipesDir: dirs.recipes, log: () => {} });
    const started = Date.now();
    const response = await runBrowserCommand(dirs.run, { action: "tabs" }, { timeoutMs: 150 });
    expect(response).toMatchObject({ ok: false, error: { code: "timeout" } });
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it("reports the host closing mid-browser-command as extension_unavailable", async () => {
    const ext = fakeExtension();
    host = await startHost({ input: ext.input, output: ext.output, runDir: dirs.run, recipesDir: dirs.recipes, log: () => {} });
    const pending = runBrowserCommand(dirs.run, { action: "snapshot" });
    await ext.next();
    ext.input.end();
    expect(await pending).toMatchObject({ ok: false, error: { code: "extension_unavailable" } });
  });

  it("accepts a >1 MiB browser_screenshot reply end-to-end over the bridge endpoint", async () => {
    const ext = fakeExtension();
    host = await startHost({ input: ext.input, output: ext.output, runDir: dirs.run, recipesDir: dirs.recipes, log: () => {} });
    const pending = runBrowserCommand(dirs.run, { action: "screenshot" });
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

const DEAD_HOST_ID = "0123456789abcdef";
const endpointFor = (hostId: string) => (isWindows ? `\\\\.\\pipe\\tabpilot-${hostId.repeat(2)}` : path.join(dirs.run, `${hostId}.sock`));
/** An endpoint inside TabPilot's naming rules that nothing listens on (a host that crashed). */
const deadEntry = (hostId = DEAD_HOST_ID, lastActiveAt = Date.now()): HostEntry => ({
  hostId,
  endpoint: endpointFor(hostId),
  browser: { name: "edge", version: "1" },
  pid: process.pid,
  startedAt: lastActiveAt,
  lastActiveAt,
});
/** Something that is NOT a TabPilot endpoint but accepts connections: it must never be talked to. */
const foreignEndpoint = () => (isWindows ? String.raw`\\.\pipe\tabpilot-test-impostor-` + process.pid : path.join(dirs.root, "impostor.sock"));
const listenImpostor = async (name: string) => {
  let connections = 0;
  const server = net.createServer((socket) => {
    connections += 1;
    socket.on("error", () => {});
  });
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(name, resolve));
  return { connections: () => connections, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
};
const entryFiles = async () => (await readdir(hostsPath(dirs.run)).catch(() => [] as string[])).sort();

describe("host registry security (BridgeClient)", () => {
  let client: BridgeClient;
  beforeEach(() => {
    client = new BridgeClient(dirs.run);
  });
  afterEach(() => client.close());

  it("never connects to an entry naming an endpoint that is not one of ours", async () => {
    const impostor = await listenImpostor(foreignEndpoint());
    try {
      await writeHostEntryFile(dirs.run, { ...deadEntry(), endpoint: foreignEndpoint() });
      expect(await client.listBrowsers()).toEqual([]);
      expect(await client.runRecipe("spike_echo", {})).toMatchObject(unavailable);
      expect(await client.runBrowserCommand({ action: "tabs" })).toMatchObject(unavailable);
      await tick(50);
      expect(impostor.connections()).toBe(0);
    } finally {
      await impostor.close();
    }
  });

  it("refuses the old single endpoint file and a predictable pipe name", async () => {
    await mkdir(dirs.run, { recursive: true, mode: 0o700 });
    if (!isWindows) await chmod(dirs.run, 0o700);
    const predictable = isWindows ? String.raw`\\.\pipe\tabpilot-` + os.userInfo().username.toLowerCase() : path.join(dirs.run, "host.sock");
    const impostor = await listenImpostor(predictable);
    try {
      await writeHostEntryFile(dirs.run, { ...deadEntry(), endpoint: predictable });
      await writeFile(path.join(dirs.run, "endpoint"), `${predictable}\n`);
      expect(await client.runBrowserCommand({ action: "tabs" })).toMatchObject(unavailable);
      await tick(50);
      expect(impostor.connections()).toBe(0);
    } finally {
      await impostor.close();
    }
  });

  it("ignores an entry whose id does not match its file name", async () => {
    const fake = fakeBridgeHost(dirs.run);
    await fake.start();
    try {
      await rename(path.join(hostsPath(dirs.run), `${fake.hostId}.json`), path.join(hostsPath(dirs.run), `${DEAD_HOST_ID}.json`));
      expect(await client.listBrowsers()).toEqual([]);
      expect(await client.runBrowserCommand({ action: "tabs" })).toMatchObject(unavailable);
      await tick(30);
      expect(fake.connections).toHaveLength(0);
    } finally {
      await fake.stop();
    }
  });

  it.each([
    ["not JSON", () => "garbage"],
    ["an unknown key", () => JSON.stringify({ ...deadEntry(), extra: true })],
    ["a path-like host id", () => JSON.stringify({ ...deadEntry(), hostId: "../../evil" })],
    ["a larger file than any entry", () => " ".repeat(8192) + JSON.stringify(deadEntry())],
  ])("ignores an entry that is %s", async (_name, makeText) => {
    await mkdir(dirs.run, { recursive: true, mode: 0o700 });
    if (!isWindows) await chmod(dirs.run, 0o700);
    await mkdir(hostsPath(dirs.run), { recursive: true, mode: 0o700 });
    await writeFile(path.join(hostsPath(dirs.run), `${DEAD_HOST_ID}.json`), makeText());
    expect(await client.listBrowsers()).toEqual([]);
    expect(await client.runBrowserCommand({ action: "tabs" })).toMatchObject(unavailable);
  });

  it("ignores a directory named like an entry, files that are not entries, and keeps them", async () => {
    await mkdir(path.join(hostsPath(dirs.run), `${DEAD_HOST_ID}.json`), { recursive: true });
    await writeFile(path.join(hostsPath(dirs.run), "notes.txt"), "keep");
    expect(await client.listBrowsers()).toEqual([]);
    expect(await entryFiles()).toEqual([`${DEAD_HOST_ID}.json`, "notes.txt"]);
  });

  it.skipIf(!symlinksAvailable)("refuses an entry file that is a symlink, and a hosts directory that is a symlink", async () => {
    const fake = fakeBridgeHost(dirs.run);
    await fake.start();
    try {
      const file = path.join(hostsPath(dirs.run), `${fake.hostId}.json`);
      const copy = path.join(dirs.root, "copy.json");
      await rename(file, copy);
      await symlink(copy, file);
      expect(await client.listBrowsers()).toEqual([]);
      expect(await client.runBrowserCommand({ action: "tabs" })).toMatchObject(unavailable);
      await tick(30);
      expect(fake.connections).toHaveLength(0);

      await rm(file, { force: true });
      await rename(copy, file);
      expect(await client.listBrowsers()).toHaveLength(1);
      const connectionsBeforeDirSymlink = fake.connections.length;
      const moved = path.join(dirs.root, "moved-hosts");
      await rename(hostsPath(dirs.run), moved);
      await symlink(moved, hostsPath(dirs.run), "dir");
      expect(await client.listBrowsers()).toEqual([]);
      expect(await client.runBrowserCommand({ action: "tabs" })).toMatchObject(
        isWindows
          ? unavailable
          : { ok: false, error: { code: "bridge_unavailable", message: expect.stringContaining("unsafe TabPilot run directory") } },
      );
      await tick(30);
      expect(fake.connections).toHaveLength(connectionsBeforeDirSymlink);
    } finally {
      await fake.stop();
    }
  });

  it("does not prune entries it refuses to trust", async () => {
    await writeHostEntryFile(dirs.run, { ...deadEntry(), endpoint: foreignEndpoint() });
    await client.listBrowsers();
    expect(await entryFiles()).toEqual([`${DEAD_HOST_ID}.json`]);
  });
});

// POSIX-only: a Windows named pipe has no directory, owner or mode to verify.
describe.skipIf(isWindows)("bridge client refuses an unsafe run directory (POSIX)", () => {
  it("does not connect when the run directory is writable by other users", async () => {
    const fake = fakeBridgeHost(dirs.run);
    await fake.start();
    await chmod(dirs.run, 0o777);
    try {
      const response = await runRecipe(dirs.run, "spike_echo", {});
      expect(response).toMatchObject({ ok: false, error: { code: "bridge_unavailable" } });
      expect((response as { error: { message: string } }).error.message).toContain("writable by other users");
      await tick(20);
      expect(fake.connections).toHaveLength(0);
    } finally {
      await fake.stop();
    }
  });

  it("does not connect when the hosts directory is writable by other users", async () => {
    const fake = fakeBridgeHost(dirs.run);
    await fake.start();
    await chmod(hostsPath(dirs.run), 0o777);
    try {
      const response = await runBrowserCommand(dirs.run, { action: "tabs" });
      expect((response as { error: { message: string } }).error.message).toContain("writable by other users");
      expect(fake.connections).toHaveLength(0);
    } finally {
      await fake.stop();
    }
  });

  it("does not follow a symlinked run directory", async () => {
    const real = path.join(dirs.root, "real-run");
    await mkdir(real, { mode: 0o700 });
    await symlink(real, dirs.run);
    expect(await runBrowserCommand(dirs.run, { action: "tabs" })).toMatchObject({ ok: false, error: { code: "bridge_unavailable" } });
  });
});

describe("not running", () => {
  it("is browser-neutral: names the supported browsers instead of telling the user to open Firefox", async () => {
    expect(BRIDGE_UNAVAILABLE_MESSAGE).toMatch(/^TabPilot is not running/);
    for (const name of ["Firefox", "Chrome", "Edge", "Brave", "Opera", "Vivaldi", "Chromium"]) expect(BRIDGE_UNAVAILABLE_MESSAGE).toContain(name);
    expect(BRIDGE_UNAVAILABLE_MESSAGE).not.toContain("open Firefox");
    expect(await runRecipe(dirs.run, "spike_echo", {})).toEqual({ id: expect.any(String), ok: false, error: { code: "bridge_unavailable", message: BRIDGE_UNAVAILABLE_MESSAGE } });
  });

  it("lists no browsers", async () => {
    const client = new BridgeClient(dirs.run);
    expect(await client.listBrowsers()).toEqual([]);
    client.close();
  });
});

describe("several browsers at once (BridgeClient)", () => {
  const fakes: Array<ReturnType<typeof fakeBridgeHost>> = [];
  let client: BridgeClient;
  const addHost = async (browser: { name: string; version: string } | undefined, lastActiveAt = Date.now()) => {
    const fake = fakeBridgeHost(dirs.run, { ...(browser ? { browser } : {}), lastActiveAt });
    fakes.push(fake);
    await fake.start();
    return fake;
  };
  const answer = async (fake: ReturnType<typeof fakeBridgeHost>, result: unknown) => {
    await waitUntil(() => fake.connections.length >= 1 && fake.connections.some((c) => c.requests.length > 0));
    const connection = fake.connections.find((c) => c.requests.length > 0)!;
    const request = await connection.next();
    connection.reply({ id: request.id, ok: true, result });
    return request;
  };
  const touchedBy = (fake: ReturnType<typeof fakeBridgeHost>) => fake.connections.flatMap((c) => c.requests).length;

  beforeEach(() => {
    client = new BridgeClient(dirs.run);
  });
  afterEach(async () => {
    client.close();
    for (const fake of fakes.splice(0)) await fake.stop();
  });

  it("lists every connected browser, most recently active first, marking the default", async () => {
    const now = Date.now();
    const firefox = await addHost({ name: "firefox", version: "140.0" }, now - 2000);
    const edge = await addHost({ name: "edge", version: "125.0" }, now);
    const chrome = await addHost(undefined, now - 1000);
    expect(await client.listBrowsers()).toEqual([
      { id: edge.hostId, browser: { name: "edge", version: "125.0" }, pid: process.pid, startedAt: expect.any(Number), lastActiveAt: now, isDefault: true },
      { id: chrome.hostId, pid: process.pid, startedAt: expect.any(Number), lastActiveAt: now - 1000, isDefault: false },
      { id: firefox.hostId, browser: { name: "firefox", version: "140.0" }, pid: process.pid, startedAt: expect.any(Number), lastActiveAt: now - 2000, isDefault: false },
    ]);
  });

  it("routes to the most recently active browser by default", async () => {
    const now = Date.now();
    const firefox = await addHost({ name: "firefox", version: "140.0" }, now - 5000);
    const edge = await addHost({ name: "edge", version: "125.0" }, now);
    const pending = client.runBrowserCommand({ action: "tabs" });
    await answer(edge, "edge-reply");
    expect(await pending).toMatchObject({ ok: true, result: "edge-reply" });
    expect(touchedBy(firefox)).toBe(0);
  });

  it("routes by browser name (case-insensitive) or by host id, whatever is most recent", async () => {
    const now = Date.now();
    const firefox = await addHost({ name: "firefox", version: "140.0" }, now - 5000);
    const edge = await addHost({ name: "edge", version: "125.0" }, now);

    const byName = client.runBrowserCommand({ action: "tabs" }, { browser: "Firefox" });
    await answer(firefox, "ff");
    expect(await byName).toMatchObject({ ok: true, result: "ff" });

    const byId = client.runRecipe("spike_echo", {}, { browser: edge.hostId });
    await answer(edge, "by-id");
    expect(await byId).toMatchObject({ ok: true, result: "by-id" });
    expect(touchedBy(firefox)).toBe(1);
    expect(touchedBy(edge)).toBe(1);
  });

  it("among several browsers with the same name, picks the most recently active", async () => {
    const now = Date.now();
    const older = await addHost({ name: "chrome", version: "124.0" }, now - 5000);
    const newer = await addHost({ name: "chrome", version: "125.0" }, now - 1000);
    await addHost({ name: "edge", version: "125.0" }, now);
    const pending = client.runBrowserCommand({ action: "tabs" }, { browser: "chrome" });
    await answer(newer, "newer");
    expect(await pending).toMatchObject({ result: "newer" });
    expect(touchedBy(older)).toBe(0);
  });

  it("after calling a browser explicitly, that browser becomes the default", async () => {
    const now = Date.now();
    const firefox = await addHost({ name: "firefox", version: "140.0" }, now - 5000);
    await addHost({ name: "edge", version: "125.0" }, now);
    const explicit = client.runBrowserCommand({ action: "tabs" }, { browser: "firefox" });
    await answer(firefox, 1);
    await explicit;
    const implicit = client.runBrowserCommand({ action: "tabs" });
    await waitUntil(() => touchedBy(firefox) === 2);
    expect(touchedBy(firefox)).toBe(2);
    await answer(firefox, 2);
    expect(await implicit).toMatchObject({ result: 2 });
    expect((await client.listBrowsers())[0]!.id).toBe(firefox.hostId);
  });

  it("answers an unknown browser with invalid_request naming those that are connected, without calling any", async () => {
    const firefox = await addHost({ name: "firefox", version: "140.0" });
    const response = await client.runBrowserCommand({ action: "tabs" }, { browser: "safari" });
    expect(response).toMatchObject({ ok: false, error: { code: "invalid_request" } });
    const message = (response as { error: { message: string } }).error.message;
    expect(message).toContain('"safari"');
    expect(message).toContain("firefox");
    expect(message).toContain(firefox.hostId);
    await tick(30);
    expect(firefox.connections).toHaveLength(0);
  });

  it("keeps ONE multiplexed connection per browser", async () => {
    const now = Date.now();
    const firefox = await addHost({ name: "firefox", version: "140.0" }, now - 5000);
    const edge = await addHost({ name: "edge", version: "125.0" }, now);
    const calls = [
      client.runBrowserCommand({ action: "tabs" }, { browser: "firefox" }),
      client.runBrowserCommand({ action: "tabs" }, { browser: "edge" }),
      client.runBrowserCommand({ action: "snapshot" }, { browser: "firefox" }),
      client.runBrowserCommand({ action: "snapshot" }, { browser: "edge" }),
    ];
    await waitUntil(() => touchedBy(firefox) === 2 && touchedBy(edge) === 2);
    for (const fake of [firefox, edge]) {
      const connection = fake.connections[0]!;
      for (const request of connection.requests) connection.reply({ id: request.id, ok: true, result: fake.hostId });
    }
    const responses = await Promise.all(calls);
    expect(responses.map((r) => (r as { result: string }).result)).toEqual([firefox.hostId, edge.hostId, firefox.hostId, edge.hostId]);
    expect(firefox.connections).toHaveLength(1);
    expect(edge.connections).toHaveLength(1);
  });

  it("skips a stale most-recent entry, uses the live browser, and prunes the stale entry", async () => {
    const now = Date.now();
    const firefox = await addHost({ name: "firefox", version: "140.0" }, now - 5000);
    await writeHostEntryFile(dirs.run, deadEntry(DEAD_HOST_ID, now));
    const pending = client.runBrowserCommand({ action: "tabs" });
    await answer(firefox, "alive");
    expect(await pending).toMatchObject({ ok: true, result: "alive" });
    expect(await entryFiles()).toEqual([`${firefox.hostId}.json`]);
  });

  it("prunes stale entries when listing, but keeps live ones", async () => {
    const firefox = await addHost({ name: "firefox", version: "140.0" });
    await writeHostEntryFile(dirs.run, deadEntry("fedcba9876543210"));
    await writeHostEntryFile(dirs.run, deadEntry(DEAD_HOST_ID));
    expect((await client.listBrowsers()).map((b) => b.id)).toEqual([firefox.hostId]);
    expect(await entryFiles()).toEqual([`${firefox.hostId}.json`]);
  });

  it.skipIf(isWindows)("also removes the leftover socket file of a pruned host (POSIX)", async () => {
    await mkdir(dirs.run, { recursive: true, mode: 0o700 });
    const socket = endpointFor(DEAD_HOST_ID);
    const child = spawn(process.execPath, ["-e", `require("net").createServer().listen(${JSON.stringify(socket)}, () => console.log("up"))`]);
    await new Promise((r) => child.stdout.once("data", r));
    child.kill("SIGKILL");
    await new Promise((r) => child.once("exit", r));
    expect((await lstat(socket)).isSocket()).toBe(true);
    await writeHostEntryFile(dirs.run, deadEntry(DEAD_HOST_ID));
    expect(await client.listBrowsers()).toEqual([]);
    await expect(lstat(socket)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await entryFiles()).toEqual([]);
  });

  it("never falls back to another browser when the one asked for is gone", async () => {
    const firefox = await addHost({ name: "firefox", version: "140.0" });
    await writeHostEntryFile(dirs.run, deadEntry());
    const response = await client.runBrowserCommand({ action: "tabs" }, { browser: "edge" });
    expect(response).toMatchObject({ ok: false, error: { code: "invalid_request" } });
    expect(touchedBy(firefox)).toBe(0);
    expect(await entryFiles()).toEqual([`${firefox.hostId}.json`]);
  });

  it("works end to end with two real hosts, identified by what their extensions report", async () => {
    const extA = fakeExtension();
    const extB = fakeExtension();
    const hostA = await startHost({ input: extA.input, output: extA.output, runDir: dirs.run, recipesDir: dirs.recipes, log: () => {} });
    const hostB = await startHost({ input: extB.input, output: extB.output, runDir: dirs.run, recipesDir: dirs.recipes, log: () => {} });
    try {
      extA.reply({ id: "i", type: "identify", browser: { name: "firefox", version: "140.0" } });
      extB.reply({ id: "i", type: "identify", browser: { name: "chrome", version: "125.0" } });
      await extA.next();
      await extB.next();
      expect(new Set((await client.listBrowsers()).map((b) => b.browser?.name))).toEqual(new Set(["firefox", "chrome"]));

      const toChrome = client.runBrowserCommand({ action: "tabs" }, { browser: "chrome" });
      const forB = await extB.next();
      extB.reply({ id: forB.id, ok: true, result: "chrome-tabs" });
      expect(await toChrome).toMatchObject({ ok: true, result: "chrome-tabs" });

      const toFirefox = client.runRecipe("spike_echo", { q: "x" }, { browser: "firefox" });
      const forA = await extA.next();
      extA.reply({ id: forA.id, ok: true, result: "ff-run" });
      expect(await toFirefox).toMatchObject({ ok: true, result: "ff-run" });

      // The host that was last used is the default now.
      const listed = await client.listBrowsers();
      expect(listed[0]).toMatchObject({ id: hostA.hostId, isDefault: true });
    } finally {
      await hostA.close();
      await hostB.close();
    }
  });
});

/** Reply lines for several messages in one string, so they are written in a single chunk. */
function lines(...messages: unknown[]): string {
  return messages.map((m) => JSON.stringify(m) + "\n").join("");
}

describe("persistent connection (BridgeClient)", () => {
  let fake: ReturnType<typeof fakeBridgeHost>;
  let client: BridgeClient;

  beforeEach(() => {
    fake = fakeBridgeHost(dirs.run);
    client = new BridgeClient(dirs.run);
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

  // Entry validation and the directory checks run on EVERY connect, reconnects included.
  it("refuses a replaced entry naming a foreign endpoint, and never connects to it", async () => {
    await fake.start();
    await warmUp();
    await fake.stop();
    await fake.unregister();
    const impostor = await listenImpostor(foreignEndpoint());
    try {
      await writeHostEntryFile(dirs.run, { ...deadEntry(), endpoint: foreignEndpoint() });
      expect(await client.runBrowserCommand({ action: "tabs" })).toMatchObject(unavailable);
      await tick(50);
      expect(impostor.connections()).toBe(0);
    } finally {
      await impostor.close();
    }
  });

  it("treats a stale entry left behind by a dead host as not running", async () => {
    await fake.start();
    await warmUp();
    await fake.stop();
    expect(await client.runBrowserCommand({ action: "tabs" })).toMatchObject(unavailable);
    expect(await entryFiles()).toEqual([]);
  });

  describe.skipIf(isWindows)("reconnect re-checks the run directory (POSIX)", () => {
    it("refuses to reconnect once the run directory became writable by others", async () => {
      await fake.start();
      await warmUp();
      await fake.stop();
      await fake.start();
      await chmod(dirs.run, 0o777);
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
    const fake = fakeBridgeHost(dirs.run);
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
      await runBrowserCommand(dirs.run, { action: "tabs" }); // warm up
      const perCall = await time(() => runBrowserCommand(dirs.run, { action: "tabs" }));
      const persistent = new BridgeClient(dirs.run);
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

describe("live state & reactive subscriptions (BridgeClient)", () => {
  it("queries cached live state via getLiveState without contacting the extension", async () => {
    const ext = fakeExtension();
    host = await startHost({ input: ext.input, output: ext.output, runDir: dirs.run, recipesDir: dirs.recipes, log: () => {} });
    const client = new BridgeClient(dirs.run);
    try {
      expect(await client.getLiveState()).toEqual({ entry: null, tabs: [] });

      ext.reply({
        type: "page_state",
        tabId: 12,
        seq: 1,
        timestamp: 5_000,
        snapshot: { url: "https://example.com/live", elements: [] },
      });
      await tick(30);

      const res = await client.getLiveState(12);
      expect(res.entry).toMatchObject({
        tabId: 12,
        seq: 1,
        timestamp: 5_000,
        snapshot: { url: "https://example.com/live", elements: [] },
      });
      expect(res.tabs).toHaveLength(1);
      expect(ext.received).toEqual([]);
    } finally {
      client.close();
    }
  });

  it("subscribes to live state events and resolves waitForNext reactively without polling", async () => {
    const ext = fakeExtension();
    host = await startHost({ input: ext.input, output: ext.output, runDir: dirs.run, recipesDir: dirs.recipes, log: () => {} });
    const client = new BridgeClient(dirs.run);
    try {
      ext.reply({
        type: "page_state",
        tabId: 5,
        seq: 1,
        timestamp: 1_000,
        snapshot: { url: "https://step1.test" },
      });
      await tick(30);

      const seen: Array<{ event: string; tabId: number }> = [];
      const sub = await client.subscribeState({
        tabId: 5,
        onEvent: (event) => seen.push({ event: event.event, tabId: event.tabId }),
      });
      expect(sub.current).toMatchObject({ tabId: 5, seq: 1, snapshot: { url: "https://step1.test" } });

      // Start waiting reactively before the push arrives
      const nextPromise = sub.waitForNext({ tabId: 5, afterSeq: 1, timeoutMs: 2_000 });
      setTimeout(() => {
        ext.reply({
          type: "page_state",
          tabId: 5,
          seq: 2,
          timestamp: 2_000,
          snapshot: { url: "https://step2.test" },
        });
      }, 25);

      const nextEvent = await nextPromise;
      expect(nextEvent).toEqual({
        type: "state_event",
        event: "page_state",
        tabId: 5,
        seq: 2,
        timestamp: 2_000,
        snapshot: { url: "https://step2.test" },
      });
      expect(seen).toEqual([{ event: "page_state", tabId: 5 }]);

      // Timeout returns null when no newer event arrives
      expect(await sub.waitForNext({ tabId: 5, afterSeq: 2, timeoutMs: 60 })).toBeNull();

      sub.close();
    } finally {
      client.close();
    }
  });
});
