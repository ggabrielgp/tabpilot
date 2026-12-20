import { spawn as nodeSpawn } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import path from "node:path";
import { redactSecrets } from "./safety.js";

/**
 * Local streaming CLI backends for zero-config subscription Brain execution (S3).
 *
 * Security invariants (Risk item 2):
 * - Always spawn with `shell: false`, `windowsHide: true`, `stdio: ["pipe", "pipe", "pipe"]`.
 * - Prompts are sent strictly over `stdin`, never in argv.
 * - `--model` and `--effort` are validated against a strict safe identifier regex and must not start with `-`.
 * - All surfaced errors redact secrets via `redactSecrets`.
 * - Child processes are cleanly torn down on abort, error, or close (SIGTERM -> SIGKILL fallback).
 */

export type CliBrainProvider = "agy-cli" | "claude-cli" | "codex-cli";

export interface CliMessage {
  role: "user" | "assistant";
  content: string;
}

export interface CliProviderConfig {
  provider: CliBrainProvider;
  model: string;
  cliModel?: string;
  effort?: string;
  bin?: string;
}

export interface CliStreamOptions {
  system: string;
  messages: CliMessage[];
  signal?: AbortSignal;
  env?: Record<string, string | undefined>;
  spawnFn?: SpawnFn;
}

export interface CliChildProcess {
  stdin: NodeJS.WritableStream & { end: (chunk?: string) => void; write: (chunk: string) => boolean; on?: (ev: string, fn: (...args: unknown[]) => void) => unknown };
  stdout: NodeJS.ReadableStream;
  stderr: NodeJS.ReadableStream;
  exitCode?: number | null;
  killed?: boolean;
  kill(signal?: NodeJS.Signals | number): boolean;
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  once(event: string, listener: (...args: unknown[]) => void): unknown;
  off?(event: string, listener: (...args: unknown[]) => void): unknown;
  removeListener?(event: string, listener: (...args: unknown[]) => void): unknown;
}

export type SpawnFn = (
  command: string,
  args: readonly string[],
  options: { shell: false; windowsHide: true; stdio: ["pipe", "pipe", "pipe"] },
) => CliChildProcess;

export const CLI_BIN_ENV: Record<CliBrainProvider, string> = {
  "agy-cli": "AGY_BIN",
  "claude-cli": "CLAUDE_BIN",
  "codex-cli": "CODEX_BIN",
};

export const CLI_DEFAULT_BIN: Record<CliBrainProvider, string> = {
  "agy-cli": "agy",
  "claude-cli": "claude",
  "codex-cli": "codex",
};

const SAFE_CLI_IDENTIFIER_RE = /^[A-Za-z0-9._:/-]+$/;
const KNOWN_PROVIDER_PREFIX_RE =
  /^(?:antigravity|claude-bridge|anthropic|openai-codex|openai|google|gemini|codex|agy|claude)\/(.+)$/i;
const MAX_STDERR_CHARS = 2000;
const SIGKILL_GRACE_MS = 500;

export function stripProviderPrefix(model: string): string {
  const trimmed = model.trim();
  const match = KNOWN_PROVIDER_PREFIX_RE.exec(trimmed);
  return match ? match[1]! : trimmed;
}

export function validateCliIdentifier(value: string, label: string): string {
  const trimmed = value.trim();
  if (!trimmed) {
    throw new Error(`Invalid CLI ${label}: value must not be empty.`);
  }
  if (trimmed.startsWith("-")) {
    throw new Error(`Invalid CLI ${label}: must not start with "-".`);
  }
  if (!SAFE_CLI_IDENTIFIER_RE.test(trimmed)) {
    throw new Error(`Invalid CLI ${label}: contains disallowed characters.`);
  }
  return trimmed;
}

export function normalizeCliModel(raw?: string): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const stripped = stripProviderPrefix(trimmed);
  return validateCliIdentifier(stripped, "model");
}

export function normalizeCliEffort(raw?: string): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const lower = trimmed.toLowerCase();
  if (lower === "off" || lower === "none") return undefined;
  return validateCliIdentifier(trimmed, "effort");
}

export function resolveCliBinary(
  provider: CliBrainProvider,
  env: Record<string, string | undefined> = process.env,
): string {
  const override = env[CLI_BIN_ENV[provider]]?.trim();
  return override || CLI_DEFAULT_BIN[provider];
}

const DEFAULT_AGY_MODELS_TIMEOUT_MS = 5_000;
const DEFAULT_AGY_MODELS_MAX_BYTES = 256 * 1024;
const DEFAULT_AGY_MODELS_CACHE_TTL_MS = 5 * 60 * 1000;
const AGY_EFFORT_SUFFIX_RE = /-(?:low|medium|high|xhigh)$/i;
const FAST_AGY_MODEL_PRIORITIES: readonly RegExp[] = [
  /helium/i,
  /hydrogen/i,
  /flash/i,
  /(?:^|[-_./:])(?:mini|lite|fast)(?=$|[-_./:\d])/i,
];

const agyModelsCache = new Map<string, { raw: string; expiresAt: number }>();

export interface DiscoverAgyModelsOptions {
  timeoutMs?: number;
  maxBytes?: number;
  cacheTtlMs?: number;
  now?: () => number;
  forceRefresh?: boolean;
}

/**
 * Parses `agy models` stdout (column-1 slugs), strips trailing reasoning effort
 * suffixes (`-low|-medium|-high|-xhigh`), validates each candidate with
 * `normalizeCliModel`, and returns the fastest available base slug by priority.
 */
export function pickFastestAgyModel(rawCatalog: string): string | undefined {
  if (!rawCatalog) return undefined;
  const seen = new Set<string>();
  const baseSlugs: string[] = [];

  for (const rawLine of rawCatalog.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const firstCol = /^(\S+)/.exec(trimmed)?.[1];
    if (!firstCol || firstCol.startsWith("-") || firstCol.endsWith(":")) continue;

    let validatedRaw: string;
    try {
      validatedRaw = normalizeCliModel(firstCol) ?? "";
    } catch {
      continue;
    }
    if (!validatedRaw) continue;

    const baseCandidate = validatedRaw.replace(AGY_EFFORT_SUFFIX_RE, "");
    let baseSlug: string;
    try {
      baseSlug = normalizeCliModel(baseCandidate) ?? "";
    } catch {
      continue;
    }
    if (!baseSlug || seen.has(baseSlug)) continue;
    seen.add(baseSlug);
    baseSlugs.push(baseSlug);
  }

  for (const pattern of FAST_AGY_MODEL_PRIORITIES) {
    const match = baseSlugs.find((slug) => pattern.test(slug));
    if (match) return match;
  }
  return undefined;
}

/**
 * Queries `<bin> models` without a shell, enforcing a 5s timeout and 256 KiB
 * stdout cap, with a 5-minute in-memory cache keyed by binary path.
 */
export function discoverAgyModels(
  bin: string,
  options?: DiscoverAgyModelsOptions,
): Promise<string> {
  const resolvedBin = bin.trim() || CLI_DEFAULT_BIN["agy-cli"];
  if (!resolvedBin || resolvedBin.includes("\0")) {
    return Promise.reject(new Error('Invalid binary path for CLI provider "agy-cli".'));
  }

  const now = options?.now ?? Date.now;
  const cacheTtlMs = options?.cacheTtlMs ?? DEFAULT_AGY_MODELS_CACHE_TTL_MS;
  if (!options?.forceRefresh && cacheTtlMs > 0) {
    const cached = agyModelsCache.get(resolvedBin);
    if (cached && cached.expiresAt > now()) {
      return Promise.resolve(cached.raw);
    }
  }

  const timeoutMs = options?.timeoutMs ?? DEFAULT_AGY_MODELS_TIMEOUT_MS;
  const maxBytes = options?.maxBytes ?? DEFAULT_AGY_MODELS_MAX_BYTES;

  return new Promise<string>((resolve, reject) => {
    let settled = false;
    let totalBytes = 0;
    let capped = false;
    const chunks: Buffer[] = [];

    const finish = (err: Error | null, raw?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) {
        reject(err);
      } else {
        const output = raw ?? "";
        if (cacheTtlMs > 0 && output.trim()) {
          agyModelsCache.set(resolvedBin, { raw: output, expiresAt: now() + cacheTtlMs });
        }
        resolve(output);
      }
    };

    const child = nodeSpawn(resolvedBin, ["models"], {
      shell: false,
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
    }) as unknown as CliChildProcess;

    const timer = setTimeout(() => {
      terminateChild(child);
      finish(new Error(`agy models timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref?.();

    child.stdout.on("data", (chunk: unknown) => {
      if (settled || capped) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
      const remaining = maxBytes - totalBytes;
      if (remaining <= 0) {
        capped = true;
        terminateChild(child);
        return;
      }
      if (buf.length > remaining) {
        chunks.push(buf.subarray(0, remaining));
        totalBytes += remaining;
        capped = true;
        terminateChild(child);
        return;
      }
      chunks.push(buf);
      totalBytes += buf.length;
    });

    child.on("error", (err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      finish(new Error(`agy models failed: ${msg}`));
    });

    child.once("close", (code: unknown) => {
      const output = Buffer.concat(chunks, totalBytes).toString("utf8");
      if (capped || code === 0) {
        finish(null, output);
      } else {
        finish(new Error(`agy models exited with code ${typeof code === "number" ? code : "unknown"}`));
      }
    });
  });
}

function isExecutableFile(candidate: string): boolean {
  try {
    const stat = statSync(candidate);
    if (!stat.isFile()) return false;
    if (process.platform === "win32") return true;
    accessSync(candidate, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Checks whether a CLI binary is resolvable via explicit path or `env.PATH`
 * without spawning a shell or subprocess.
 */
export function defaultHasBinary(
  bin: string,
  env: Record<string, string | undefined> = process.env,
): boolean {
  if (!bin || bin.includes("\0")) return false;
  if (path.isAbsolute(bin) || bin.includes("/") || bin.includes("\\")) {
    return isExecutableFile(bin);
  }
  const pathEnv = env.PATH ?? env.Path ?? "";
  if (!pathEnv) return false;
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  const exts =
    process.platform === "win32"
      ? (env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM").split(";").filter(Boolean)
      : [""];
  for (const dir of dirs) {
    if (process.platform === "win32" && path.extname(bin)) {
      if (isExecutableFile(path.join(dir, bin))) return true;
    }
    for (const ext of exts) {
      if (isExecutableFile(path.join(dir, `${bin}${ext}`))) return true;
    }
  }
  return false;
}

export function formatCombinedPrompt(system: string, messages: readonly CliMessage[]): string {
  const parts: string[] = [];
  if (system.trim()) parts.push(system.trim());
  for (const msg of messages) {
    if (msg.role === "assistant") {
      parts.push(`Assistant:\n${msg.content}`);
    } else {
      parts.push(msg.content);
    }
  }
  return parts.join("\n\n");
}

function defaultSpawn(
  command: string,
  args: readonly string[],
  options: { shell: false; windowsHide: true; stdio: ["pipe", "pipe", "pipe"] },
): CliChildProcess {
  return nodeSpawn(command, args, options) as unknown as CliChildProcess;
}

function removeChildListener(
  child: CliChildProcess,
  event: string,
  listener: (...args: unknown[]) => void,
): void {
  if (child.off) {
    child.off(event, listener);
  } else if (child.removeListener) {
    child.removeListener(event, listener);
  }
}

function terminateChild(child: CliChildProcess): void {
  if (child.exitCode !== null && child.exitCode !== undefined) return;
  try {
    child.kill("SIGTERM");
  } catch {
    return;
  }
  const timer = setTimeout(() => {
    if (child.exitCode !== null && child.exitCode !== undefined) return;
    try {
      child.kill("SIGKILL");
    } catch {
      // already exited
    }
  }, SIGKILL_GRACE_MS);
  timer.unref?.();

  const clear = () => {
    clearTimeout(timer);
    removeChildListener(child, "exit", clear);
    removeChildListener(child, "close", clear);
  };
  child.once("exit", clear);
  child.once("close", clear);
}

interface LineStreamReader {
  nextLine(signal?: AbortSignal): Promise<string | null>;
  getStderr(): string;
  getExitCode(): number | null;
  hasExited(): boolean;
  waitForExit(signal?: AbortSignal): Promise<number | null>;
  dispose(): void;
}

function attachLineReader(child: CliChildProcess): LineStreamReader {
  const queue: string[] = [];
  const waiters: Array<{
    resolve: (line: string | null) => void;
    reject: (err: Error) => void;
    cleanup?: () => void;
  }> = [];
  let buffer = "";
  let stderrBuf = "";
  let stdoutEnded = false;
  let exited = child.exitCode !== null && child.exitCode !== undefined;
  let exitCode: number | null = child.exitCode ?? null;
  let streamError: Error | null = null;
  const exitWaiters: Array<(code: number | null) => void> = [];

  const flushWaiters = () => {
    while (waiters.length > 0 && (queue.length > 0 || streamError || stdoutEnded)) {
      const waiter = waiters.shift()!;
      waiter.cleanup?.();
      if (queue.length > 0) {
        waiter.resolve(queue.shift()!);
      } else if (streamError) {
        waiter.reject(streamError);
      } else {
        waiter.resolve(null);
      }
    }
  };

  const onStdoutData = (chunk: unknown) => {
    const text = Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
    buffer += text;
    let nl = buffer.indexOf("\n");
    while (nl !== -1) {
      const line = buffer.slice(0, nl).replace(/\r$/, "");
      buffer = buffer.slice(nl + 1);
      if (line.length > 0) {
        queue.push(line);
      }
      nl = buffer.indexOf("\n");
    }
    flushWaiters();
  };

  const onStdoutEnd = () => {
    const tail = buffer.replace(/\r$/, "").trim();
    buffer = "";
    if (tail.length > 0) {
      queue.push(tail);
    }
    stdoutEnded = true;
    flushWaiters();
  };

  const onStderrData = (chunk: unknown) => {
    const text = Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
    stderrBuf = (stderrBuf + text).slice(-MAX_STDERR_CHARS);
  };

  const onError = (err: unknown) => {
    streamError = err instanceof Error ? err : new Error(String(err));
    stdoutEnded = true;
    flushWaiters();
  };

  const onExit = (code: unknown) => {
    exited = true;
    exitCode = typeof code === "number" ? code : null;
    while (exitWaiters.length > 0) {
      exitWaiters.shift()!(exitCode);
    }
  };

  const onClose = (code: unknown) => {
    if (!stdoutEnded) onStdoutEnd();
    if (!exited) onExit(code);
  };

  // Prevent unhandled EPIPE if the child dies while writing stdin.
  child.stdin.on?.("error", () => {});

  child.stdout.on("data", onStdoutData);
  child.stdout.once("end", onStdoutEnd);
  child.stderr.on("data", onStderrData);
  child.on("error", onError);
  child.once("exit", onExit);
  child.once("close", onClose);

  return {
    nextLine(signal?: AbortSignal): Promise<string | null> {
      if (signal?.aborted) return Promise.resolve(null);
      if (queue.length > 0) return Promise.resolve(queue.shift()!);
      if (streamError) return Promise.reject(streamError);
      if (stdoutEnded) return Promise.resolve(null);
      return new Promise<string | null>((resolve, reject) => {
        const waiter: {
          resolve: (line: string | null) => void;
          reject: (err: Error) => void;
          cleanup?: () => void;
        } = { resolve, reject };
        if (signal) {
          const onAbort = () => {
            const idx = waiters.indexOf(waiter);
            if (idx !== -1) waiters.splice(idx, 1);
            resolve(null);
          };
          waiter.cleanup = () => signal.removeEventListener("abort", onAbort);
          signal.addEventListener("abort", onAbort, { once: true });
        }
        waiters.push(waiter);
      });
    },
    getStderr: () => stderrBuf,
    getExitCode: () => exitCode,
    hasExited: () => exited,
    waitForExit(signal?: AbortSignal): Promise<number | null> {
      if (exited || signal?.aborted) return Promise.resolve(exitCode);
      return new Promise<number | null>((resolve) => {
        const done = (code: number | null) => {
          signal?.removeEventListener("abort", onAbort);
          resolve(code);
        };
        const onAbort = () => {
          const idx = exitWaiters.indexOf(done);
          if (idx !== -1) exitWaiters.splice(idx, 1);
          resolve(exitCode);
        };
        exitWaiters.push(done);
        signal?.addEventListener("abort", onAbort, { once: true });
      });
    },
    dispose(): void {
      stdoutEnded = true;
      flushWaiters();
      removeChildListener(child, "error", onError);
      removeChildListener(child, "exit", onExit);
      removeChildListener(child, "close", onClose);
      child.stdout.removeListener?.("data", onStdoutData);
      child.stdout.removeListener?.("end", onStdoutEnd);
      child.stderr.removeListener?.("data", onStderrData);
    },
  };
}

function safeJsonParse(line: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(line);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function validatedConfigArgs(config: CliProviderConfig): {
  bin: string;
  model?: string;
  effort?: string;
} {
  const bin = config.bin?.trim() || CLI_DEFAULT_BIN[config.provider];
  if (!bin || bin.includes("\0")) {
    throw new Error(`Invalid binary path for CLI provider "${config.provider}".`);
  }
  const model = config.cliModel !== undefined ? validateCliIdentifier(config.cliModel, "model") : undefined;
  const effort = config.effort !== undefined ? validateCliIdentifier(config.effort, "effort") : undefined;
  return { bin, model, effort };
}

function extractErrorDetail(obj: Record<string, unknown>, stderr: string): string {
  for (const candidate of [obj.error, obj.message, obj.result]) {
    if (typeof candidate === "string" && candidate.trim()) return candidate.trim();
    if (candidate && typeof candidate === "object" && typeof (candidate as { message?: unknown }).message === "string") {
      return (candidate as { message: string }).message.trim();
    }
  }
  return stderr.trim() || "unknown error";
}

export interface AgyCliSession {
  sendTurn(options: CliStreamOptions): AsyncGenerator<string>;
  close(): void;
}

/**
 * Persistent multi-turn `agy-cli` streaming session.
 * Reuses one warm process across turns of a single `runGoal` call, sending the
 * full system + prompt on a fresh process and only the latest user update on
 * subsequent turns. Respawns cleanly if the child exits between turns.
 */
export function createAgyCliSession(
  config: CliProviderConfig,
  init?: { env?: Record<string, string | undefined>; spawnFn?: SpawnFn },
): AgyCliSession {
  const baseEnv = init?.env ?? process.env;
  const defaultSpawnFn = init?.spawnFn ?? defaultSpawn;

  let child: CliChildProcess | undefined;
  let reader: LineStreamReader | undefined;
  let closed = false;
  let warm = false;

  const stopChild = () => {
    const activeChild = child;
    const activeReader = reader;
    child = undefined;
    reader = undefined;
    warm = false;
    activeReader?.dispose();
    if (activeChild) {
      try {
        activeChild.stdin.end();
      } catch {
        // ignore
      }
      terminateChild(activeChild);
    }
  };

  const ensureChild = (spawnFn: SpawnFn): { child: CliChildProcess; reader: LineStreamReader; fresh: boolean } => {
    if (child && reader && !reader.hasExited() && !child.killed) {
      return { child, reader, fresh: false };
    }
    stopChild();
    const { bin, model, effort } = validatedConfigArgs(config);
    const args: string[] = [
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--disable-slash-commands",
      ...(model ? ["--model", model] : []),
      ...(effort ? ["--effort", effort] : []),
    ];
    const spawned = spawnFn(bin, args, {
      shell: false,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const attached = attachLineReader(spawned);
    child = spawned;
    reader = attached;
    warm = false;
    return { child: spawned, reader: attached, fresh: true };
  };

  return {
    async *sendTurn(options: CliStreamOptions): AsyncGenerator<string> {
      if (closed) return;
      const env = options.env ?? baseEnv;
      const spawnFn = options.spawnFn ?? defaultSpawnFn;
      if (options.signal?.aborted) return;

      const active = ensureChild(spawnFn);
      const isFresh = active.fresh || !warm;
      const prompt = isFresh
        ? formatCombinedPrompt(options.system, options.messages)
        : (options.messages[options.messages.length - 1]?.content ?? "");
      warm = true;

      const onAbort = () => {
        stopChild();
      };
      options.signal?.addEventListener("abort", onAbort, { once: true });

      try {
        const payload = `${JSON.stringify({ event: "user", message: { role: "user", content: prompt } })}\n`;
        active.child.stdin.write(payload);

        let yieldedAny = false;
        while (!options.signal?.aborted && !closed) {
          let line: string | null;
          try {
            line = await active.reader.nextLine(options.signal);
          } catch (err) {
            if (options.signal?.aborted || closed) return;
            const msg = redactSecrets(err instanceof Error ? err.message : String(err), env);
            stopChild();
            throw new Error(`agy-cli stream failed: ${msg}`);
          }
          if (line === null) {
            if (options.signal?.aborted || closed) return;
            const code = await active.reader.waitForExit(options.signal);
            const stderr = redactSecrets(active.reader.getStderr().trim(), env);
            stopChild();
            if (code !== null && code !== 0) {
              throw new Error(`agy-cli exited with code ${code}${stderr ? `: ${stderr}` : ""}`);
            }
            return;
          }

          const parsed = safeJsonParse(line);
          if (!parsed) continue;

          if (parsed.event === "step_update") {
            const step = parsed.step_update;
            if (
              step &&
              typeof step === "object" &&
              (step as Record<string, unknown>).step_type === "agent_response" &&
              typeof (step as Record<string, unknown>).text_delta === "string"
            ) {
              const delta = (step as { text_delta: string }).text_delta;
              if (delta.length > 0) {
                yieldedAny = true;
                yield delta;
              }
            }
            continue;
          }

          if (parsed.event === "result") {
            const result = parsed.result;
            const resObj =
              result && typeof result === "object" && !Array.isArray(result)
                ? (result as Record<string, unknown>)
                : {};
            if (resObj.status === "ERROR") {
              const detail = extractErrorDetail(resObj, active.reader.getStderr());
              stopChild();
              throw new Error(`agy-cli error: ${redactSecrets(detail, env)}`);
            }
            if (resObj.status === "SUCCESS") {
              if (!yieldedAny && typeof resObj.response === "string" && resObj.response.length > 0) {
                yield resObj.response;
              }
              return;
            }
            return;
          }
        }
      } finally {
        options.signal?.removeEventListener("abort", onAbort);
      }
    },
    close(): void {
      if (closed) return;
      closed = true;
      stopChild();
    },
  };
}

export async function* streamAgyCli(
  config: CliProviderConfig,
  options: CliStreamOptions,
): AsyncGenerator<string> {
  const session = createAgyCliSession(config, { env: options.env, spawnFn: options.spawnFn });
  try {
    yield* session.sendTurn(options);
  } finally {
    session.close();
  }
}

export async function* streamClaudeCli(
  config: CliProviderConfig,
  options: CliStreamOptions,
): AsyncGenerator<string> {
  const env = options.env ?? process.env;
  if (options.signal?.aborted) return;

  const { bin, model, effort } = validatedConfigArgs(config);
  const args: string[] = [
    "-p",
    "--output-format",
    "stream-json",
    "--verbose",
    "--include-partial-messages",
    "--tools",
    "",
    "--permission-mode",
    "plan",
    "--no-session-persistence",
    "--disable-slash-commands",
    "--strict-mcp-config",
    "--mcp-config",
    '{"mcpServers":{}}',
    ...(model ? ["--model", model] : []),
    ...(effort ? ["--effort", effort] : []),
  ];

  const spawnFn = options.spawnFn ?? defaultSpawn;
  const child = spawnFn(bin, args, {
    shell: false,
    windowsHide: true,
    stdio: ["pipe", "pipe", "pipe"],
  });
  const reader = attachLineReader(child);

  const onAbort = () => {
    terminateChild(child);
  };
  options.signal?.addEventListener("abort", onAbort, { once: true });

  let sawResultError = false;

  try {
    child.stdin.write(formatCombinedPrompt(options.system, options.messages));
    child.stdin.end();

    let yieldedAny = false;
    while (!options.signal?.aborted) {
      let line: string | null;
      try {
        line = await reader.nextLine(options.signal);
      } catch (err) {
        if (options.signal?.aborted) return;
        const msg = redactSecrets(err instanceof Error ? err.message : String(err), env);
        throw new Error(`claude-cli stream failed: ${msg}`);
      }
      if (line === null) break;

      const parsed = safeJsonParse(line);
      if (!parsed) continue;

      if (parsed.type === "stream_event") {
        const event = parsed.event;
        if (event && typeof event === "object") {
          const evObj = event as Record<string, unknown>;
          const delta = evObj.delta;
          if (
            evObj.type === "content_block_delta" &&
            delta &&
            typeof delta === "object" &&
            (delta as Record<string, unknown>).type === "text_delta" &&
            typeof (delta as Record<string, unknown>).text === "string"
          ) {
            const text = (delta as { text: string }).text;
            if (text.length > 0) {
              yieldedAny = true;
              yield text;
            }
          }
        }
        continue;
      }

      if (parsed.type === "result") {
        if (parsed.is_error) {
          sawResultError = true;
          const detail = extractErrorDetail(parsed, reader.getStderr());
          throw new Error(`claude-cli error: ${redactSecrets(detail, env)}`);
        }
        if (!yieldedAny && typeof parsed.result === "string" && parsed.result.length > 0) {
          yieldedAny = true;
          yield parsed.result;
        }
      }
    }

    if (!options.signal?.aborted && !sawResultError) {
      const code = await reader.waitForExit(options.signal);
      if (code !== null && code !== 0) {
        const stderr = redactSecrets(reader.getStderr().trim(), env);
        throw new Error(`claude-cli exited with code ${code}${stderr ? `: ${stderr}` : ""}`);
      }
    }
  } finally {
    options.signal?.removeEventListener("abort", onAbort);
    reader.dispose();
    terminateChild(child);
  }
}

function extractCodexText(parsed: Record<string, unknown>): { text?: string; isDelta?: boolean } {
  const type = typeof parsed.type === "string" ? parsed.type : "";

  if (
    type === "item.agent_message.delta" ||
    type === "agent_message.delta" ||
    type === "agent_message_delta" ||
    type === "response.output_text.delta" ||
    type === "item.delta"
  ) {
    if (typeof parsed.delta === "string" && parsed.delta.length > 0) {
      return { text: parsed.delta, isDelta: true };
    }
    if (
      parsed.delta &&
      typeof parsed.delta === "object" &&
      typeof (parsed.delta as { text?: unknown }).text === "string" &&
      (parsed.delta as { text: string }).text.length > 0
    ) {
      return { text: (parsed.delta as { text: string }).text, isDelta: true };
    }
  }

  if (type === "item.updated" && parsed.item && typeof parsed.item === "object") {
    const item = parsed.item as Record<string, unknown>;
    if (item.type === "agent_message" && typeof parsed.delta === "string" && parsed.delta.length > 0) {
      return { text: parsed.delta, isDelta: true };
    }
  }

  if (type === "item.completed" && parsed.item && typeof parsed.item === "object") {
    const item = parsed.item as Record<string, unknown>;
    if (item.type === "agent_message" && typeof item.text === "string" && item.text.length > 0) {
      return { text: item.text, isDelta: false };
    }
  }

  if (type === "agent_message" && typeof parsed.text === "string" && parsed.text.length > 0) {
    return { text: parsed.text, isDelta: false };
  }

  if (type === "message" && parsed.role === "assistant" && typeof parsed.content === "string" && parsed.content.length > 0) {
    return { text: parsed.content, isDelta: false };
  }

  return {};
}

export async function* streamCodexCli(
  config: CliProviderConfig,
  options: CliStreamOptions,
): AsyncGenerator<string> {
  const env = options.env ?? process.env;
  if (options.signal?.aborted) return;

  const { bin, model } = validatedConfigArgs(config);
  const args: string[] = [
    "exec",
    "--json",
    ...(model ? ["--model", model] : []),
    "-",
  ];

  const spawnFn = options.spawnFn ?? defaultSpawn;
  const child = spawnFn(bin, args, {
    shell: false,
    windowsHide: true,
    stdio: ["pipe", "pipe", "pipe"],
  });
  const reader = attachLineReader(child);

  const onAbort = () => {
    terminateChild(child);
  };
  options.signal?.addEventListener("abort", onAbort, { once: true });

  let sawResultError = false;

  try {
    child.stdin.write(formatCombinedPrompt(options.system, options.messages));
    child.stdin.end();

    let yieldedDelta = false;
    while (!options.signal?.aborted) {
      let line: string | null;
      try {
        line = await reader.nextLine(options.signal);
      } catch (err) {
        if (options.signal?.aborted) return;
        const msg = redactSecrets(err instanceof Error ? err.message : String(err), env);
        throw new Error(`codex-cli stream failed: ${msg}`);
      }
      if (line === null) break;

      const parsed = safeJsonParse(line);
      if (!parsed) continue;

      if (parsed.type === "error" || parsed.type === "turn.failed") {
        sawResultError = true;
        const detail = extractErrorDetail(parsed, reader.getStderr());
        throw new Error(`codex-cli error: ${redactSecrets(detail, env)}`);
      }

      const extracted = extractCodexText(parsed);
      if (extracted.text) {
        if (extracted.isDelta) {
          yieldedDelta = true;
          yield extracted.text;
        } else if (!yieldedDelta) {
          yield extracted.text;
        }
      }
    }

    if (!options.signal?.aborted && !sawResultError) {
      const code = await reader.waitForExit(options.signal);
      if (code !== null && code !== 0) {
        const stderr = redactSecrets(reader.getStderr().trim(), env);
        throw new Error(`codex-cli exited with code ${code}${stderr ? `: ${stderr}` : ""}`);
      }
    }
  } finally {
    options.signal?.removeEventListener("abort", onAbort);
    reader.dispose();
    terminateChild(child);
  }
}
