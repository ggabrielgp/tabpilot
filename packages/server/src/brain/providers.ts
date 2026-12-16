import { httpUrlProblem, type BrainProvider } from "@tabpilot/shared";
import { redactSecrets } from "./safety.js";

/**
 * Lightweight zero-SDK pure-fetch SSE streaming clients for Gemini,
 * OpenAI-compatible endpoints, and Anthropic (S3).
 */

export interface BrainProviderConfig {
  provider: BrainProvider;
  model: string;
  apiKey: string;
  baseUrl: string;
}

export interface BrainMessage {
  role: "user" | "assistant";
  content: string;
}

export interface StreamCompletionOptions {
  system: string;
  messages: BrainMessage[];
  signal?: AbortSignal;
  fetchFn?: typeof fetch;
  env?: Record<string, string | undefined>;
}

const DEFAULT_MODELS: Record<BrainProvider, string> = {
  gemini: "gemini-2.5-flash",
  openai: "gpt-4o-mini",
  anthropic: "claude-3-5-haiku-latest",
};

const DEFAULT_BASE_URLS: Record<BrainProvider, string> = {
  gemini: "https://generativelanguage.googleapis.com/v1beta",
  openai: "https://api.openai.com/v1",
  anthropic: "https://api.anthropic.com/v1",
};

const ENV_KEY_BY_PROVIDER: Record<BrainProvider, string> = {
  gemini: "GEMINI_API_KEY",
  openai: "OPENAI_API_KEY",
  anthropic: "ANTHROPIC_API_KEY",
};

function isBrainProvider(value: string): value is BrainProvider {
  return value === "gemini" || value === "openai" || value === "anthropic";
}

export function resolveBrainProvider(options?: {
  provider?: BrainProvider;
  model?: string;
  env?: Record<string, string | undefined>;
}): BrainProviderConfig {
  const env = options?.env ?? process.env;

  const explicitProviderRaw = options?.provider ?? env.TABPILOT_BRAIN_PROVIDER?.trim().toLowerCase();
  let provider: BrainProvider | undefined;

  if (explicitProviderRaw) {
    if (!isBrainProvider(explicitProviderRaw)) {
      throw new Error(
        `Invalid Brain provider "${explicitProviderRaw}". Supported providers: gemini, openai, anthropic.`,
      );
    }
    provider = explicitProviderRaw;
  } else {
    if (env.GEMINI_API_KEY?.trim()) provider = "gemini";
    else if (env.OPENAI_API_KEY?.trim()) provider = "openai";
    else if (env.ANTHROPIC_API_KEY?.trim()) provider = "anthropic";
  }

  if (!provider) {
    throw new Error(
      "No Brain LLM API key configured. Set GEMINI_API_KEY, OPENAI_API_KEY, or ANTHROPIC_API_KEY in the environment.",
    );
  }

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

  const model = options?.model?.trim() || env.TABPILOT_BRAIN_MODEL?.trim() || DEFAULT_MODELS[provider];

  return {
    provider,
    model,
    apiKey,
    baseUrl,
  };
}

function buildProviderRequest(
  config: BrainProviderConfig,
  options: StreamCompletionOptions,
): { url: string; init: RequestInit } {
  if (config.provider === "gemini") {
    return {
      url: `${config.baseUrl}/models/${encodeURIComponent(config.model)}:streamGenerateContent?alt=sse`,
      init: {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": config.apiKey,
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

  if (config.provider === "openai") {
    return {
      url: `${config.baseUrl}/chat/completions`,
      init: {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${config.apiKey}`,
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
    url: `${config.baseUrl}/messages`,
    init: {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": config.apiKey,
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

function extractDeltaText(provider: BrainProvider, data: string): { text?: string; done?: boolean } {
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
  const doFetch = options.fetchFn ?? fetch;
  const { url, init } = buildProviderRequest(config, options);

  const response = await doFetch(url, init);
  if (!response.ok) {
    let rawBody = "";
    try {
      rawBody = (await response.text()).slice(0, 1000);
    } catch {
      // ignore body read error
    }
    const safeEnv = { ...options.env, [ENV_KEY_BY_PROVIDER[config.provider]]: config.apiKey };
    const safeBody = redactSecrets(rawBody, safeEnv);
    throw new Error(`Brain provider "${config.provider}" HTTP ${response.status}: ${safeBody}`);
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
          const extracted = extractDeltaText(config.provider, payload);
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
      const extracted = extractDeltaText(config.provider, trailing.slice(5));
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
