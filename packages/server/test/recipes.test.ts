import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chmod, lstat, mkdir, readdir, readFile, stat, symlink, writeFile } from "node:fs/promises";
import { execFileSync, spawnSync } from "node:child_process";
import path from "node:path";
import {
  COLD_AUTO_TTL_MS,
  MAX_AUTO_RECIPES,
  MAX_CONSECUTIVE_FAILS,
  RecipeLoadError,
  deleteRecipe,
  listRecipes,
  loadRecipe,
  NotRegularFileError,
  openRegularFile,
  pruneAutoRecipes,
  recordRecipeFailure,
  recordRecipeSuccess,
  saveRecipe,
} from "../src/recipes.js";
import {
  checkPrivateDir,
  dataHome,
  isPipePath,
  isTabPilotPipeName,
  newPipeName,
  recipesDir,
  socketPath,
  UnsafeSocketDirError,
} from "../src/paths.js";
import { echoRecipe, isWindows, symlinksAvailable, tempDirs, writeRecipe } from "./helpers.js";

let dirs: Awaited<ReturnType<typeof tempDirs>>;
beforeEach(async () => {
  dirs = await tempDirs();
});
afterEach(() => dirs.cleanup());

describe("paths (POSIX flavor, platform injected so it runs everywhere)", () => {
  it("puts recipes under XDG_DATA_HOME, defaulting to ~/.local/share", () => {
    expect(recipesDir({ HOME: "/home/u" }, "linux")).toBe("/home/u/.local/share/tabpilot/recipes");
    expect(recipesDir({ HOME: "/Users/u" }, "darwin")).toBe("/Users/u/.local/share/tabpilot/recipes");
    expect(recipesDir({ HOME: "/home/u", XDG_DATA_HOME: "/data" }, "linux")).toBe("/data/tabpilot/recipes");
  });

  it("refuses relative or missing base directories", () => {
    expect(() => recipesDir({}, "linux")).toThrow("HOME is not set");
    expect(() => recipesDir({ HOME: "rel" }, "linux")).toThrow("must be an absolute path");
    expect(() => socketPath({ XDG_RUNTIME_DIR: "run" }, "linux")).toThrow("must be an absolute path");
    expect(() => socketPath({ TMPDIR: "tmp" }, "darwin", { uid: 501 })).toThrow("must be an absolute path");
  });

  it("puts the socket under XDG_RUNTIME_DIR when set", () => {
    expect(socketPath({ XDG_RUNTIME_DIR: "/run/user/1000" }, "linux")).toBe("/run/user/1000/tabpilot/host.sock");
  });

  it("falls back to a per-uid private directory under TMPDIR, never a bare shared path", () => {
    expect(socketPath({ TMPDIR: "/var/folders/ab/T/" }, "darwin", { uid: 501 })).toBe("/var/folders/ab/T/tabpilot-501/host.sock");
    expect(socketPath({}, "linux", { uid: 1000, tmpdir: "/tmp" })).toBe("/tmp/tabpilot-1000/host.sock");
  });
});

describe("paths (Windows flavor, platform injected so it runs everywhere)", () => {
  const local = String.raw`C:\Users\Ana\AppData\Local`;

  it("defaults the data dir to %LOCALAPPDATA%\\tabpilot", () => {
    expect(dataHome({ LOCALAPPDATA: local }, "win32")).toBe(local);
    expect(recipesDir({ LOCALAPPDATA: local }, "win32")).toBe(String.raw`C:\Users\Ana\AppData\Local\tabpilot\recipes`);
  });

  it("falls back to %USERPROFILE%\\AppData\\Local", () => {
    expect(dataHome({ USERPROFILE: String.raw`C:\Users\Ana` }, "win32")).toBe(local);
  });

  // The Firefox-launched host never sees a shell's XDG_DATA_HOME, so honouring it for an MCP server
  // started from Git Bash would make the two processes disagree about where the data lives.
  it("ignores XDG_DATA_HOME so every process of one user agrees on the data dir", () => {
    const env = { LOCALAPPDATA: local, XDG_DATA_HOME: String.raw`D:\data` };
    expect(dataHome(env, "win32")).toBe(local);
    expect(recipesDir(env, "win32")).toBe(String.raw`C:\Users\Ana\AppData\Local\tabpilot\recipes`);
    expect(dataHome({ USERPROFILE: String.raw`C:\Users\Ana`, XDG_DATA_HOME: String.raw`D:\data` }, "win32")).toBe(local);
  });

  it("refuses a missing or relative LOCALAPPDATA", () => {
    expect(() => dataHome({}, "win32")).toThrow("LOCALAPPDATA is not set");
    expect(() => dataHome({ LOCALAPPDATA: String.raw`AppData\Local` }, "win32")).toThrow("must be an absolute path");
  });

  it("locates the bridge through an endpoint file in the per-user data dir, not a predictable pipe name", () => {
    const endpoint = socketPath({ LOCALAPPDATA: local }, "win32");
    expect(endpoint).toBe(String.raw`C:\Users\Ana\AppData\Local\tabpilot\run\endpoint`);
    expect(isPipePath(endpoint)).toBe(false);
    expect(isPipePath(String.raw`\\.\pipe\tabpilot-x`)).toBe(true);
    expect(isPipePath("/run/user/1000/tabpilot/host.sock")).toBe(false);
    expect(() => socketPath({}, "win32")).toThrow("LOCALAPPDATA is not set");
  });

  it("generates an unpredictable named pipe per host start", () => {
    const a = newPipeName();
    const b = newPipeName();
    expect(a).toMatch(/^\\\\\.\\pipe\\tabpilot-[0-9a-f]{32}$/);
    expect(isPipePath(a)).toBe(true);
    expect(isTabPilotPipeName(a)).toBe(true);
    expect(a).not.toBe(b);
  });

  it.each([
    String.raw`\\.\pipe\tabpilot-ana`, // the old predictable per-user name
    String.raw`\\.\pipe\other-0123456789abcdef0123456789abcdef`,
    String.raw`\\.\pipe\tabpilot-0123456789abcdef0123456789abcdef\..\x`,
    String.raw`\\server\pipe\tabpilot-0123456789abcdef0123456789abcdef`,
    "C:\\tabpilot-0123456789abcdef0123456789abcdef",
    "",
  ])("only accepts TabPilot's own random pipe names (%j)", (candidate) => {
    expect(isTabPilotPipeName(candidate)).toBe(false);
  });
});

describe.skipIf(isWindows)("checkPrivateDir (POSIX ownership and mode checks; Windows has no uid or mode bits)", () => {
  it("tightens a group/other-accessible directory it owns when asked to", async () => {
    const dir = path.join(dirs.root, "d");
    await mkdir(dir, { mode: 0o755 });
    await chmod(dir, 0o755);
    await checkPrivateDir(dir, { tighten: true });
    expect((await stat(dir)).mode & 0o777).toBe(0o700);
  });

  it("refuses a directory writable by others when it may not tighten it", async () => {
    const dir = path.join(dirs.root, "d");
    await mkdir(dir);
    await chmod(dir, 0o777);
    await expect(checkPrivateDir(dir, { tighten: false })).rejects.toBeInstanceOf(UnsafeSocketDirError);
  });

  it("refuses a symlink and a regular file in place of the directory", async () => {
    const target = path.join(dirs.root, "real");
    await mkdir(target);
    await symlink(target, path.join(dirs.root, "link"));
    await expect(checkPrivateDir(path.join(dirs.root, "link"), { tighten: true })).rejects.toThrow("is not a directory");
    await writeFile(path.join(dirs.root, "file"), "x");
    await expect(checkPrivateDir(path.join(dirs.root, "file"), { tighten: true })).rejects.toThrow("is not a directory");
  });

  it("passes the original ENOENT through for a missing directory", async () => {
    await expect(checkPrivateDir(path.join(dirs.root, "nope"), { tighten: false })).rejects.toMatchObject({ code: "ENOENT" });
  });
});

describe("loadRecipe", () => {
  it("loads and validates a recipe by tool name", async () => {
    await writeRecipe(dirs.recipes, echoRecipe);
    const recipe = await loadRecipe(dirs.recipes, "spike_echo");
    expect(recipe.domain).toBe("example.com");
  });

  it.each(["missing", "../recipes/spike_echo", "Spike_Echo", ""])("reports %j as recipe_not_found", async (name) => {
    await writeRecipe(dirs.recipes, echoRecipe);
    await expect(loadRecipe(dirs.recipes, name)).rejects.toMatchObject({ code: "recipe_not_found" });
  });

  it("reports a schema violation as invalid_recipe", async () => {
    await writeRecipe(dirs.recipes, { ...echoRecipe, steps: [{ op: "goto", url: "https://evil.com" }] });
    const error = await loadRecipe(dirs.recipes, "spike_echo").catch((e) => e);
    expect(error).toBeInstanceOf(RecipeLoadError);
    expect(error.code).toBe("invalid_recipe");
    expect(error.message).toContain("outside the recipe domain");
  });

  it("reports malformed JSON as invalid_recipe", async () => {
    await writeFile(path.join(dirs.recipes, "spike_echo.json"), "{nope");
    await expect(loadRecipe(dirs.recipes, "spike_echo")).rejects.toMatchObject({ code: "invalid_recipe" });
  });

  // Symlink creation needs Developer Mode/elevation on Windows: skipped there when unavailable.
  it.skipIf(!symlinksAvailable)("refuses a recipe file that is a symlink", async () => {
    const outside = path.join(dirs.root, "outside");
    await mkdir(outside);
    await writeRecipe(outside, echoRecipe);
    await symlink(path.join(outside, "spike_echo.json"), path.join(dirs.recipes, "spike_echo.json"));
    await expect(loadRecipe(dirs.recipes, "spike_echo")).rejects.toMatchObject({ code: "invalid_recipe", message: "spike_echo.json is not a regular file" });
  });

  // POSIX-only: mkfifo does not exist on Windows (and named pipes there are not files in a directory).
  it.skipIf(isWindows)("refuses a FIFO without blocking", async () => {
    execFileSync("mkfifo", [path.join(dirs.recipes, "spike_echo.json")]);
    await expect(loadRecipe(dirs.recipes, "spike_echo")).rejects.toMatchObject({ code: "invalid_recipe", message: "spike_echo.json is not a regular file" });
  });

  it("refuses a directory named like a recipe file (also the Windows non-regular-file path)", async () => {
    await mkdir(path.join(dirs.recipes, "spike_echo.json"));
    await expect(loadRecipe(dirs.recipes, "spike_echo")).rejects.toMatchObject({ code: "invalid_recipe", message: "spike_echo.json is not a regular file" });
  });

  it("rejects a file whose recipe name differs from the file name", async () => {
    await writeRecipe(dirs.recipes, echoRecipe, "other_name.json");
    await expect(loadRecipe(dirs.recipes, "other_name")).rejects.toMatchObject({ code: "invalid_recipe" });
  });
});

describe("openRegularFile", () => {
  it("opens a regular file", async () => {
    const file = path.join(dirs.root, "plain.json");
    await writeFile(file, "hello");
    const handle = await openRegularFile(file);
    try {
      expect(await handle.readFile("utf8")).toBe("hello");
    } finally {
      await handle.close();
    }
  });

  it("passes ENOENT through and refuses a directory", async () => {
    await expect(openRegularFile(path.join(dirs.root, "missing.json"))).rejects.toMatchObject({ code: "ENOENT" });
    await mkdir(path.join(dirs.root, "dir.json"));
    await expect(openRegularFile(path.join(dirs.root, "dir.json"))).rejects.toBeInstanceOf(NotRegularFileError);
  });

  // The Windows code path (no O_NOFOLLOW/O_NONBLOCK; lstat before and after open) is selected by the
  // platform argument, so it is also exercised with a real symlink on POSIX. On Windows itself it needs
  // symlink privileges, hence the symlinksAvailable guard.
  it.skipIf(!symlinksAvailable)("refuses a symlink through the lstat-based (win32) path", async () => {
    const target = path.join(dirs.root, "target.json");
    await writeFile(target, "secret");
    await symlink(target, path.join(dirs.root, "link.json"));
    await expect(openRegularFile(path.join(dirs.root, "link.json"), "win32")).rejects.toBeInstanceOf(NotRegularFileError);
  });

  it.skipIf(!symlinksAvailable)("refuses a dangling symlink through the lstat-based (win32) path", async () => {
    await symlink(path.join(dirs.root, "nowhere.json"), path.join(dirs.root, "dangling.json"));
    await expect(openRegularFile(path.join(dirs.root, "dangling.json"), "win32")).rejects.toBeInstanceOf(NotRegularFileError);
  });

  // Directory junctions need no privileges (unlike symlinks), so this runs on every Windows machine.
  it.skipIf(!isWindows)("refuses a directory junction named like a file", async () => {
    const target = path.join(dirs.root, "junction-target");
    const junction = path.join(dirs.root, "j.json");
    await mkdir(target);
    await writeFile(path.join(target, "inside.txt"), "secret");
    const made = spawnSync("cmd.exe", ["/d", "/s", "/c", `"mklink /J "${junction}" "${target}""`], {
      windowsVerbatimArguments: true,
      encoding: "utf8",
    });
    expect(made.status, made.stdout + made.stderr).toBe(0);
    expect((await lstat(junction)).isDirectory() || (await lstat(junction)).isSymbolicLink()).toBe(true);
    await expect(openRegularFile(junction)).rejects.toBeInstanceOf(NotRegularFileError);
    await expect(openRegularFile(junction, "win32")).rejects.toBeInstanceOf(NotRegularFileError);
  });

  it("opens a regular file through the lstat-based (win32) path", async () => {
    const file = path.join(dirs.root, "plain.json");
    await writeFile(file, "hello");
    const handle = await openRegularFile(file, "win32");
    try {
      expect(await handle.readFile("utf8")).toBe("hello");
    } finally {
      await handle.close();
    }
  });
});

describe("listRecipes", () => {
  it("returns valid recipes sorted by name and warns about the rest", async () => {
    await writeRecipe(dirs.recipes, echoRecipe);
    await writeRecipe(dirs.recipes, { ...echoRecipe, name: "a_first" });
    await writeRecipe(dirs.recipes, { ...echoRecipe, name: "broken", domain: "https://x" });
    await writeFile(path.join(dirs.recipes, "notes.txt"), "ignored");
    const warnings: string[] = [];
    const recipes = await listRecipes(dirs.recipes, (w) => warnings.push(w));
    expect(recipes.map((r) => r.name)).toEqual(["a_first", "spike_echo"]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("broken.json");
  });

  it("returns an empty list when the directory does not exist", async () => {
    expect(await listRecipes(path.join(dirs.root, "nope"))).toEqual([]);
  });
});

describe("saveRecipe", () => {
  it("validates, creates missing dir 0700, writes pretty JSON 0600, and returns the validated recipe", async () => {
    const nestedDir = path.join(dirs.root, "new-data", "recipes");
    const saved = await saveRecipe(echoRecipe, nestedDir);

    expect(saved.name).toBe("spike_echo");
    expect(saved.extract.many).toBe(false);

    const filePath = path.join(nestedDir, "spike_echo.json");
    expect(await readFile(filePath, "utf8")).toBe(JSON.stringify(saved, null, 2) + "\n");
    expect(await loadRecipe(nestedDir, "spike_echo")).toEqual(saved);
  });

  // POSIX-only: Windows reports synthetic mode bits (0o666) and ignores the mode argument; access there
  // is governed by the ACL of the per-user %LOCALAPPDATA% directory.
  it.skipIf(isWindows)("creates the directory 0700 and the file 0600", async () => {
    const nestedDir = path.join(dirs.root, "new-data", "recipes");
    await saveRecipe(echoRecipe, nestedDir);
    expect((await stat(nestedDir)).mode & 0o777).toBe(0o700);
    expect((await stat(path.join(nestedDir, "spike_echo.json"))).mode & 0o777).toBe(0o600);
  });

  it("atomically overwrites an existing recipe without leaving temp files", async () => {
    await saveRecipe(echoRecipe, dirs.recipes);
    const updated = await saveRecipe({ ...echoRecipe, description: "Updated echo" }, dirs.recipes);

    expect(updated.description).toBe("Updated echo");
    expect((await loadRecipe(dirs.recipes, "spike_echo")).description).toBe("Updated echo");
    expect(await readdir(dirs.recipes)).toEqual(["spike_echo.json"]);
  });

  it("rejects an invalid recipe without writing to disk", async () => {
    const bad = { ...echoRecipe, steps: [{ op: "goto", url: "https://evil.com" }] };
    const error = await saveRecipe(bad, dirs.recipes).catch((e) => e);
    expect(error).toBeInstanceOf(RecipeLoadError);
    expect(error.code).toBe("invalid_recipe");
    expect(error.message).toContain("outside the recipe domain");
    expect(await readdir(dirs.recipes)).toEqual([]);
  });

  it.each(["../escape", "BadName", "a/b", ""])("rejects invalid recipe name %j without writing", async (name) => {
    const error = await saveRecipe({ ...echoRecipe, name }, dirs.recipes).catch((e) => e);
    expect(error).toBeInstanceOf(RecipeLoadError);
    expect(error.code).toBe("invalid_recipe");
    expect(await readdir(dirs.recipes)).toEqual([]);
  });

  // Symlink creation needs Developer Mode/elevation on Windows: skipped there when unavailable.
  it.skipIf(!symlinksAvailable)("refuses to overwrite a symlink target and leaves the target untouched", async () => {
    const outside = path.join(dirs.root, "outside.json");
    await writeFile(outside, "original");
    await symlink(outside, path.join(dirs.recipes, "spike_echo.json"));

    await expect(saveRecipe(echoRecipe, dirs.recipes)).rejects.toMatchObject({
      code: "invalid_recipe",
      message: "spike_echo.json is not a regular file",
    });
    expect(await readFile(outside, "utf8")).toBe("original");
    expect((await lstat(path.join(dirs.recipes, "spike_echo.json"))).isSymbolicLink()).toBe(true);
  });

  it("refuses to overwrite a non-regular file (directory)", async () => {
    await mkdir(path.join(dirs.recipes, "spike_echo.json"));
    await expect(saveRecipe(echoRecipe, dirs.recipes)).rejects.toMatchObject({
      code: "invalid_recipe",
      message: "spike_echo.json is not a regular file",
    });
  });
});

describe("deleteRecipe", () => {
  it("deletes an existing recipe and returns true", async () => {
    await saveRecipe(echoRecipe, dirs.recipes);
    expect(await deleteRecipe("spike_echo", dirs.recipes)).toBe(true);
    expect(await readdir(dirs.recipes)).toEqual([]);
  });

  it("returns false when the recipe or directory does not exist", async () => {
    expect(await deleteRecipe("missing_recipe", dirs.recipes)).toBe(false);
    expect(await deleteRecipe("missing_recipe", path.join(dirs.root, "nope"))).toBe(false);
  });

  it.each(["../recipes/spike_echo", "Spike_Echo", "a/b", "a.b", ""])(
    "rejects invalid name %j without deleting anything",
    async (name) => {
      await saveRecipe(echoRecipe, dirs.recipes);
      const error = await deleteRecipe(name, dirs.recipes).catch((e) => e);
      expect(error).toBeInstanceOf(RecipeLoadError);
      expect(error.code).toBe("invalid_request");
      expect(await readdir(dirs.recipes)).toEqual(["spike_echo.json"]);
    },
  );

  it.skipIf(!symlinksAvailable)("refuses to delete a symlink and leaves both symlink and target intact", async () => {
    const outside = path.join(dirs.root, "outside.json");
    await writeFile(outside, "keep");
    const linkPath = path.join(dirs.recipes, "spike_echo.json");
    await symlink(outside, linkPath);

    await expect(deleteRecipe("spike_echo", dirs.recipes)).rejects.toMatchObject({
      code: "invalid_request",
      message: "spike_echo.json is not a regular file",
    });
    expect(await readFile(outside, "utf8")).toBe("keep");
    expect((await lstat(linkPath)).isSymbolicLink()).toBe(true);
  });

  it("refuses to delete a non-regular file (directory)", async () => {
    await mkdir(path.join(dirs.recipes, "spike_echo.json"));
    await expect(deleteRecipe("spike_echo", dirs.recipes)).rejects.toMatchObject({
      code: "invalid_request",
      message: "spike_echo.json is not a regular file",
    });
  });
});

describe("JIT auto-recipe cache (LRU, cold TTL, usage & failure pruning)", () => {
  it("exports sensible cache defaults", () => {
    expect(MAX_AUTO_RECIPES).toBe(20);
    expect(COLD_AUTO_TTL_MS).toBe(14 * 24 * 60 * 60 * 1000);
    expect(MAX_CONSECUTIVE_FAILS).toBe(2);
  });

  it("evicts oldest auto recipes by LRU cap while preserving manual recipes and warm used auto recipes", async () => {
    const now = Date.parse("2026-12-20T12:00:00.000Z");

    // Manual recipe (very old) must NEVER be evicted
    await saveRecipe(
      {
        ...echoRecipe,
        name: "manual_keep",
        meta: { source: "manual", createdAt: "2026-01-01T00:00:00.000Z", useCount: 0, failCount: 0 },
      },
      dirs.recipes,
    );
    // Legacy recipe without meta must NEVER be evicted
    await saveRecipe({ ...echoRecipe, name: "legacy_keep" }, dirs.recipes);

    // 4 auto recipes with distinct recency
    await saveRecipe(
      {
        ...echoRecipe,
        name: "auto_oldest",
        meta: { source: "auto", createdAt: "2026-12-15T00:00:00.000Z", lastUsedAt: "2026-12-15T00:00:00.000Z", useCount: 5, failCount: 0 },
      },
      dirs.recipes,
    );
    await saveRecipe(
      {
        ...echoRecipe,
        name: "auto_second_oldest",
        meta: { source: "auto", createdAt: "2026-12-16T00:00:00.000Z", lastUsedAt: "2026-12-16T00:00:00.000Z", useCount: 1, failCount: 0 },
      },
      dirs.recipes,
    );
    await saveRecipe(
      {
        ...echoRecipe,
        name: "auto_recent_1",
        meta: { source: "auto", createdAt: "2026-12-18T00:00:00.000Z", lastUsedAt: "2026-12-19T00:00:00.000Z", useCount: 2, failCount: 0 },
      },
      dirs.recipes,
    );
    await saveRecipe(
      {
        ...echoRecipe,
        name: "auto_recent_2",
        meta: { source: "auto", createdAt: "2026-12-20T00:00:00.000Z", useCount: 0, failCount: 0 },
      },
      dirs.recipes,
    );

    const { pruned } = await pruneAutoRecipes(dirs.recipes, { now, maxAuto: 2 });
    expect(pruned.sort()).toEqual(["auto_oldest", "auto_second_oldest"]);

    const remaining = (await listRecipes(dirs.recipes)).map((r) => r.name);
    expect(remaining).toEqual(["auto_recent_1", "auto_recent_2", "legacy_keep", "manual_keep"]);
  });

  it("prunes cold unused auto recipes past TTL while keeping reused auto recipes past TTL", async () => {
    const now = Date.parse("2026-12-20T12:00:00.000Z");

    await saveRecipe(
      {
        ...echoRecipe,
        name: "auto_cold_expired",
        meta: { source: "auto", createdAt: "2026-12-01T00:00:00.000Z", useCount: 0, failCount: 0 },
      },
      dirs.recipes,
    );
    await saveRecipe(
      {
        ...echoRecipe,
        name: "auto_reused_old",
        meta: { source: "auto", createdAt: "2026-11-01T00:00:00.000Z", lastUsedAt: "2026-11-15T00:00:00.000Z", useCount: 1, failCount: 0 },
      },
      dirs.recipes,
    );

    const { pruned } = await pruneAutoRecipes(dirs.recipes, { now });
    expect(pruned).toEqual(["auto_cold_expired"]);
    expect((await listRecipes(dirs.recipes)).map((r) => r.name)).toEqual(["auto_reused_old"]);
  });

  it("records recipe success and failure, auto-pruning auto recipes after 2 consecutive failures", async () => {
    await saveRecipe(
      {
        ...echoRecipe,
        name: "auto_flaky",
        meta: { source: "auto", createdAt: "2026-12-10T00:00:00.000Z", useCount: 0, failCount: 0 },
      },
      dirs.recipes,
    );
    await saveRecipe(
      {
        ...echoRecipe,
        name: "manual_flaky",
        meta: { source: "manual", createdAt: "2026-12-10T00:00:00.000Z", useCount: 0, failCount: 0 },
      },
      dirs.recipes,
    );

    // 1st failure increments failCount without pruning
    const f1 = await recordRecipeFailure(dirs.recipes, "auto_flaky", "2026-12-11T00:00:00.000Z");
    expect(f1).toEqual({ pruned: false, failCount: 1 });
    expect((await loadRecipe(dirs.recipes, "auto_flaky")).meta?.failCount).toBe(1);

    // Success resets failCount to 0 and increments useCount
    const ok = await recordRecipeSuccess(dirs.recipes, "auto_flaky", "2026-12-12T00:00:00.000Z");
    expect(ok?.meta).toMatchObject({ useCount: 1, failCount: 0, lastUsedAt: "2026-12-12T00:00:00.000Z" });

    // 2 consecutive failures auto-prune the auto recipe
    expect(await recordRecipeFailure(dirs.recipes, "auto_flaky", "2026-12-13T00:00:00.000Z")).toEqual({
      pruned: false,
      failCount: 1,
    });
    expect(await recordRecipeFailure(dirs.recipes, "auto_flaky", "2026-12-14T00:00:00.000Z")).toEqual({
      pruned: true,
      failCount: 2,
    });
    await expect(loadRecipe(dirs.recipes, "auto_flaky")).rejects.toMatchObject({ code: "recipe_not_found" });

    // Manual recipe is NEVER auto-pruned even after 2+ failures
    expect(await recordRecipeFailure(dirs.recipes, "manual_flaky")).toEqual({ pruned: false, failCount: 1 });
    expect(await recordRecipeFailure(dirs.recipes, "manual_flaky")).toEqual({ pruned: false, failCount: 2 });
    expect((await loadRecipe(dirs.recipes, "manual_flaky")).meta?.failCount).toBe(2);
  });

  it.skipIf(!symlinksAvailable)("pruneAutoRecipes skips symlinks cleanly without touching external symlink targets (S3)", async () => {
    const outsideTarget = path.join(dirs.root, "outside_secret.json");
    const payload = JSON.stringify({
      ...echoRecipe,
      name: "symlink_trap",
      meta: { source: "auto", createdAt: "2020-01-01T00:00:00.000Z", useCount: 0, failCount: 99 },
    });
    await writeFile(outsideTarget, payload, "utf8");
    await symlink(outsideTarget, path.join(dirs.recipes, "symlink_trap.json"));

    const warnings: string[] = [];
    const { pruned } = await pruneAutoRecipes(dirs.recipes, { warn: (m) => warnings.push(m) });
    expect(pruned).not.toContain("symlink_trap");
    expect(warnings.some((w) => w.includes("symlink_trap.json"))).toBe(true);
    expect(await readFile(outsideTarget, "utf8")).toBe(payload);
  });
});
