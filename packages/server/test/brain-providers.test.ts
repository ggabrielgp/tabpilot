import { describe, expect, it, vi } from "vitest";
import { resolveBrainProvider, streamCompletion } from "../src/brain/providers.js";

function sseResponse(chunks: string[], status = 200): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status,
    headers: { "content-type": "text/event-stream" },
  });
}

async function collect(iter: AsyncIterable<string>): Promise<string[]> {
  const out: string[] = [];
  for await (const chunk of iter) out.push(chunk);
  return out;
}

describe("resolveBrainProvider", () => {
  it("auto-selects gemini -> openai -> anthropic from env only", () => {
    const g = resolveBrainProvider({
      env: { GEMINI_API_KEY: "AIzaSyTestKey12345678901234567890", OPENAI_API_KEY: "sk-test-1234567890" },
    });
    expect(g).toMatchObject({ provider: "gemini", model: "gemini-2.5-flash" });

    const o = resolveBrainProvider({
      env: { OPENAI_API_KEY: "sk-test-1234567890", TABPILOT_BRAIN_BASE_URL: "http://localhost:11434/v1/" },
    });
    expect(o).toMatchObject({
      provider: "openai",
      model: "gpt-4o-mini",
      baseUrl: "http://localhost:11434/v1",
    });

    const a = resolveBrainProvider({
      env: { ANTHROPIC_API_KEY: "sk-ant-test-1234567890" },
    });
    expect(a).toMatchObject({ provider: "anthropic", model: "claude-3-5-haiku-latest" });
  });

  it("throws an actionable error when no API key is configured", () => {
    expect(() => resolveBrainProvider({ env: {} })).toThrow(/GEMINI_API_KEY.*OPENAI_API_KEY.*ANTHROPIC_API_KEY/);
  });

  it("rejects non-http(s) TABPILOT_BRAIN_BASE_URL", () => {
    expect(() =>
      resolveBrainProvider({
        env: { OPENAI_API_KEY: "sk-test-1234567890", TABPILOT_BRAIN_BASE_URL: "file:///etc/passwd" },
      }),
    ).toThrow(/http\(s\)/i);
  });
});

describe("streamCompletion", () => {
  it("streams Gemini SSE across arbitrary chunk boundaries and sends key in x-goog-api-key header (never URL)", async () => {
    const apiKey = "AIzaSyGeminiHeaderOnly1234567890123456";
    const fetchFn = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const urlStr = String(url);
      expect(urlStr).toContain(":streamGenerateContent?alt=sse");
      expect(urlStr).not.toContain(apiKey);
      const headers = new Headers(init?.headers);
      expect(headers.get("x-goog-api-key")).toBe(apiKey);
      return sseResponse([
        'data: {"candidates":[{"content":{"parts":[{"text":"click "}]}}]}\n\n',
        'data: {"candidates":[{"content":{"par',
        'ts":[{"text":"e1\\n"}]}}]}\n\n',
      ]);
    }) as unknown as typeof fetch;

    const config = resolveBrainProvider({ env: { GEMINI_API_KEY: apiKey } });
    const chunks = await collect(
      streamCompletion(config, {
        system: "Be concise",
        messages: [{ role: "user", content: "Click e1" }],
        fetchFn,
      }),
    );
    expect(chunks.join("")).toBe("click e1\n");
  });

  it("streams OpenAI-compatible SSE chunks and stops cleanly on [DONE]", async () => {
    const apiKey = "sk-proj-openai1234567890";
    const fetchFn = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      expect(String(url)).toBe("https://api.openai.com/v1/chat/completions");
      const headers = new Headers(init?.headers);
      expect(headers.get("authorization")).toBe(`Bearer ${apiKey}`);
      return sseResponse([
        'data: {"choices":[{"delta":{"content":"fill e2 "}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"\\"hola\\"\\n"}}]}\n\n',
        "data: [DONE]\n\n",
      ]);
    }) as unknown as typeof fetch;

    const config = resolveBrainProvider({ env: { OPENAI_API_KEY: apiKey } });
    const chunks = await collect(
      streamCompletion(config, {
        system: "sys",
        messages: [{ role: "user", content: "hi" }],
        fetchFn,
      }),
    );
    expect(chunks.join("")).toBe('fill e2 "hola"\n');
  });

  it("streams Anthropic SSE content_block_delta events with required headers", async () => {
    const apiKey = "sk-ant-anthropic1234567890";
    const fetchFn = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      expect(String(url)).toBe("https://api.anthropic.com/v1/messages");
      const headers = new Headers(init?.headers);
      expect(headers.get("x-api-key")).toBe(apiKey);
      expect(headers.get("anthropic-version")).toBe("2023-06-01");
      return sseResponse([
        'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"done "}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"\\"ok\\"\\n"}}\n\n',
      ]);
    }) as unknown as typeof fetch;

    const config = resolveBrainProvider({ env: { ANTHROPIC_API_KEY: apiKey } });
    const chunks = await collect(
      streamCompletion(config, {
        system: "sys",
        messages: [{ role: "user", content: "hi" }],
        fetchFn,
      }),
    );
    expect(chunks.join("")).toBe('done "ok"\n');
  });

  it("redacts secrets in HTTP error responses", async () => {
    const apiKey = "sk-proj-supersecretkey987654";
    const fetchFn = vi.fn(async () => {
      return new Response(`Unauthorized for Bearer ${apiKey}`, { status: 401 });
    }) as unknown as typeof fetch;

    const config = resolveBrainProvider({ env: { OPENAI_API_KEY: apiKey } });
    await expect(
      collect(
        streamCompletion(config, {
          system: "sys",
          messages: [{ role: "user", content: "hi" }],
          fetchFn,
          env: { OPENAI_API_KEY: apiKey },
        }),
      ),
    ).rejects.toThrow(/401.*\[REDACTED\]/);
  });
});
