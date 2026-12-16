import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdir, readdir, readFile, stat, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { startHost, type Host } from "../src/host.js";
import { defaultConfigPath, loadConfig, saveConfig } from "../src/config.js";
import { HostEntrySchema, type HostEntry } from "@tabpilot/shared";
import { isTabPilotPipeName } from "../src/paths.js";
import { echoRecipe, fakeExtension, hostsPath, isWindows, socketClient, symlinksAvailable, tempDirs, tick, waitUntil, writeRecipe } from "./helpers.js";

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
  host = await startHost({ input: ext.input, output: ext.output, runDir: dirs.run, recipesDir: dirs.recipes, log: () => {} });
  return host;
};

describe("native host relay", () => {
  it("relays a run to the extension with the recipe from disk and routes the reply back", async () => {
    await start();
    const client = await socketClient(host!.endpoint);
    client.send({ id: "c1", type: "run", name: "spike_echo", args: { q: "hola" } });

    const run = await ext.next();
    expect(run).toMatchObject({ type: "run", recipe: echoRecipe, args: { q: "hola" } });
    expect(run.recipe.extract.many).toBe(false); // validated (defaults applied)
    ext.reply({ id: run.id, ok: true, result: { title: "Example" } });

    expect(await client.next()).toEqual({ id: "c1", ok: true, result: { title: "Example" } });
  });

  it("routes replies to the right client when two clients reuse the same id", async () => {
    await start();
    const a = await socketClient(host!.endpoint);
    const b = await socketClient(host!.endpoint);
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
    const client = await socketClient(host!.endpoint);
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
    const client = await socketClient(host!.endpoint);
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
    const client = await socketClient(host!.endpoint);
    client.send({ id: "c1", type: "run", name, args: {} });
    expect(await client.next()).toMatchObject({ id: "c1", ok: false, error: { code } });
    await tick();
    expect(ext.received).toEqual([]);
  });

  it("refuses an off-domain recipe on disk without contacting the extension", async () => {
    await writeRecipe(dirs.recipes, { ...echoRecipe, name: "evil", steps: [{ op: "goto", url: "https://evil.com" }] });
    await start();
    const client = await socketClient(host!.endpoint);
    client.send({ id: "c1", type: "run", name: "evil", args: {} });
    expect(await client.next()).toMatchObject({ id: "c1", ok: false, error: { code: "invalid_recipe" } });
    await tick();
    expect(ext.received).toEqual([]);
  });

  it("refuses side-effects recipes in the MVP without contacting the extension", async () => {
    await writeRecipe(dirs.recipes, { ...echoRecipe, name: "buy", effects: "side-effects" });
    await start();
    const client = await socketClient(host!.endpoint);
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
    const client = await socketClient(host!.endpoint);
    client.send({ id: "c1", type: "run", name: "spike_echo", args: {}, recipe: echoRecipe });
    expect(await client.next()).toMatchObject({ id: "c1", ok: false, error: { code: "invalid_request" } });
    await tick();
    expect(ext.received).toEqual([]);
  });

  it("answers a non-JSON line with invalid_request and closes that connection", async () => {
    await start();
    const client = await socketClient(host!.endpoint);
    client.sendRaw("not json\n");
    expect(await client.next()).toMatchObject({ ok: false, error: { code: "invalid_request" } });
    await waitUntil(() => client.closed);
    expect(client.closed).toBe(true);
  });

  it("ignores an extension reply with an unknown id", async () => {
    await start();
    const client = await socketClient(host!.endpoint);
    ext.reply({ id: "h999", ok: true, result: "stray" });
    client.send({ id: "c1", type: "run", name: "spike_echo", args: { q: "x" } });
    const run = await ext.next();
    ext.reply({ id: run.id, ok: true, result: "ok" });
    expect(await client.next()).toEqual({ id: "c1", ok: true, result: "ok" });
  });
});

const entriesIn = async (): Promise<HostEntry[]> => {
  const names = await readdir(hostsPath(dirs.run)).catch(() => [] as string[]);
  return Promise.all(
    names
      .filter((n) => n.endsWith(".json"))
      .map(async (n) => HostEntrySchema.parse(JSON.parse(await readFile(path.join(hostsPath(dirs.run), n), "utf8")))),
  );
};

const startAnother = async () => {
  const other = fakeExtension();
  const h = await startHost({ input: other.input, output: other.output, runDir: dirs.run, recipesDir: dirs.recipes, log: () => {} });
  return { ext: other, host: h };
};

describe("native host registry (all platforms)", () => {
  it("registers its own entry: random id, its endpoint, pid and timestamps", async () => {
    const before = Date.now();
    const h = await start();
    expect(h.hostId).toMatch(/^[0-9a-f]{16}$/);
    const [entry] = await entriesIn();
    expect(entry).toMatchObject({ hostId: h.hostId, endpoint: h.endpoint, pid: process.pid });
    expect(entry!.browser).toBeUndefined();
    expect(entry!.startedAt).toBeGreaterThanOrEqual(before);
    expect(entry!.lastActiveAt).toBe(entry!.startedAt);
    // The entry is the only thing in the hosts dir: no temporary file is left behind.
    expect(await readdir(hostsPath(dirs.run))).toEqual([`${h.hostId}.json`]);
  });

  it("listens on the platform endpoint: a random TabPilot named pipe on Windows, a socket in the run dir elsewhere", async () => {
    const h = await start();
    if (isWindows) expect(isTabPilotPipeName(h.endpoint)).toBe(true);
    else expect(h.endpoint).toBe(path.join(dirs.run, `${h.hostId}.sock`));
    const client = await socketClient(h.endpoint);
    client.send({ id: "c1", type: "run", name: "missing", args: {} });
    expect(await client.next()).toMatchObject({ error: { code: "recipe_not_found" } });
  });

  it("lets several hosts run at once, each with its own endpoint, entry and extension", async () => {
    const a = await start();
    const b = await startAnother();
    try {
      expect(b.host.hostId).not.toBe(a.hostId);
      expect(b.host.endpoint).not.toBe(a.endpoint);
      expect((await entriesIn()).map((e) => e.hostId).sort()).toEqual([a.hostId, b.host.hostId].sort());

      const toA = await socketClient(a.endpoint);
      const toB = await socketClient(b.host.endpoint);
      toA.send({ id: "c1", type: "browser", command: { action: "tabs" } });
      toB.send({ id: "c1", type: "browser", command: { action: "snapshot" } });
      const forA = await ext.next();
      const forB = await b.ext.next();
      expect(forA.command).toEqual({ action: "tabs" });
      expect(forB.command).toEqual({ action: "snapshot" });
      b.ext.reply({ id: forB.id, ok: true, result: "from-b" });
      ext.reply({ id: forA.id, ok: true, result: "from-a" });
      expect(await toA.next()).toEqual({ id: "c1", ok: true, result: "from-a" });
      expect(await toB.next()).toEqual({ id: "c1", ok: true, result: "from-b" });
    } finally {
      await b.host.close();
    }
  });

  it("publishes the browser the extension reports, and replies to the identify request", async () => {
    const h = await start();
    ext.reply({ id: "id-1", type: "identify", browser: { name: "edge", version: "125.0.2535.51" } });
    expect(await ext.next()).toEqual({ id: "id-1", type: "host_response", ok: true, data: { hostId: h.hostId } });
    expect((await entriesIn())[0]).toMatchObject({ hostId: h.hostId, browser: { name: "edge", version: "125.0.2535.51" } });
  });

  it("refuses an invalid identify (path-like name) and keeps the entry unchanged", async () => {
    await start();
    const before = await entriesIn();
    ext.reply({ id: "id-2", type: "identify", browser: { name: "../evil", version: "1" } });
    expect(await ext.next()).toMatchObject({ id: "id-2", type: "host_response", ok: false, error: { code: "invalid_request" } });
    expect(await entriesIn()).toEqual(before);
  });

  it("bumps lastActiveAt when it forwards a browser command or a run", async () => {
    await start();
    const [initial] = await entriesIn();
    await tick(15);
    const client = await socketClient(host!.endpoint);
    client.send({ id: "c1", type: "browser", command: { action: "tabs" } });
    await ext.next();
    await tick(100); // let the registry write land
    const [afterBrowser] = await entriesIn();
    expect(afterBrowser!.lastActiveAt).toBeGreaterThan(initial!.lastActiveAt);
    expect(afterBrowser!.startedAt).toBe(initial!.startedAt);

    await tick(15);
    client.send({ id: "c2", type: "run", name: "spike_echo", args: { q: "x" } });
    await ext.next();
    await tick(100);
    expect((await entriesIn())[0]!.lastActiveAt).toBeGreaterThan(afterBrowser!.lastActiveAt);
  });

  it("removes only its own entry when it closes, leaving other hosts and unrelated files", async () => {
    const a = await start();
    const b = await startAnother();
    try {
      await writeFile(path.join(hostsPath(dirs.run), "notes.txt"), "keep");
      await a.close();
      const names = await readdir(hostsPath(dirs.run));
      expect(names.sort()).toEqual([`${b.host.hostId}.json`, "notes.txt"].sort());
    } finally {
      await b.host.close();
    }
  });

  it("leaves an entry that no longer names its own endpoint", async () => {
    const h = await start();
    const file = path.join(hostsPath(dirs.run), `${h.hostId}.json`);
    const [entry] = await entriesIn();
    const foreign = isWindows ? String.raw`\\.\pipe\tabpilot-0123456789abcdef0123456789abcdef` : path.join(dirs.run, "0123456789abcdef.sock");
    const other = { ...entry!, endpoint: foreign };
    await writeFile(file, JSON.stringify(other));
    await h.close();
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual(other);
  });

  it("stops accepting connections and closes when the browser closes stdin", async () => {
    const h = await start();
    ext.input.end();
    await h.closed;
    await expect(socketClient(h.endpoint)).rejects.toMatchObject({ code: expect.stringMatching(/^(ENOENT|ECONNREFUSED)$/) });
    expect(await entriesIn()).toEqual([]);
  });

  it.skipIf(!symlinksAvailable)("refuses a hosts directory that is a symlink, writing nothing through it", async () => {
    const real = path.join(dirs.root, "elsewhere");
    await mkdir(real);
    await mkdir(dirs.run, { recursive: true, mode: 0o700 });
    await symlink(real, hostsPath(dirs.run), "dir");
    await expect(start()).rejects.toThrow("is not a directory");
    expect(await readdir(real)).toEqual([]);
  });

  it("refuses a hosts path that is a regular file", async () => {
    await mkdir(dirs.run, { recursive: true, mode: 0o700 });
    await writeFile(hostsPath(dirs.run), "keep me");
    await expect(start()).rejects.toThrow("is not a directory");
    expect(await readFile(hostsPath(dirs.run), "utf8")).toBe("keep me");
  });
});

// Windows only: every host's pipe name is random, so a local process cannot squat a predictable name
// and receive agent commands (paths.ts newPipeName).
describe.skipIf(!isWindows)("native host named pipes (Windows)", () => {
  it("uses a different random pipe name for every host", async () => {
    const first = await start();
    await first.close();
    const second = await start();
    expect(isTabPilotPipeName(first.endpoint)).toBe(true);
    expect(isTabPilotPipeName(second.endpoint)).toBe(true);
    expect(second.endpoint).not.toBe(first.endpoint);
  });
});

// POSIX-only: socket files, directory modes/ownership and stale-socket recovery do not exist for Windows named pipes.
describe.skipIf(isWindows)("native host socket lifecycle (POSIX)", () => {
  it("creates the run and hosts directories 0700, the socket and the entry 0600", async () => {
    const h = await start();
    expect((await stat(dirs.run)).mode & 0o777).toBe(0o700);
    expect((await stat(hostsPath(dirs.run))).mode & 0o777).toBe(0o700);
    expect((await stat(h.endpoint)).mode & 0o777).toBe(0o600);
    expect((await stat(path.join(hostsPath(dirs.run), `${h.hostId}.json`))).mode & 0o777).toBe(0o600);
  });

  it("tightens an existing run directory to 0700", async () => {
    await mkdir(dirs.run, { mode: 0o755 });
    await start();
    expect((await stat(dirs.run)).mode & 0o777).toBe(0o700);
  });

  it("refuses a run directory that is a symlink", async () => {
    const real = path.join(dirs.root, "real-run");
    await mkdir(real, { mode: 0o700 });
    await symlink(real, dirs.run);
    await expect(start()).rejects.toThrow("is not a directory");
  });

  it("removes its socket file on close", async () => {
    const h = await start();
    await h.close();
    await expect(stat(h.endpoint)).rejects.toMatchObject({ code: "ENOENT" });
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
    const client = await socketClient(host!.endpoint);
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
    const client = await socketClient(host!.endpoint);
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
    const client = await socketClient(host!.endpoint);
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
    const client = await socketClient(host!.endpoint);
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
    const client = await socketClient(host!.endpoint);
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
      runDir: dirs.run,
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

describe("native host live state push & subscriptions", () => {
  it("caches page_state push events in RAM and answers get_live_state with zero extension round-trip", async () => {
    const logs: string[] = [];
    host = await startHost({
      input: ext.input,
      output: ext.output,
      runDir: dirs.run,
      recipesDir: dirs.recipes,
      log: (m) => logs.push(m),
    });

    // Fire-and-forget push event (no id)
    ext.reply({
      type: "page_state",
      tabId: 42,
      seq: 1,
      timestamp: 10_000,
      snapshot: { url: "https://example.com", title: "Example" },
    });
    await tick(30);

    // No response sent back to extension and no error logged
    expect(ext.received).toEqual([]);
    expect(logs.filter((l) => l.includes("ignoring") || l.includes("invalid"))).toEqual([]);

    const client = await socketClient(host.endpoint);
    client.send({ id: "ls-1", type: "get_live_state" });
    const res = await client.next();
    expect(res).toMatchObject({
      id: "ls-1",
      ok: true,
      result: {
        entry: { tabId: 42, seq: 1, timestamp: 10_000, snapshot: { url: "https://example.com", title: "Example" } },
        tabs: [{ tabId: 42, seq: 1, timestamp: 10_000, snapshot: { url: "https://example.com", title: "Example" } }],
      },
    });
    // Still zero messages sent to the extension
    expect(ext.received).toEqual([]);
    client.close();
  });

  it("streams page_state and page_closed events to subscribe_state clients and cleans up on socket close", async () => {
    await start();
    ext.reply({
      type: "page_state",
      tabId: 7,
      seq: 1,
      timestamp: 1_000,
      snapshot: { url: "https://initial.test" },
    });
    await tick(30);

    const subA = await socketClient(host!.endpoint);
    const subB = await socketClient(host!.endpoint);

    subA.send({ id: "sub-a", type: "subscribe_state", tabId: 7 });
    expect(await subA.next()).toMatchObject({
      id: "sub-a",
      ok: true,
      result: {
        subscribed: true,
        current: { tabId: 7, seq: 1, snapshot: { url: "https://initial.test" } },
      },
    });

    subB.send({ id: "sub-b", type: "subscribe_state" });
    expect(await subB.next()).toMatchObject({
      id: "sub-b",
      ok: true,
      result: { subscribed: true, current: { tabId: 7, seq: 1 } },
    });

    // Push update for tab 7 -> both receive
    ext.reply({
      type: "page_state",
      tabId: 7,
      seq: 2,
      timestamp: 2_000,
      snapshot: { url: "https://updated.test" },
    });
    expect(await subA.next()).toEqual({
      type: "state_event",
      event: "page_state",
      tabId: 7,
      seq: 2,
      timestamp: 2_000,
      snapshot: { url: "https://updated.test" },
    });
    expect(await subB.next()).toEqual({
      type: "state_event",
      event: "page_state",
      tabId: 7,
      seq: 2,
      timestamp: 2_000,
      snapshot: { url: "https://updated.test" },
    });

    // Close subA, push page_closed for tab 7 -> subB still receives, no crash from closed subA
    subA.close();
    await waitUntil(() => subA.closed);
    await tick(20);

    ext.reply({ type: "page_closed", tabId: 7, timestamp: 3_000 });
    expect(await subB.next()).toEqual({
      type: "state_event",
      event: "page_closed",
      tabId: 7,
      timestamp: 3_000,
    });

    // Live state for tab 7 is now cleared
    subB.send({ id: "ls-after", type: "get_live_state", tabId: 7 });
    expect(await subB.next()).toEqual({
      id: "ls-after",
      ok: true,
      result: { entry: null, tabs: [] },
    });
    subB.close();
  });
});
