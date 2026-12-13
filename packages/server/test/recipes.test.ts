import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { lstat, mkdir, readdir, readFile, stat, symlink, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import path from "node:path";
import {
  COLD_AUTO_TTL_MS,
  MAX_AUTO_RECIPES,
  MAX_CONSECUTIVE_FAILS,
  RecipeLoadError,
  deleteRecipe,
  listRecipes,
  loadRecipe,
  pruneAutoRecipes,
  recordRecipeFailure,
  recordRecipeSuccess,
  saveRecipe,
} from "../src/recipes.js";
import { recipesDir, socketPath } from "../src/paths.js";
import { echoRecipe, tempDirs, writeRecipe } from "./helpers.js";

let dirs: Awaited<ReturnType<typeof tempDirs>>;
beforeEach(async () => {
  dirs = await tempDirs();
});
afterEach(() => dirs.cleanup());

describe("paths", () => {
  it("puts recipes under XDG_DATA_HOME, defaulting to ~/.local/share", () => {
    expect(recipesDir({ HOME: "/home/u" })).toBe("/home/u/.local/share/tabpilot/recipes");
    expect(recipesDir({ HOME: "/home/u", XDG_DATA_HOME: "/data" })).toBe("/data/tabpilot/recipes");
  });

  it("refuses relative or missing base directories", () => {
    expect(() => recipesDir({})).toThrow("HOME is not set");
    expect(() => recipesDir({ HOME: "rel" })).toThrow("must be an absolute path");
    expect(() => socketPath({ XDG_RUNTIME_DIR: "run" })).toThrow("must be an absolute path");
  });

  it("puts the socket under XDG_RUNTIME_DIR and refuses to fall back to /tmp", () => {
    expect(socketPath({ XDG_RUNTIME_DIR: "/run/user/1000" })).toBe("/run/user/1000/tabpilot/host.sock");
    expect(() => socketPath({})).toThrow("XDG_RUNTIME_DIR is not set");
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

  it("refuses a recipe file that is a symlink", async () => {
    const outside = path.join(dirs.root, "outside");
    await mkdir(outside);
    await writeRecipe(outside, echoRecipe);
    await symlink(path.join(outside, "spike_echo.json"), path.join(dirs.recipes, "spike_echo.json"));
    await expect(loadRecipe(dirs.recipes, "spike_echo")).rejects.toMatchObject({ code: "invalid_recipe", message: "spike_echo.json is not a regular file" });
  });

  it("refuses a FIFO without blocking", async () => {
    execFileSync("mkfifo", [path.join(dirs.recipes, "spike_echo.json")]);
    await expect(loadRecipe(dirs.recipes, "spike_echo")).rejects.toMatchObject({ code: "invalid_recipe", message: "spike_echo.json is not a regular file" });
  });

  it("rejects a file whose recipe name differs from the file name", async () => {
    await writeRecipe(dirs.recipes, echoRecipe, "other_name.json");
    await expect(loadRecipe(dirs.recipes, "other_name")).rejects.toMatchObject({ code: "invalid_recipe" });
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
    expect((await stat(nestedDir)).mode & 0o777).toBe(0o700);

    const filePath = path.join(nestedDir, "spike_echo.json");
    expect((await stat(filePath)).mode & 0o777).toBe(0o600);
    expect(await readFile(filePath, "utf8")).toBe(JSON.stringify(saved, null, 2) + "\n");
    expect(await loadRecipe(nestedDir, "spike_echo")).toEqual(saved);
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

  it("refuses to overwrite a symlink target and leaves the target untouched", async () => {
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

  it("refuses to delete a symlink and leaves both symlink and target intact", async () => {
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

  it("pruneAutoRecipes skips symlinks cleanly without touching external symlink targets (S3)", async () => {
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
