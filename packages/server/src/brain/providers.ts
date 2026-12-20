import { httpUrlProblem, type BrainProvider, type ResolvedBrainProvider } from "@tabpilot/shared";
import {
  CLI_DEFAULT_BIN,
  defaultHasBinary,
  discoverAgyModels,
  normalizeCliEffort,
  normalizeCliModel,
  pickFastestAgyModel,
  resolveCliBinary,
  streamAgyCli,
  streamClaudeCli,
  streamCodexCli,
  type CliBrainProvider,
  type SpawnFn,
} from "./cli-providers.js";
import { redactSecrets } from "./safety.js";

/**
 * Brain provider resolution and streaming dispatch:
 * 1. Explicit provider/model overrides (`input.provider`, `TABPILOT_BRAIN_PROVIDER`).
 * 2. Active host agent env & MCP `clientInfo` inheritance (Pi, Claude Code, Antigravity, Codex).
 * 3. MCP Sampling (`mcp-sampling`) when the client advertises `capabilities.sampling`.
 * 4. Auto-detected local CLI on PATH (`agy` -> `claude` -> `codex`).
 * 5. Pure-fetch API-key SSE fallback (`GEMINI_API_KEY` -> `OPENAI_API_KEY` -> `ANTHROPIC_API_KEY`).
 */

export type ApiBrainProvider = "gemini" | "openai" | "anthropic";

export interface BrainClientInfo {
  name?: string;
  version?: string;
}

export interface BrainProviderConfig {
  provider: ResolvedBrainProvider;
  model: string;
  cliModel?: string;
  effort?: string;
  bin?: string;
  apiKey?: string;
  baseUrl?: string;
  fallbackConfig?: BrainProviderConfig;
}

export interface BrainMessage {
  role: "user" | "assistant";
  content: string;
}

export interface McpSamplingRequest {
  systemPrompt: string;
  messages: BrainMessage[];
  maxTokens: number;
  modelHint?: string;
  signal?: AbortSignal;
}

export type McpSamplingFn = (request: McpSamplingRequest) => Promise<string>;

export interface ResolveBrainProviderOptions {
  provider?: BrainProvider;
  model?: string;
  effort?: string;
  env?: Record<string, string | undefined>;
  clientInfo?: BrainClientInfo;
  hasMcpSampling?: boolean;
  hasBinary?: (bin: string) => boolean;
}

export interface ResolveBrainProviderForGoalOptions extends ResolveBrainProviderOptions {
  /** Injectable `agy models` catalog loader for deterministic tests. */
  listAgyModels?: () => Promise<string>;
  /** Skip live `agy models` subprocess discovery when `listAgyModels` is absent (for hermetic tests). */
  skipLiveModelDiscovery?: boolean;
}

export interface StreamCompletionOptions {
  system: string;
  messages: BrainMessage[];
  signal?: AbortSignal;
  fetchFn?: typeof fetch;
  env?: Record<string, string | undefined>;
  mcpSampling?: McpSamplingFn;
  spawnFn?: SpawnFn;
}

const DEFAULT_MODELS: Record<ApiBrainProvider, string> = {
  gemini: "gemini-2.5-flash",
  openai: "gpt-4o-mini",
  anthropic: "claude-3-5-haiku-latest",
};

const DEFAULT_BASE_URLS: Record<ApiBrainProvider, string> = {
  gemini: "https://generativelanguage.googleapis.com/v1beta",
  openai: "https://api.openai.com/v1",
  anthropic: "https://api.anthropic.com/v1",
};

const ENV_KEY_BY_PROVIDER: Record<ApiBrainProvider, string> = {
  gemini: "GEMINI_API_KEY",
  openai: "OPENAI_API_KEY",
  anthropic: "ANTHROPIC_API_KEY",
};

function isApiProvider(value: string): value is ApiBrainProvider {
  return value === "gemini" || value === "openai" || value === "anthropic";
}

function isCliProvider(value: string): value is CliBrainProvider {
  return value === "agy-cli" || value === "claude-cli" || value === "codex-cli";
}

function isResolvedProvider(value: string): value is ResolvedBrainProvider {
  return isCliProvider(value) || value === "mcp-sampling" || isApiProvider(value);
}

function buildApiConfig(
  provider: ApiBrainProvider,
  model: string | undefined,
  env: Record<string, string | undefined>,
): BrainProviderConfig {
  const keyVar = ENV_KEY_BY_PROVIDER[provider];
  const apiKey = env[keyVar]?.trim();
  if (!apiKey) {
    throw new Error(`Brain provider "${provider}" requires ${keyVar} to be set in the environment.`);
  }

  let baseUrl = DEFAULT_BASE_URLS[provider];
  if (provider === "openai" && env.TABPILOT_BRAIN_BASE_URL?.trim()) {
    const candidate = env.TABPILOT_BRAIN_BASE_URL.trim().replace(/\/+$/, "");
    const problem = httpUrlProblem(candidate);
    if (problem) {
      throw new Error(`Invalid TABPILOT_BRAIN_BASE_URL: ${problem}`);
    }
    baseUrl = candidate;
  }

  return {
    provider,
    model: model?.trim() || DEFAULT_MODELS[provider],
    apiKey,
    baseUrl,
  };
}

function buildCliConfig(
  provider: CliBrainProvider,
  rawModel: string | undefined,
  rawEffort: string | undefined,
  env: Record<string, string | undefined>,
  options?: { fallbackInvalidModel?: boolean },
): BrainProviderConfig {
  let cliModel: string | undefined;
  try {
    cliModel = normalizeCliModel(rawModel);
  } catch (err) {
    if (!options?.fallbackInvalidModel) throw err;
    cliModel = undefined;
  }
  const effort = provider === "codex-cli" ? undefined : normalizeCliEffort(rawEffort);
  const bin = resolveCliBinary(provider, env);
  return {
    provider,
    model: cliModel ?? "default",
    ...(cliModel !== undefined ? { cliModel } : {}),
    ...(effort !== undefined ? { effort } : {}),
    bin,
  };
}

export function resolveBrainProvider(options?: ResolveBrainProviderOptions): BrainProviderConfig {
  const env = options?.env ?? process.env;
  const hasBinary = options?.hasBinary ?? ((bin: string) => defaultHasBinary(bin, env));
  const hasCli = (provider: CliBrainProvider): boolean => hasBinary(resolveCliBinary(provider, env));
  const explicitModel = options?.model?.trim() || env.TABPILOT_BRAIN_MODEL?.trim() || undefined;
  const explicitEffort = options?.effort?.trim() || undefined;
  const clientName = options?.clientInfo?.name?.trim() || "";

  const explicitProviderRaw = (options?.provider ?? env.TABPILOT_BRAIN_PROVIDER?.trim().toLowerCase()) || undefined;

  // 1. Explicit provider override (unless "auto")
  if (explicitProviderRaw && explicitProviderRaw !== "auto") {
    if (!isResolvedProvider(explicitProviderRaw)) {
      throw new Error(
        `Invalid Brain provider "${explicitProviderRaw}". Supported providers: auto, agy-cli, claude-cli, codex-cli, mcp-sampling, gemini, openai, anthropic.`,
      );
    }
    if (isCliProvider(explicitProviderRaw)) {
      if (!hasCli(explicitProviderRaw)) {
        const bin = resolveCliBinary(explicitProviderRaw, env);
        throw new Error(`Brain provider "${explicitProviderRaw}" requires "${bin}" CLI to be installed and on PATH.`);
      }
      return buildCliConfig(explicitProviderRaw, explicitModel, explicitEffort, env);
    }
    if (explicitProviderRaw === "mcp-sampling") {
      if (!options?.hasMcpSampling) {
        throw new Error(
          'Brain provider "mcp-sampling" requires an MCP client that advertises capabilities.sampling.',
        );
      }
      return {
        provider: "mcp-sampling",
        model: explicitModel || "host-default",
      };
    }
    return buildApiConfig(explicitProviderRaw, explicitModel, env);
  }

  // 2. Host agent env & MCP clientInfo inheritance
  const inheritedCliOpts = { fallbackInvalidModel: !explicitModel };
  const piProvider = env.PI_PROVIDER?.trim().toLowerCase();
  if (piProvider) {
    const piModel = explicitModel || env.PI_MODEL?.trim() || undefined;
    const piEffort = explicitEffort ?? env.PI_REASONING_LEVEL;

    if (piProvider === "antigravity" && hasCli("agy-cli")) {
      return buildCliConfig("agy-cli", piModel, piEffort, env, inheritedCliOpts);
    }
    if (piProvider === "claude-bridge" && hasCli("claude-cli")) {
      return buildCliConfig("claude-cli", piModel, piEffort, env, inheritedCliOpts);
    }
    if (piProvider === "anthropic") {
      if (env.ANTHROPIC_API_KEY?.trim()) return buildApiConfig("anthropic", piModel, env);
      if (hasCli("claude-cli")) return buildCliConfig("claude-cli", piModel, piEffort, env, inheritedCliOpts);
    }
    if (piProvider === "openai-codex" && hasCli("codex-cli")) {
      return buildCliConfig("codex-cli", piModel, undefined, env, inheritedCliOpts);
    }
    if (piProvider === "google" || piProvider === "gemini") {
      if (env.GEMINI_API_KEY?.trim()) return buildApiConfig("gemini", piModel, env);
      if (hasCli("agy-cli")) return buildCliConfig("agy-cli", piModel, piEffort, env, inheritedCliOpts);
    }
    if (piProvider === "openai" && env.OPENAI_API_KEY?.trim()) {
      return buildApiConfig("openai", piModel, env);
    }
  }

  // Claude Code host
  if (
    (env.CLAUDECODE?.trim() ||
      env.CLAUDE_CODE_ENTRYPOINT?.trim() ||
      env.ANTHROPIC_MODEL?.trim() ||
      /claude/i.test(clientName)) &&
    hasCli("claude-cli")
  ) {
    return buildCliConfig("claude-cli", explicitModel || env.ANTHROPIC_MODEL?.trim(), explicitEffort, env, inheritedCliOpts);
  }

  // Antigravity host
  if (
    (env.AGY_MODEL?.trim() || env.AGY_SESSION_ID?.trim() || /antigravity|\bagy\b/i.test(clientName)) &&
    hasCli("agy-cli")
  ) {
    return buildCliConfig("agy-cli", explicitModel || env.AGY_MODEL?.trim(), explicitEffort, env, inheritedCliOpts);
  }

  // Codex host
  if ((env.CODEX_MODEL?.trim() || /codex/i.test(clientName)) && hasCli("codex-cli")) {
    return buildCliConfig("codex-cli", explicitModel || env.CODEX_MODEL?.trim(), undefined, env, inheritedCliOpts);
  }

  // 3. MCP Sampling fallback
  if (options?.hasMcpSampling) {
    return {
      provider: "mcp-sampling",
      model: explicitModel || env.PI_MODEL?.trim() || "host-default",
    };
  }

  // 4. Auto-detected local CLI on PATH: agy -> claude -> codex
  if (hasCli("agy-cli")) {
    return buildCliConfig("agy-cli", explicitModel || env.AGY_MODEL?.trim(), explicitEffort, env, inheritedCliOpts);
  }
  if (hasCli("claude-cli")) {
    return buildCliConfig("claude-cli", explicitModel || env.ANTHROPIC_MODEL?.trim(), explicitEffort, env, inheritedCliOpts);
  }
  if (hasCli("codex-cli")) {
    return buildCliConfig("codex-cli", explicitModel || env.CODEX_MODEL?.trim(), undefined, env, inheritedCliOpts);
  }

  // 5. Existing API-key SSE fallback: GEMINI -> OPENAI -> ANTHROPIC
  if (env.GEMINI_API_KEY?.trim()) return buildApiConfig("gemini", explicitModel, env);
  if (env.OPENAI_API_KEY?.trim()) return buildApiConfig("openai", explicitModel, env);
  if (env.ANTHROPIC_API_KEY?.trim()) return buildApiConfig("anthropic", explicitModel, env);

  throw new Error(
    "No Brain backend available. Install/authenticate agy, claude, or codex CLI, use an MCP client with sampling support, or set GEMINI_API_KEY, OPENAI_API_KEY, or ANTHROPIC_API_KEY in the environment.",
  );
}

function isSameCliTarget(a: BrainProviderConfig, b: BrainProviderConfig): boolean {
  return a.provider === b.provider && a.cliModel === b.cliModel && a.model === b.model;
}

/**
 * Resolves the Brain provider for a `runGoal` call with 3-layer fast-model selection:
 * 1. Explicit `model` (from calling agent) or `TABPILOT_BRAIN_MODEL` is honored; when
 *    `options.model` overrides a CLI provider, the inherited session model is attached as
 *    `fallbackConfig` so a bad slug recovers cleanly on turn 1.
 * 2. When no explicit model is set, dynamically selects the fastest available model
 *    (`agy models` catalog discovery for `agy-cli`, stable `haiku` alias for `claude-cli`),
 *    defaulting effort to `"low"` and preserving the inherited model as `fallbackConfig`.
 * 3. `codex-cli`, `mcp-sampling`, and API providers keep `baseConfig`.
 */
export async function resolveBrainProviderForGoal(
  options?: ResolveBrainProviderForGoalOptions,
): Promise<BrainProviderConfig> {
  const env = options?.env ?? process.env;
  const explicitInputModel = options?.model?.trim() || undefined;
  const explicitEnvModel = env.TABPILOT_BRAIN_MODEL?.trim() || undefined;

  if (explicitInputModel || explicitEnvModel) {
    const primary = resolveBrainProvider(options);
    if (explicitInputModel && isCliProvider(primary.provider)) {
      const inherited = resolveBrainProvider({ ...options, model: undefined, effort: undefined });
      if (!isSameCliTarget(primary, inherited)) {
        return { ...primary, fallbackConfig: inherited };
      }
    }
    return primary;
  }

  const baseConfig = resolveBrainProvider(options);
  const explicitFastEffort = normalizeCliEffort(options?.effort);
  const inheritedConfig =
    options?.effort !== undefined
      ? resolveBrainProvider({ ...options, model: undefined, effort: undefined })
      : baseConfig;

  if (baseConfig.provider === "agy-cli") {
    let catalog = "";
    try {
      if (options?.listAgyModels) {
        catalog = await options.listAgyModels();
      } else if (!options?.skipLiveModelDiscovery) {
        catalog = await discoverAgyModels(baseConfig.bin ?? CLI_DEFAULT_BIN["agy-cli"]);
      }
    } catch {
      return baseConfig;
    }

    const fastSlug = pickFastestAgyModel(catalog);
    if (!fastSlug) return baseConfig;

    const fastConfig: BrainProviderConfig = {
      ...baseConfig,
      model: fastSlug,
      cliModel: fastSlug,
      effort: explicitFastEffort ?? "medium",
    };
    if (!isSameCliTarget(fastConfig, inheritedConfig) || fastConfig.effort !== inheritedConfig.effort) {
      return { ...fastConfig, fallbackConfig: inheritedConfig };
    }
    return fastConfig;
  }

  if (baseConfig.provider === "claude-cli") {
    const fastConfig: BrainProviderConfig = {
      ...baseConfig,
      model: "haiku",
      cliModel: "haiku",
      effort: explicitFastEffort ?? "low",
    };
    if (!isSameCliTarget(fastConfig, inheritedConfig) || fastConfig.effort !== inheritedConfig.effort) {
      return { ...fastConfig, fallbackConfig: inheritedConfig };
    }
    return fastConfig;
  }

  return baseConfig;
}

function buildProviderRequest(
  config: BrainProviderConfig,
  provider: ApiBrainProvider,
  options: StreamCompletionOptions,
): { url: string; init: RequestInit } {
  const apiKey = config.apiKey ?? "";
  const baseUrl = config.baseUrl ?? DEFAULT_BASE_URLS[provider];

  if (provider === "gemini") {
    return {
      url: `${baseUrl}/models/${encodeURIComponent(config.model)}:streamGenerateContent?alt=sse`,
      init: {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": apiKey,
        },
        body: JSON.stringify({
          system_instruction: { parts: [{ text: options.system }] },
          contents: options.messages.map((m) => ({
            role: m.role === "assistant" ? "model" : "user",
            parts: [{ text: m.content }],
          })),
        }),
        signal: options.signal,
      },
    };
  }

  if (provider === "openai") {
    return {
      url: `${baseUrl}/chat/completions`,
      init: {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model: config.model,
          stream: true,
          messages: [
            { role: "system", content: options.system },
            ...options.messages.map((m) => ({ role: m.role, content: m.content })),
          ],
        }),
        signal: options.signal,
      },
    };
  }

  // anthropic
  return {
    url: `${baseUrl}/messages`,
    init: {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model: config.model,
        max_tokens: 1024,
        stream: true,
        system: options.system,
        messages: options.messages.map((m) => ({ role: m.role, content: m.content })),
      }),
      signal: options.signal,
    },
  };
}

function extractDeltaText(provider: ApiBrainProvider, data: string): { text?: string; done?: boolean } {
  const trimmed = data.trim();
  if (!trimmed) return {};
  if (trimmed === "[DONE]") return { done: true };

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return {};
  }

  if (!parsed || typeof parsed !== "object") return {};
  const obj = parsed as Record<string, unknown>;

  if (provider === "gemini") {
    const candidates = obj.candidates;
    if (!Array.isArray(candidates) || candidates.length === 0) return {};
    const first = candidates[0] as Record<string, unknown> | undefined;
    const content = first?.content as Record<string, unknown> | undefined;
    const parts = content?.parts;
    if (!Array.isArray(parts)) return {};
    const text = parts
      .map((part) => (part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string" ? (part as { text: string }).text : ""))
      .join("");
    return text.length > 0 ? { text } : {};
  }

  if (provider === "openai") {
    const choices = obj.choices;
    if (!Array.isArray(choices) || choices.length === 0) return {};
    const first = choices[0] as Record<string, unknown> | undefined;
    const delta = first?.delta as Record<string, unknown> | undefined;
    return typeof delta?.content === "string" && delta.content.length > 0
      ? { text: delta.content }
      : {};
  }

  // anthropic
  if (obj.type === "message_stop") {
    return { done: true };
  }
  if (obj.type === "content_block_delta") {
    const delta = obj.delta as Record<string, unknown> | undefined;
    if (delta?.type === "text_delta" && typeof delta.text === "string" && delta.text.length > 0) {
      return { text: delta.text };
    }
  }
  return {};
}

export async function* streamCompletion(
  config: BrainProviderConfig,
  options: StreamCompletionOptions,
): AsyncGenerator<string> {
  if (config.provider === "agy-cli") {
    yield* streamAgyCli(
      {
        provider: "agy-cli",
        model: config.model,
        cliModel: config.cliModel,
        effort: config.effort,
        bin: config.bin,
      },
      options,
    );
    return;
  }

  if (config.provider === "claude-cli") {
    yield* streamClaudeCli(
      {
        provider: "claude-cli",
        model: config.model,
        cliModel: config.cliModel,
        effort: config.effort,
        bin: config.bin,
      },
      options,
    );
    return;
  }

  if (config.provider === "codex-cli") {
    yield* streamCodexCli(
      {
        provider: "codex-cli",
        model: config.model,
        cliModel: config.cliModel,
        bin: config.bin,
      },
      options,
    );
    return;
  }

  if (config.provider === "mcp-sampling") {
    if (!options.mcpSampling) {
      throw new Error('Brain provider "mcp-sampling" requires an mcpSampling callback.');
    }
    if (options.signal?.aborted) return;
    try {
      const text = await options.mcpSampling({
        systemPrompt: options.system,
        messages: options.messages,
        maxTokens: 1024,
        ...(config.model && config.model !== "host-default" ? { modelHint: config.model } : {}),
        signal: options.signal,
      });
      if (!options.signal?.aborted && text.length > 0) {
        yield text;
      }
    } catch (err) {
      if (options.signal?.aborted) return;
      const msg = redactSecrets(err instanceof Error ? err.message : String(err), options.env);
      throw new Error(`mcp-sampling failed: ${msg}`);
    }
    return;
  }

  const apiProvider = config.provider;
  const doFetch = options.fetchFn ?? fetch;
  const { url, init } = buildProviderRequest(config, apiProvider, options);

  const response = await doFetch(url, init);
  if (!response.ok) {
    let rawBody = "";
    try {
      rawBody = (await response.text()).slice(0, 1000);
    } catch {
      // ignore body read error
    }
    const safeEnv = { ...options.env, [ENV_KEY_BY_PROVIDER[apiProvider]]: config.apiKey };
    const safeBody = redactSecrets(rawBody, safeEnv);
    throw new Error(`Brain provider "${apiProvider}" HTTP ${response.status}: ${safeBody}`);
  }

  if (!response.body) {
    return;
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8");
  let buffer = "";

  try {
    while (true) {
      if (options.signal?.aborted) break;
      const { value, done } = await reader.read();
      if (done) break;
      if (options.signal?.aborted) break;

      buffer += decoder.decode(value, { stream: true });

      let nlIndex = buffer.indexOf("\n");
      while (nlIndex !== -1) {
        const line = buffer.slice(0, nlIndex).replace(/\r$/, "");
        buffer = buffer.slice(nlIndex + 1);

        if (line.startsWith("data:")) {
          const payload = line.slice(5);
          const extracted = extractDeltaText(apiProvider, payload);
          if (extracted.done) return;
          if (extracted.text) {
            yield extracted.text;
          }
        }
        nlIndex = buffer.indexOf("\n");
      }
    }

    // Flush any remaining buffered SSE line
    buffer += decoder.decode();
    const trailing = buffer.replace(/\r$/, "").trim();
    if (trailing.startsWith("data:")) {
      const extracted = extractDeltaText(apiProvider, trailing.slice(5));
      if (extracted.text) {
        yield extracted.text;
      }
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      // ignore reader cancel error
    }
  }
}
