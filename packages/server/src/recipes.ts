import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, rename, unlink, type FileHandle } from "node:fs/promises";
import path from "node:path";
import { RecipeSchema, TOOL_NAME_PATTERN, type Recipe } from "@tabpilot/shared";
import { recipesDir } from "./paths.js";

/** Maximum number of auto-learned workflows kept in the JIT cache (LRU eviction). */
export const MAX_AUTO_RECIPES = 20;
/** Cold TTL for auto-learned workflows that were never reused (14 days). */
export const COLD_AUTO_TTL_MS = 14 * 24 * 60 * 60 * 1000;
/** Consecutive execution failures before an auto-learned workflow is auto-pruned. */
export const MAX_CONSECUTIVE_FAILS = 2;

/** A path that is a symlink or not a regular file (directory, FIFO, device...). */
export class NotRegularFileError extends Error {
  override name = "NotRegularFileError";
}

/** `O_NOFOLLOW` where it exists; it is undefined on Windows (Node exposes no such constant there). */
export const NOFOLLOW_FLAG: number = constants.O_NOFOLLOW ?? 0;

/**
 * Opens `file` read-only, refusing symlinks and anything but a regular file.
 * ENOENT (and other errors) propagate unchanged; a symlink or non-regular file rejects with
 * `NotRegularFileError`.
 *
 * POSIX: `O_NOFOLLOW` refuses symlinks atomically and `O_NONBLOCK` keeps a FIFO from hanging the open.
 * Windows has neither flag (and no meaningful mode bits), so it uses `lstat` before and after the
 * open: refuse symlinks/junctions and non-files up front, then confirm the opened handle is the same
 * regular file, which closes the swap window between check and open.
 */
export async function openRegularFile(file: string, platform: NodeJS.Platform = process.platform): Promise<FileHandle> {
  if (platform !== "win32") {
    let handle: FileHandle;
    try {
      handle = await open(file, constants.O_RDONLY | NOFOLLOW_FLAG | constants.O_NONBLOCK);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ELOOP") throw new NotRegularFileError(`${file} is not a regular file`);
      throw error;
    }
    try {
      if (!(await handle.stat()).isFile()) throw new NotRegularFileError(`${file} is not a regular file`);
    } catch (error) {
      await handle.close().catch(() => {});
      throw error;
    }
    return handle;
  }

  const before = await lstat(file, { bigint: true });
  if (before.isSymbolicLink() || !before.isFile()) throw new NotRegularFileError(`${file} is not a regular file`);
  const handle = await open(file, constants.O_RDONLY);
  try {
    const after = await handle.stat({ bigint: true });
    if (!after.isFile() || after.ino !== before.ino || after.dev !== before.dev) {
      throw new NotRegularFileError(`${file} is not a regular file`);
    }
  } catch (error) {
    await handle.close().catch(() => {});
    throw error;
  }
  return handle;
}

export class RecipeLoadError extends Error {
  override name = "RecipeLoadError";
  constructor(
    readonly code: "recipe_not_found" | "invalid_recipe" | "invalid_request",
    message: string,
  ) {
    super(message);
  }
}

function parseRecipe(text: string, expectedName: string, file: string): Recipe {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new RecipeLoadError("invalid_recipe", `${file} is not valid JSON`);
  }
  const result = RecipeSchema.safeParse(json);
  if (!result.success) {
    const details = result.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ");
    throw new RecipeLoadError("invalid_recipe", `${file} is not a valid recipe: ${details}`);
  }
  if (result.data.name !== expectedName) {
    throw new RecipeLoadError("invalid_recipe", `${file} declares name "${result.data.name}", expected "${expectedName}"`);
  }
  return result.data;
}

/**
 * Loads `<dir>/<name>.json`. The name must be a valid tool name, which also
 * rules out path traversal (no "/", "." or "..").
 */
export async function loadRecipe(dir: string, name: string): Promise<Recipe> {
  if (!TOOL_NAME_PATTERN.test(name)) {
    throw new RecipeLoadError("recipe_not_found", `no recipe named ${JSON.stringify(name)}`);
  }
  const file = `${name}.json`;
  let handle;
  try {
    handle = await openRegularFile(path.join(dir, file));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new RecipeLoadError("recipe_not_found", `no recipe named "${name}"`);
    if (error instanceof NotRegularFileError) throw new RecipeLoadError("invalid_recipe", `${file} is not a regular file`);
    throw error;
  }
  try {
    return parseRecipe(await handle.readFile("utf8"), name, file);
  } finally {
    await handle.close();
  }
}

/** Every valid recipe in `dir`, sorted by name; invalid files are reported through `warn`. */
export async function listRecipes(dir: string, warn: (message: string) => void = () => {}): Promise<Recipe[]> {
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const recipes: Recipe[] = [];
  for (const file of entries.filter((f) => f.endsWith(".json")).sort()) {
    try {
      recipes.push(await loadRecipe(dir, file.slice(0, -".json".length)));
    } catch (error) {
      warn(`skipping ${file}: ${(error as Error).message}`);
    }
  }
  return recipes.sort((a, b) => a.name.localeCompare(b.name));
}

function resolveRecipePath(dir: string, name: string, errorCode: "invalid_recipe" | "invalid_request") {
  if (!TOOL_NAME_PATTERN.test(name)) {
    throw new RecipeLoadError(errorCode, `invalid recipe name ${JSON.stringify(name)}`);
  }
  const resolvedDir = path.resolve(dir);
  const file = `${name}.json`;
  const targetPath = path.resolve(resolvedDir, file);
  if (path.dirname(targetPath) !== resolvedDir) {
    throw new RecipeLoadError(errorCode, `recipe path escapes recipes directory`);
  }
  return { resolvedDir, file, targetPath };
}

/**
 * Validates `raw` against `RecipeSchema` and writes `<dir>/<name>.json`
 * atomically via a unique temp file (`0600`) + `rename`. Refuses symlinks and
 * non-regular files at the target path.
 */
export async function saveRecipe(raw: unknown, dir = recipesDir()): Promise<Recipe> {
  const result = RecipeSchema.safeParse(raw);
  if (!result.success) {
    const details = result.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ");
    throw new RecipeLoadError("invalid_recipe", `invalid recipe: ${details}`);
  }
  const recipe = result.data;
  const { resolvedDir, file, targetPath } = resolveRecipePath(dir, recipe.name, "invalid_recipe");

  await mkdir(resolvedDir, { recursive: true, mode: 0o700 });

  try {
    const existing = await lstat(targetPath);
    if (existing.isSymbolicLink() || !existing.isFile()) {
      throw new RecipeLoadError("invalid_recipe", `${file} is not a regular file`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  const tempPath = path.join(resolvedDir, `.${recipe.name}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`);
  const payload = `${JSON.stringify(recipe, null, 2)}\n`;
  const handle = await open(
    tempPath,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW_FLAG,
    0o600,
  );
  let closed = false;
  try {
    await handle.writeFile(payload, "utf8");
    await handle.close();
    closed = true;
    await rename(tempPath, targetPath);
  } catch (error) {
    if (!closed) await handle.close().catch(() => {});
    await unlink(tempPath).catch(() => {});
    throw error;
  }
  return recipe;
}

/**
 * Deletes `<dir>/<name>.json`. Returns `false` if missing, `true` if deleted.
 * Refuses invalid tool names, symlinks and non-regular files.
 */
export async function deleteRecipe(name: string, dir = recipesDir()): Promise<boolean> {
  const { file, targetPath } = resolveRecipePath(dir, name, "invalid_request");

  let existing;
  try {
    existing = await lstat(targetPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
  if (existing.isSymbolicLink() || !existing.isFile()) {
    throw new RecipeLoadError("invalid_request", `${file} is not a regular file`);
  }
  try {
    await unlink(targetPath);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

export interface PruneAutoOptions {
  now?: number;
  maxAuto?: number;
  coldTtlMs?: number;
  maxFails?: number;
  warn?: (message: string) => void;
}

function recencyTimestamp(recipe: Recipe): number {
  const raw = recipe.meta?.lastUsedAt ?? recipe.meta?.createdAt;
  if (!raw) return 0;
  const ts = Date.parse(raw);
  return Number.isFinite(ts) ? ts : 0;
}

/**
 * Maintains the JIT auto-learned workflow cache:
 * 1. Prunes `source: "auto"` recipes with `failCount >= maxFails`.
 * 2. Prunes cold unused `source: "auto"` recipes (`useCount === 0`) older than `coldTtlMs`.
 * 3. Enforces an LRU cap (`maxAuto`) on remaining `source: "auto"` recipes, evicting oldest first.
 * Manual recipes (and legacy recipes without `meta`) are never auto-evicted.
 */
export async function pruneAutoRecipes(
  dir = recipesDir(),
  options: PruneAutoOptions = {},
): Promise<{ pruned: string[] }> {
  const now = options.now ?? Date.now();
  const maxAuto = options.maxAuto ?? MAX_AUTO_RECIPES;
  const coldTtlMs = options.coldTtlMs ?? COLD_AUTO_TTL_MS;
  const maxFails = options.maxFails ?? MAX_CONSECUTIVE_FAILS;

  const all = await listRecipes(dir, options.warn);
  const auto = all.filter((r) => r.meta?.source === "auto");
  if (auto.length === 0) return { pruned: [] };

  const toDelete = new Set<string>();
  const survivors: Recipe[] = [];

  for (const recipe of auto) {
    const meta = recipe.meta!;
    if (meta.failCount >= maxFails) {
      toDelete.add(recipe.name);
      continue;
    }
    if (meta.useCount === 0 && meta.createdAt) {
      const createdTs = Date.parse(meta.createdAt);
      if (Number.isFinite(createdTs) && now - createdTs >= coldTtlMs) {
        toDelete.add(recipe.name);
        continue;
      }
    }
    survivors.push(recipe);
  }

  if (survivors.length > maxAuto) {
    survivors.sort((a, b) => {
      const diff = recencyTimestamp(a) - recencyTimestamp(b);
      return diff !== 0 ? diff : a.name.localeCompare(b.name);
    });
    const excess = survivors.length - maxAuto;
    for (let i = 0; i < excess; i++) {
      toDelete.add(survivors[i]!.name);
    }
  }

  const pruned: string[] = [];
  for (const name of [...toDelete].sort()) {
    try {
      const deleted = await deleteRecipe(name, dir);
      if (deleted) pruned.push(name);
    } catch (error) {
      options.warn?.(`could not prune ${name}: ${(error as Error).message}`);
    }
  }
  return { pruned };
}

/** Increments `useCount`, updates `lastUsedAt`, and resets `failCount` after a successful replay. */
export async function recordRecipeSuccess(
  dir: string,
  name: string,
  nowIso: string = new Date().toISOString(),
): Promise<Recipe | null> {
  let existing: Recipe;
  try {
    existing = await loadRecipe(dir, name);
  } catch {
    return null;
  }
  const prev = existing.meta;
  const updated: Recipe = {
    ...existing,
    meta: {
      source: prev?.source ?? "manual",
      ...(prev?.createdAt ? { createdAt: prev.createdAt } : {}),
      lastUsedAt: nowIso,
      useCount: (prev?.useCount ?? 0) + 1,
      failCount: 0,
    },
  };
  return saveRecipe(updated, dir);
}

/**
 * Increments `failCount` after a replay failure (`step_failed` / `domain_mismatch`).
 * Automatically prunes `source: "auto"` recipes once `failCount >= maxFails`.
 * Manual recipes are recorded but never auto-pruned.
 */
export async function recordRecipeFailure(
  dir: string,
  name: string,
  nowIso: string = new Date().toISOString(),
  maxFails: number = MAX_CONSECUTIVE_FAILS,
): Promise<{ pruned: boolean; failCount: number }> {
  let existing: Recipe;
  try {
    existing = await loadRecipe(dir, name);
  } catch {
    return { pruned: false, failCount: 0 };
  }
  const prev = existing.meta;
  const source = prev?.source ?? "manual";
  const failCount = (prev?.failCount ?? 0) + 1;

  if (source === "auto" && failCount >= maxFails) {
    const deleted = await deleteRecipe(name, dir).catch(() => false);
    return { pruned: deleted, failCount };
  }

  const updated: Recipe = {
    ...existing,
    meta: {
      source,
      ...(prev?.createdAt ? { createdAt: prev.createdAt } : {}),
      lastUsedAt: nowIso,
      useCount: prev?.useCount ?? 0,
      failCount,
    },
  };
  await saveRecipe(updated, dir);
  return { pruned: false, failCount };
}
