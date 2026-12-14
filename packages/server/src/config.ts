import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, rename, unlink } from "node:fs/promises";
import path from "node:path";
import { UserConfigSchema, type UserConfig } from "@tabpilot/shared";
import { dataHome } from "./paths.js";
import { NOFOLLOW_FLAG, NotRegularFileError, openRegularFile } from "./recipes.js";

type Env = Record<string, string | undefined>;

const DEFAULT_CONFIG: UserConfig = UserConfigSchema.parse({});

export class ConfigError extends Error {
  override name = "ConfigError";
  constructor(
    readonly code: "invalid_request",
    message: string,
  ) {
    super(message);
  }
}

/**
 * `<dataHome>/tabpilot/config.json`: `%LOCALAPPDATA%\tabpilot\config.json` on Windows,
 * `$XDG_DATA_HOME/tabpilot/config.json` or `~/.local/share/tabpilot/config.json` elsewhere.
 */
export function defaultConfigPath(env: Env = process.env, platform: NodeJS.Platform = process.platform): string {
  const p = platform === "win32" ? path.win32 : path.posix;
  return p.join(dataHome(env, platform), "tabpilot", "config.json");
}

/**
 * Loads and validates `<dataDir>/tabpilot/config.json` without following symlinks.
 * Returns default config when the file is missing, not a regular file, or invalid.
 */
export async function loadConfig(configPath = defaultConfigPath()): Promise<UserConfig> {
  let handle;
  try {
    handle = await openRegularFile(configPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" || error instanceof NotRegularFileError) return { ...DEFAULT_CONFIG };
    throw error;
  }
  try {
    const text = await handle.readFile("utf8");
    const parsed = UserConfigSchema.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : { ...DEFAULT_CONFIG };
  } catch {
    return { ...DEFAULT_CONFIG };
  } finally {
    await handle.close();
  }
}

/**
 * Validates `raw` with `UserConfigSchema` and writes `configPath` atomically
 * via a unique temp file (`0600`) + `rename`. Refuses symlinks and non-regular
 * files at the target path.
 */
export async function saveConfig(raw: unknown, configPath = defaultConfigPath()): Promise<UserConfig> {
  const parsed = UserConfigSchema.safeParse(raw);
  if (!parsed.success) {
    const details = parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ");
    throw new ConfigError("invalid_request", `invalid config: ${details}`);
  }
  const config = parsed.data;
  const targetPath = path.resolve(configPath);
  const resolvedDir = path.dirname(targetPath);

  await mkdir(resolvedDir, { recursive: true, mode: 0o700 });

  try {
    const existing = await lstat(targetPath);
    if (existing.isSymbolicLink() || !existing.isFile()) {
      throw new ConfigError("invalid_request", `${path.basename(targetPath)} is not a regular file`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  const tempPath = path.join(resolvedDir, `.config.${process.pid}.${randomBytes(8).toString("hex")}.tmp`);
  const payload = `${JSON.stringify(config, null, 2)}\n`;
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
  return config;
}
