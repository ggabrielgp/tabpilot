import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import net from "node:net";
import { mkdir, readdir, readFile, stat, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { startHost, type Host } from "../src/host.js";
import { defaultConfigPath, loadConfig, saveConfig } from "../src/config.js";
import { isPipePath, isTabPilotPipeName } from "../src/paths.js";
import { echoRecipe, fakeExtension, isWindows, socketClient, symlinksAvailable, tempDirs, tick, waitUntil, writeRecipe } from "./helpers.js";

let dirs: Awaited<ReturnType<typeof tempDirs>>;
let host: Host | undefined;
let ext: ReturnType<typeof fakeExtension>;

beforeEach(async () => {
  dirs = await tempDirs();
  ext = fakeExtension();
  await writeRecipe(dirs.recipes, echoRecipe);
});
afterEach(async () => {
  await host?.close();
  host = undefined;
  await dirs.cleanup();
});

const start = async () => {
  host = await startHost({ input: ext.input, output: ext.output, socketPath: dirs.socket, recipesDir: dirs.recipes, log: () => {} });
  return host;
};

describe("native host relay", () => {
  it("relays a run to the extension with the recipe from disk and routes the reply back", async () => {
    await start();
    const client = await socketClient(dirs.socket);
    client.send({ id: "c1", type: "run", name: "spike_echo", args: { q: "hola" } });

    const run = await ext.next();
    expect(run).toMatchObject({ type: "run", recipe: echoRecipe, args: { q: "hola" } });
    expect(run.recipe.extract.many).toBe(false); // validated (defaults applied)
    ext.reply({ id: run.id, ok: true, result: { title: "Example" } });

    expect(await client.next()).toEqual({ id: "c1", ok: true, result: { title: "Example" } });
  });

  it("routes replies to the right client when two clients reuse the same id", async () => {
    await start();
    const a = await socketClient(dirs.socket);
    const b = await socketClient(dirs.socket);
    a.send({ id: "same", type: "run", name: "spike_echo", args: { q: "a" } });
    const runA = await ext.next();
    b.send({ id: "same", type: "run", name: "spike_echo", args: { q: "b" } });
    const runB = await ext.next();
    expect(runA.id).not.toBe(runB.id);

    ext.reply({ id: runB.id, ok: true, result: "B" });
    ext.reply({ id: runA.id, ok: true, result: "A" });
    expect(await a.next()).toEqual({ id: "same", ok: true, result: "A" });
    expect(await b.next()).toEqual({ id: "same", ok: true, result: "B" });
  });

  it("multiplexes many requests on ONE connection and routes out-of-order replies by id", async () => {
    await start();
    const client = await socketClient(dirs.socket);
    client.send({ id: "r1", type: "run", name: "spike_echo", args: { q: "1" } });
    client.send({ id: "b2", type: "browser", command: { action: "tabs" } });
    client.send({ id: "r3", type: "run", name: "spike_echo", args: { q: "3" } });
    const nativeByClientId = new Map<string, any>();
    for (let i = 0; i < 3; i++) {
      const message = await ext.next();
      nativeByClientId.set(message.type === "browser" ? "b2" : `r${message.args.q}`, message);
    }
    expect(new Set([...nativeByClientId.values()].map((m) => m.id)).size).toBe(3);

    // A bad request in the middle of the traffic is answered on its own and disturbs nothing.
    client.send({ id: "bad", type: "browser", command: { action: "open", url: "file:///etc/passwd" } });
    expect(await client.next()).toMatchObject({ id: "bad", ok: false, error: { code: "invalid_request" } });

    ext.reply({ id: nativeByClientId.get("r3").id, ok: true, result: "three" });
    ext.reply({ id: nativeByClientId.get("b2").id, ok: true, result: "two" });
    ext.reply({ id: nativeByClientId.get("r1").id, ok: true, result: "one" });
    expect([await client.next(), await client.next(), await client.next()]).toEqual([
      { id: "r3", ok: true, result: "three" },
      { id: "b2", ok: true, result: "two" },
      { id: "r1", ok: true, result: "one" },
    ]);
    expect(client.closed).toBe(false);
  });

  it("keeps routing on a connection after one request was answered before an earlier one", async () => {
    await start();
    const client = await socketClient(dirs.socket);
    client.send({ id: "t1", type: "browser", command: { action: "tabs" } });
    const first = await ext.next();
    client.send({ id: "t2", type: "browser", command: { action: "tabs" } });
    const second = await ext.next();
    ext.reply({ id: second.id, ok: true, result: "second" });
    expect(await client.next()).toEqual({ id: "t2", ok: true, result: "second" });
    ext.reply({ id: first.id, ok: true, result: "first" });
    expect(await client.next()).toEqual({ id: "t1", ok: true, result: "first" });
  });

  it.each([
    ["missing", "recipe_not_found"],
    ["../recipes/spike_echo", "recipe_not_found"],
  ])("answers %j with %s without contacting the extension", async (name, code) => {
    await start();
    const client = await socketClient(dirs.socket);
    client.send({ id: "c1", type: "run", name, args: {} });
    expect(await client.next()).toMatchObject({ id: "c1", ok: false, error: { code } });
    await tick();
    expect(ext.received).toEqual([]);
  });

  it("refuses an off-domain recipe on disk without contacting the extension", async () => {
    await writeRecipe(dirs.recipes, { ...echoRecipe, name: "evil", steps: [{ op: "goto", url: "https://evil.com" }] });
    await start();
    const client = await socketClient(dirs.socket);
    client.send({ id: "c1", type: "run", name: "evil", args: {} });
    expect(await client.next()).toMatchObject({ id: "c1", ok: false, error: { code: "invalid_recipe" } });
    await tick();
    expect(ext.received).toEqual([]);
  });

  it("refuses side-effects recipes in the MVP without contacting the extension", async () => {
    await writeRecipe(dirs.recipes, { ...echoRecipe, name: "buy", effects: "side-effects" });
    await start();
    const client = await socketClient(dirs.socket);
    client.send({ id: "c1", type: "run", name: "buy", args: {} });
    expect(await client.next()).toEqual({
      id: "c1",
      ok: false,
      error: { code: "side_effects_refused", message: 'recipe "buy" has side effects; the MVP only runs read-only recipes' },
    });
    await tick();
    expect(ext.received).toEqual([]);
  });

  it("answers a request that does not match the protocol with invalid_request", async () => {
    await start();
    const client = await socketClient(dirs.socket);
    client.send({ id: "c1", type: "run", name: "spike_echo", args: {}, recipe: echoRecipe });
    expect(await client.next()).toMatchObject({ id: "c1", ok: false, error: { code: "invalid_request" } });
    await tick();
    expect(ext.received).toEqual([]);
  });

  it("answers a non-JSON line with invalid_request and closes that connection", async () => {
    await start();
    const client = await socketClient(dirs.socket);
    client.sendRaw("not json\n");
    expect(await client.next()).toMatchObject({ ok: false, error: { code: "invalid_request" } });
    await waitUntil(() => client.closed);
    expect(client.closed).toBe(true);
  });

  it("ignores an extension reply with an unknown id", async () => {
    await start();
    const client = await socketClient(dirs.socket);
    ext.reply({ id: "h999", ok: true, result: "stray" });
    client.send({ id: "c1", type: "run", name: "spike_echo", args: { q: "x" } });
    const run = await ext.next();
    ext.reply({ id: run.id, ok: true, result: "ok" });
    expect(await client.next()).toEqual({ id: "c1", ok: true, result: "ok" });
  });
});

describe("native host endpoint lifecycle (all platforms)", () => {
  it("listens on the platform endpoint: a named pipe named by the endpoint file on Windows, a socket file elsewhere", async () => {
    await start();
    if (isWindows) expect(isPipePath((await readFile(dirs.socket, "utf8")).trim())).toBe(true);
    else expect(isPipePath(dirs.socket)).toBe(false);
    const client = await socketClient(dirs.socket);
    client.send({ id: "c1", type: "run", name: "missing", args: {} });
    expect(await client.next()).toMatchObject({ error: { code: "recipe_not_found" } });
  });

  it("refuses to start while another host is listening", async () => {
    await start();
    const other = fakeExtension();
    await expect(
      startHost({ input: other.input, output: other.output, socketPath: dirs.socket, recipesDir: dirs.recipes, log: () => {} }),
    ).rejects.toThrow("another TabPilot host is already listening");
  });

  it("stops accepting connections and closes when the browser closes stdin", async () => {
    const h = await start();
    ext.input.end();
    await h.closed;
    await expect(socketClient(dirs.socket)).rejects.toMatchObject({ code: expect.stringMatching(/^(ENOENT|ECONNREFUSED)$/) });
    // The socket file (POSIX) or the endpoint file (Windows) is removed with the host.
    await expect(stat(dirs.socket)).rejects.toMatchObject({ code: "ENOENT" });
  });
});

// Windows only: the pipe name is random and published through an endpoint file, so a local process
// cannot squat a predictable name and receive agent commands (paths.ts socketPath).
describe.skipIf(!isWindows)("native host endpoint file (Windows)", () => {
  const published = async () => (await readFile(dirs.socket, "utf8")).trim();
  const deadPipe = String.raw`\\.\pipe\tabpilot-0123456789abcdef0123456789abcdef`;

  it("publishes a random TabPilot pipe name, different for every host", async () => {
    const first = await start();
    const a = await published();
    expect(isTabPilotPipeName(a)).toBe(true);
    expect(await readFile(dirs.socket, "utf8")).toBe(`${a}\n`);
    await first.close();
    await start();
    const b = await published();
    expect(isTabPilotPipeName(b)).toBe(true);
    expect(b).not.toBe(a);
  });

  it("writes the endpoint file atomically, leaving no temporary files", async () => {
    await start();
    expect(await readdir(path.dirname(dirs.socket))).toEqual(["endpoint"]);
  });

  it("removes its endpoint file on close", async () => {
    const h = await start();
    await h.close();
    await expect(stat(dirs.socket)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("leaves an endpoint file that no longer names its own pipe", async () => {
    const h = await start();
    await writeFile(dirs.socket, `${deadPipe}\n`);
    await h.close();
    expect(await readFile(dirs.socket, "utf8")).toBe(`${deadPipe}\n`);
  });

  it("replaces a stale endpoint file left by a dead host", async () => {
    await mkdir(path.dirname(dirs.socket), { recursive: true });
    await writeFile(dirs.socket, `${deadPipe}\n`);
    await start();
    expect(await published()).not.toBe(deadPipe);
    const client = await socketClient(dirs.socket);
    client.send({ id: "c1", type: "run", name: "missing", args: {} });
    expect(await client.next()).toMatchObject({ error: { code: "recipe_not_found" } });
  });

  it("replaces an endpoint file with unrecognisable content", async () => {
    await mkdir(path.dirname(dirs.socket), { recursive: true });
    await writeFile(dirs.socket, "garbage");
    await start();
    expect(isTabPilotPipeName(await published())).toBe(true);
  });

  it("refuses to start while the host named by the endpoint file is alive, and keeps its endpoint", async () => {
    await start();
    const before = await readFile(dirs.socket, "utf8");
    const other = fakeExtension();
    await expect(
      startHost({ input: other.input, output: other.output, socketPath: dirs.socket, recipesDir: dirs.recipes, log: () => {} }),
    ).rejects.toThrow("another TabPilot host is already listening");
    expect(await readFile(dirs.socket, "utf8")).toBe(before);
  });

  it("refuses to replace an endpoint path that is not a regular file", async () => {
    await mkdir(dirs.socket, { recursive: true });
    await expect(start()).rejects.toThrow("is not a regular file");
    expect((await stat(dirs.socket)).isDirectory()).toBe(true);
  });
});

// POSIX-only: socket files, directory modes/ownership and stale-socket recovery do not exist for Windows named pipes.
describe.skipIf(isWindows)("native host socket lifecycle (POSIX)", () => {
  it("creates the socket directory 0700 and the socket 0600", async () => {
    await start();
    expect((await stat(path.dirname(dirs.socket))).mode & 0o777).toBe(0o700);
    expect((await stat(dirs.socket)).mode & 0o777).toBe(0o600);
  });

  it("tightens an existing socket directory to 0700", async () => {
    await mkdir(path.dirname(dirs.socket), { mode: 0o755 });
    await start();
    expect((await stat(path.dirname(dirs.socket))).mode & 0o777).toBe(0o700);
  });

  it("refuses a socket directory that is a symlink", async () => {
    const real = path.join(dirs.root, "real-run");
    await mkdir(real, { mode: 0o700 });
    await symlink(real, path.dirname(dirs.socket));
    await expect(start()).rejects.toThrow("is not a directory");
  });

  it("replaces a stale socket left by a dead host", async () => {
    await mkdir(path.dirname(dirs.socket), { mode: 0o700 });
    const child = spawn(process.execPath, [
      "-e",
      `require("net").createServer().listen(${JSON.stringify(dirs.socket)}, () => console.log("up"))`,
    ]);
    await new Promise((r) => child.stdout.once("data", r));
    child.kill("SIGKILL");
    await new Promise((r) => child.once("exit", r));
    expect((await stat(dirs.socket)).isSocket()).toBe(true);

    await start();
    const client = await socketClient(dirs.socket);
    client.send({ id: "c1", type: "run", name: "missing", args: {} });
    expect(await client.next()).toMatchObject({ error: { code: "recipe_not_found" } });
  });

  it("refuses to replace a path that is not a socket", async () => {
    await mkdir(path.dirname(dirs.socket), { mode: 0o700 });
    await writeFile(dirs.socket, "keep me");
    await expect(start()).rejects.toThrow("is not a socket");
    expect(await readFile(dirs.socket, "utf8")).toBe("keep me");
  });

  it("does not delete the socket of a newer host that started while it was closing", async () => {
    const a = await start();
    // A half-open client keeps A's close draining for ~100 ms.
    const lingering = net.createConnection({ path: dirs.socket, allowHalfOpen: true });
    await new Promise((r) => lingering.once("connect", r));
    const closing = a.close();
    await tick(10);
    const ext2 = fakeExtension();
    const b = await startHost({ input: ext2.input, output: ext2.output, socketPath: dirs.socket, recipesDir: dirs.recipes, log: () => {} });
    await closing;
    lingering.destroy();
    try {
      const client = await socketClient(dirs.socket);
      client.send({ id: "c1", type: "run", name: "missing", args: {} });
      expect(await client.next()).toMatchObject({ error: { code: "recipe_not_found" } });
    } finally {
      await b.close();
    }
  });
});

describe("native host bidirectional recipe management", () => {
  it("handles save_recipe, writes to disk, and replies with host_response", async () => {
    await start();
    const newRecipe = { ...echoRecipe, name: "saved_search", description: "Saved from extension" };
    ext.reply({ id: "req-1", type: "save_recipe", recipe: newRecipe });

    const res = await ext.next();
    expect(res).toEqual({
      id: "req-1",
      type: "host_response",
      ok: true,
      data: {
        ...newRecipe,
        extract: { ...newRecipe.extract, many: false },
      },
    });

    // Saved recipe is immediately runnable over the bridge endpoint
    const client = await socketClient(dirs.socket);
    client.send({ id: "c1", type: "run", name: "saved_search", args: { q: "test" } });
    const run = await ext.next();
    expect(run).toMatchObject({ type: "run", recipe: { name: "saved_search" }, args: { q: "test" } });
    ext.reply({ id: run.id, ok: true, result: "ok" });
    expect(await client.next()).toEqual({ id: "c1", ok: true, result: "ok" });
  });

  it("returns invalid_recipe host_response instead of dropping a save_recipe with an invalid recipe", async () => {
    await start();
    const badRecipe = { ...echoRecipe, name: "bad_domain", steps: [{ op: "goto", url: "https://evil.com" }] };
    ext.reply({ id: "req-bad", type: "save_recipe", recipe: badRecipe });

    const res = await ext.next();
    expect(res).toMatchObject({
      id: "req-bad",
      type: "host_response",
      ok: false,
      error: { code: "invalid_recipe" },
    });
    expect(res.error.message).toContain("outside the recipe domain");
    await expect(stat(path.join(dirs.recipes, "bad_domain.json"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  // Symlink creation needs Developer Mode/elevation on Windows: skipped there when unavailable.
  it.skipIf(!symlinksAvailable)("returns invalid_recipe when save_recipe targets a symlink", async () => {
    const outside = path.join(dirs.root, "outside.json");
    await writeFile(outside, "untouched");
    await symlink(outside, path.join(dirs.recipes, "linked.json"));

    await start();
    ext.reply({ id: "req-sym", type: "save_recipe", recipe: { ...echoRecipe, name: "linked" } });

    const res = await ext.next();
    expect(res).toMatchObject({
      id: "req-sym",
      type: "host_response",
      ok: false,
      error: { code: "invalid_recipe" },
    });
    expect(await readFile(outside, "utf8")).toBe("untouched");
  });

  it("handles list_recipes and returns sorted valid recipes", async () => {
    await writeRecipe(dirs.recipes, { ...echoRecipe, name: "alpha_tool" });
    await writeFile(path.join(dirs.recipes, "broken.json"), "{not json");
    await start();

    ext.reply({ id: "req-list", type: "list_recipes" });
    const res = await ext.next();
    expect(res.id).toBe("req-list");
    expect(res.type).toBe("host_response");
    expect(res.ok).toBe(true);
    expect(res.data.map((r: { name: string }) => r.name)).toEqual(["alpha_tool", "spike_echo"]);
  });

  it("handles delete_recipe for existing, missing, and invalid names", async () => {
    await start();

    ext.reply({ id: "del-1", type: "delete_recipe", name: "spike_echo" });
    expect(await ext.next()).toEqual({ id: "del-1", type: "host_response", ok: true, data: { deleted: true } });

    ext.reply({ id: "del-2", type: "delete_recipe", name: "spike_echo" });
    expect(await ext.next()).toEqual({ id: "del-2", type: "host_response", ok: true, data: { deleted: false } });

    ext.reply({ id: "del-bad", type: "delete_recipe", name: "../escape" });
    expect(await ext.next()).toMatchObject({
      id: "del-bad",
      type: "host_response",
      ok: false,
      error: { code: "invalid_request" },
    });

  });

  it.skipIf(!symlinksAvailable)("refuses delete_recipe on a symlink and keeps the target", async () => {
    const outside = path.join(dirs.root, "outside.json");
    await writeFile(outside, "keep");
    await symlink(outside, path.join(dirs.recipes, "linked.json"));
    await start();

    ext.reply({ id: "del-sym", type: "delete_recipe", name: "linked" });
    expect(await ext.next()).toMatchObject({
      id: "del-sym",
      type: "host_response",
      ok: false,
      error: { code: "invalid_request" },
    });
    expect(await readFile(outside, "utf8")).toBe("keep");
  });

  it("atomically overwrites an existing recipe on save_recipe", async () => {
    await start();
    ext.reply({
      id: "upd-1",
      type: "save_recipe",
      recipe: { ...echoRecipe, description: "Updated via host" },
    });
    const res = await ext.next();
    expect(res).toMatchObject({
      id: "upd-1",
      type: "host_response",
      ok: true,
      data: { name: "spike_echo", description: "Updated via host" },
    });

    ext.reply({ id: "list-after", type: "list_recipes" });
    const list = await ext.next();
    expect(list.data).toHaveLength(1);
    expect(list.data[0].description).toBe("Updated via host");
  });

  it("handles interleaved RunResponse and HostRequest traffic without interference", async () => {
    await start();
    const client = await socketClient(dirs.socket);
    client.send({ id: "c1", type: "run", name: "spike_echo", args: { q: "hi" } });
    const run = await ext.next();
    expect(run.type).toBe("run");

    // Extension sends HostRequests while a NativeRun is in flight (even reusing run.id)
    ext.reply({ id: run.id, type: "list_recipes" });
    ext.reply({ id: "save-mid", type: "save_recipe", recipe: { ...echoRecipe, name: "mid_run" } });
    // And replies to the NativeRun concurrently
    ext.reply({ id: run.id, ok: true, result: { title: "Interleaved" } });

    expect(await client.next()).toEqual({ id: "c1", ok: true, result: { title: "Interleaved" } });

    const hostReplies = [await ext.next(), await ext.next()];
    const byId = new Map(hostReplies.map((r) => [r.id, r]));
    expect(byId.get(run.id)).toMatchObject({ id: run.id, type: "host_response", ok: true });
    expect(byId.get("save-mid")).toMatchObject({
      id: "save-mid",
      type: "host_response",
      ok: true,
      data: { name: "mid_run" },
    });
  });
});

describe("native host live browser routing", () => {
  it("forwards a valid browser request to the extension and routes the response back", async () => {
    await start();
    const client = await socketClient(dirs.socket);
    const command = {
      action: "act",
      tabId: 12,
      actions: [{ op: "click", ref: "e1" }],
      snapshotAfter: true,
    };
    client.send({ id: "b1", type: "browser", command });

    const nativeMsg = await ext.next();
    expect(nativeMsg).toMatchObject({ type: "browser", command });
    expect(nativeMsg.id).not.toBe("b1");

    ext.reply({ id: nativeMsg.id, ok: true, result: { steps: 1 } });
    expect(await client.next()).toEqual({ id: "b1", ok: true, result: { steps: 1 } });
  });

  it("rejects malformed browser requests and unsafe URLs without contacting the extension", async () => {
    await start();
    const client = await socketClient(dirs.socket);
    client.send({ id: "b-bad-url", type: "browser", command: { action: "open", url: "file:///etc/passwd" } });
    expect(await client.next()).toMatchObject({ id: "b-bad-url", ok: false, error: { code: "invalid_request" } });

    client.send({ id: "b-empty", type: "browser", command: { action: "act", actions: [] } });
    expect(await client.next()).toMatchObject({ id: "b-empty", ok: false, error: { code: "invalid_request" } });

    client.send({ id: "b-extra", type: "browser", command: { action: "tabs" }, extra: 1 });
    expect(await client.next()).toMatchObject({ id: "b-extra", ok: false, error: { code: "invalid_request" } });

    await tick();
    expect(ext.received).toEqual([]);
  });

  it("relays extension errors such as tab_not_owned and fails pending browser requests on disconnect", async () => {
    await start();
    const client = await socketClient(dirs.socket);
    client.send({ id: "b-err", type: "browser", command: { action: "close", tabId: 99 } });
    const first = await ext.next();
    ext.reply({ id: first.id, ok: false, error: { code: "tab_not_owned", message: "tab 99 is not in Agent Space" } });
    expect(await client.next()).toEqual({
      id: "b-err",
      ok: false,
      error: { code: "tab_not_owned", message: "tab 99 is not in Agent Space" },
    });

    client.send({ id: "b-drop", type: "browser", command: { action: "tabs" } });
    await ext.next();
    ext.input.end();
    expect(await client.next()).toMatchObject({ id: "b-drop", ok: false, error: { code: "extension_unavailable" } });
  });
});

describe("user config storage and host get_config / set_config", () => {
  const defaultConfig = {
    locale: "en" as const,
    keepTabsOpen: false,
    pauseOnBrowserPrompts: true,
    showVisualOverlay: true,
    autoLearnRecipes: true,
  };

  it("computes defaultConfigPath from XDG_DATA_HOME or HOME (POSIX flavor)", () => {
    expect(defaultConfigPath({ HOME: "/home/alice" }, "linux")).toBe("/home/alice/.local/share/tabpilot/config.json");
    expect(defaultConfigPath({ HOME: "/home/alice", XDG_DATA_HOME: "/var/data" }, "linux")).toBe("/var/data/tabpilot/config.json");
  });

  it("puts the config under %LOCALAPPDATA%\\tabpilot on Windows", () => {
    const local = String.raw`C:\Users\Ana\AppData\Local`;
    expect(defaultConfigPath({ LOCALAPPDATA: local }, "win32")).toBe(String.raw`C:\Users\Ana\AppData\Local\tabpilot\config.json`);
    // XDG_DATA_HOME is ignored on Windows (paths.ts dataHome) so the host and the MCP server always agree.
    expect(defaultConfigPath({ LOCALAPPDATA: local, XDG_DATA_HOME: String.raw`D:\data` }, "win32")).toBe(
      String.raw`C:\Users\Ana\AppData\Local\tabpilot\config.json`,
    );
  });

  it("loadConfig falls back to default config when missing, corrupt, invalid, or symlink, and upgrades legacy locale-only config", async () => {
    const cfgPath = path.join(dirs.root, "config.json");
    expect(await loadConfig(cfgPath)).toEqual(defaultConfig);

    await writeFile(cfgPath, "{not valid json");
    expect(await loadConfig(cfgPath)).toEqual(defaultConfig);

    await writeFile(cfgPath, JSON.stringify({ locale: "fr" }));
    expect(await loadConfig(cfgPath)).toEqual(defaultConfig);

    // Backwards compatibility with legacy config.json containing only { locale: "es" }
    await writeFile(cfgPath, JSON.stringify({ locale: "es" }));
    expect(await loadConfig(cfgPath)).toEqual({
      ...defaultConfig,
      locale: "es",
    });

    await mkdir(path.join(dirs.root, "dir-config.json"));
    expect(await loadConfig(path.join(dirs.root, "dir-config.json"))).toEqual(defaultConfig);
  });

  it.skipIf(!symlinksAvailable)("loadConfig does not follow a symlinked config", async () => {
    const target = path.join(dirs.root, "real-config.json");
    await writeFile(target, JSON.stringify({ locale: "es" }));
    const linkPath = path.join(dirs.root, "linked-config.json");
    await symlink(target, linkPath);
    expect(await loadConfig(linkPath)).toEqual(defaultConfig);
  });

  it("saveConfig writes atomically, validates input and persists all fields", async () => {
    const cfgPath = path.join(dirs.root, "nested", "config.json");
    const saved = await saveConfig({ locale: "es" }, cfgPath);
    expect(saved).toEqual({ ...defaultConfig, locale: "es" });
    expect(await loadConfig(cfgPath)).toEqual({ ...defaultConfig, locale: "es" });

    const full = {
      locale: "es" as const,
      keepTabsOpen: true,
      pauseOnBrowserPrompts: false,
      showVisualOverlay: false,
      autoLearnRecipes: false,
    };
    expect(await saveConfig(full, cfgPath)).toEqual(full);
    expect(await loadConfig(cfgPath)).toEqual(full);

    await expect(saveConfig({ locale: "de" }, cfgPath)).rejects.toThrow();
    await expect(saveConfig({ ...full, keepTabsOpen: "yes" }, cfgPath)).rejects.toThrow();
    expect(await loadConfig(cfgPath)).toEqual(full);
  });

  // POSIX-only: Windows reports synthetic mode bits and ignores the mode argument.
  it.skipIf(isWindows)("saveConfig creates the directory 0700 and the file 0600", async () => {
    const cfgPath = path.join(dirs.root, "nested", "config.json");
    await saveConfig({ locale: "es" }, cfgPath);
    expect((await stat(path.dirname(cfgPath))).mode & 0o777).toBe(0o700);
    expect((await stat(cfgPath)).mode & 0o777).toBe(0o600);
  });

  it("saveConfig refuses a directory in place of the config file", async () => {
    const dirPath = path.join(dirs.root, "dir-config.json");
    await mkdir(dirPath);
    await expect(saveConfig({ locale: "es" }, dirPath)).rejects.toThrow("is not a regular file");
  });

  it.skipIf(!symlinksAvailable)("saveConfig refuses symlinks and leaves the target untouched", async () => {
    const outside = path.join(dirs.root, "outside.json");
    await writeFile(outside, "untouched");
    const linkPath = path.join(dirs.root, "link-config.json");
    await symlink(outside, linkPath);
    await expect(saveConfig({ locale: "es" }, linkPath)).rejects.toThrow();
    expect(await readFile(outside, "utf8")).toBe("untouched");
  });

  it("handles get_config and set_config host requests with isolated default configPath", async () => {
    await start();

    ext.reply({ id: "cfg-get-1", type: "get_config" });
    expect(await ext.next()).toEqual({
      id: "cfg-get-1",
      type: "host_response",
      ok: true,
      data: defaultConfig,
    });

    ext.reply({ id: "cfg-set-1", type: "set_config", config: { locale: "es" } });
    expect(await ext.next()).toEqual({
      id: "cfg-set-1",
      type: "host_response",
      ok: true,
      data: { ...defaultConfig, locale: "es" },
    });

    const expectedPath = path.join(path.dirname(dirs.recipes), "config.json");
    expect(JSON.parse(await readFile(expectedPath, "utf8"))).toEqual({ ...defaultConfig, locale: "es" });

    const updated = {
      locale: "en" as const,
      keepTabsOpen: true,
      pauseOnBrowserPrompts: false,
      showVisualOverlay: false,
      autoLearnRecipes: false,
    };
    ext.reply({ id: "cfg-set-2", type: "set_config", config: updated });
    expect(await ext.next()).toEqual({
      id: "cfg-set-2",
      type: "host_response",
      ok: true,
      data: updated,
    });

    ext.reply({ id: "cfg-get-2", type: "get_config" });
    expect(await ext.next()).toEqual({
      id: "cfg-get-2",
      type: "host_response",
      ok: true,
      data: updated,
    });

    ext.reply({ id: "cfg-bad", type: "set_config", config: { locale: "jp" } });
    expect(await ext.next()).toMatchObject({
      id: "cfg-bad",
      type: "host_response",
      ok: false,
      error: { code: "invalid_request" },
    });
    expect(JSON.parse(await readFile(expectedPath, "utf8"))).toEqual(updated);
  });

  it.skipIf(!symlinksAvailable)("respects explicit configPath option and refuses symlink targets on set_config", async () => {
    const outside = path.join(dirs.root, "outside.json");
    await writeFile(outside, "keep");
    const customConfigPath = path.join(dirs.root, "custom-link.json");
    await symlink(outside, customConfigPath);

    host = await startHost({
      input: ext.input,
      output: ext.output,
      socketPath: dirs.socket,
      recipesDir: dirs.recipes,
      configPath: customConfigPath,
      log: () => {},
    });

    ext.reply({ id: "cfg-sym-set", type: "set_config", config: { locale: "es" } });
    expect(await ext.next()).toMatchObject({
      id: "cfg-sym-set",
      type: "host_response",
      ok: false,
      error: { code: "invalid_request" },
    });
    expect(await readFile(outside, "utf8")).toBe("keep");
  });
});
