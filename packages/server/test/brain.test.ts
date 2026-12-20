import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import type { CliChildProcess, SpawnFn } from "../src/brain/cli-providers.js";
import {
  resolveBrainProvider,
  resolveBrainProviderForGoal,
  streamCompletion,
  type BrainProviderConfig,
} from "../src/brain/providers.js";
import { runGoal, type BrainBridge } from "../src/brain/loop.js";

async function collect(iter: AsyncIterable<string>): Promise<string[]> {
  const out: string[] = [];
  for await (const chunk of iter) out.push(chunk);
  return out;
}

describe("resolveBrainProvider dynamic host & model inheritance (S2, S4)", () => {
  it("prioritizes explicit provider/model over host env, sampling, CLI, and API keys", () => {
    const resolved = resolveBrainProvider({
      provider: "claude-cli",
      model: "claude-sonnet-4-5",
      env: {
        PI_PROVIDER: "antigravity",
        PI_MODEL: "antigravity/gemini-2.5-pro",
        GEMINI_API_KEY: "AIzaSyKey123456789012345678901234",
      },
      hasMcpSampling: true,
      hasBinary: (bin) => bin === "claude" || bin === "agy",
    });
    expect(resolved).toMatchObject({
      provider: "claude-cli",
      model: "claude-sonnet-4-5",
      cliModel: "claude-sonnet-4-5",
      bin: "claude",
    });

    const explicitAuto = resolveBrainProvider({
      provider: "auto",
      env: { PI_PROVIDER: "antigravity", PI_MODEL: "antigravity/gemini-2.5-pro", PI_REASONING_LEVEL: "high" },
      hasBinary: (bin) => bin === "agy",
    });
    expect(explicitAuto).toMatchObject({
      provider: "agy-cli",
      model: "gemini-2.5-pro",
      cliModel: "gemini-2.5-pro",
      effort: "high",
    });
  });

  it("maps Pi host env variables dynamically (antigravity, claude-bridge, anthropic, openai-codex, google/gemini, openai)", () => {
    const allBins = () => true;

    expect(
      resolveBrainProvider({
        env: { PI_PROVIDER: "antigravity", PI_MODEL: "antigravity/gemini-2.5-flash", PI_REASONING_LEVEL: "medium" },
        hasBinary: allBins,
      }),
    ).toMatchObject({ provider: "agy-cli", model: "gemini-2.5-flash", effort: "medium" });

    const claudeBridge = resolveBrainProvider({
      env: { PI_PROVIDER: "claude-bridge", PI_MODEL: "claude-opus-4-6", PI_REASONING_LEVEL: "off" },
      hasBinary: allBins,
    });
    expect(claudeBridge).toMatchObject({ provider: "claude-cli", model: "claude-opus-4-6" });
    expect(claudeBridge.effort).toBeUndefined();

    expect(
      resolveBrainProvider({
        env: { PI_PROVIDER: "anthropic", PI_MODEL: "claude-sonnet-4-5" },
        hasBinary: (bin) => bin === "claude",
      }),
    ).toMatchObject({ provider: "claude-cli", model: "claude-sonnet-4-5" });

    expect(
      resolveBrainProvider({
        env: { PI_PROVIDER: "anthropic", PI_MODEL: "claude-sonnet-4-5", ANTHROPIC_API_KEY: "sk-ant-1234567890" },
        hasBinary: allBins,
      }),
    ).toMatchObject({ provider: "anthropic", model: "claude-sonnet-4-5" });

    expect(
      resolveBrainProvider({
        env: { PI_PROVIDER: "openai-codex", PI_MODEL: "openai-codex/gpt-5.1" },
        hasBinary: allBins,
      }),
    ).toMatchObject({ provider: "codex-cli", model: "gpt-5.1" });

    expect(
      resolveBrainProvider({
        env: { PI_PROVIDER: "google", PI_MODEL: "gemini-2.5-pro" },
        hasBinary: (bin) => bin === "agy",
      }),
    ).toMatchObject({ provider: "agy-cli", model: "gemini-2.5-pro" });

    expect(
      resolveBrainProvider({
        env: { PI_PROVIDER: "gemini", PI_MODEL: "gemini-2.5-pro", GEMINI_API_KEY: "AIzaSy123456789012345678901234" },
        hasBinary: allBins,
      }),
    ).toMatchObject({ provider: "gemini", model: "gemini-2.5-pro" });

    expect(
      resolveBrainProvider({
        env: { PI_PROVIDER: "openai", PI_MODEL: "gpt-4o", OPENAI_API_KEY: "sk-proj-1234567890" },
        hasBinary: () => false,
      }),
    ).toMatchObject({ provider: "openai", model: "gpt-4o" });
  });

  it("detects Claude Code, Antigravity, and Codex via env or MCP clientInfo when binary exists", () => {
    expect(
      resolveBrainProvider({
        env: { CLAUDECODE: "1", ANTHROPIC_MODEL: "claude-sonnet-4-5" },
        hasBinary: (bin) => bin === "claude",
      }),
    ).toMatchObject({ provider: "claude-cli", model: "claude-sonnet-4-5" });

    expect(
      resolveBrainProvider({
        env: {},
        clientInfo: { name: "claude-desktop", version: "1.0" },
        hasBinary: (bin) => bin === "claude",
      }),
    ).toMatchObject({ provider: "claude-cli" });

    expect(
      resolveBrainProvider({
        env: { AGY_SESSION_ID: "abc", AGY_MODEL: "gemini-2.5-pro" },
        hasBinary: (bin) => bin === "agy",
      }),
    ).toMatchObject({ provider: "agy-cli", model: "gemini-2.5-pro" });

    expect(
      resolveBrainProvider({
        env: {},
        clientInfo: { name: "Antigravity IDE", version: "1.0" },
        hasBinary: (bin) => bin === "agy",
      }),
    ).toMatchObject({ provider: "agy-cli" });

    expect(
      resolveBrainProvider({
        env: {},
        clientInfo: { name: "codex-cli", version: "0.1" },
        hasBinary: (bin) => bin === "codex",
      }),
    ).toMatchObject({ provider: "codex-cli" });
  });

  it("falls back to MCP sampling, then PATH CLIs (agy -> claude -> codex), then API keys", () => {
    const sampling = resolveBrainProvider({
      env: { GEMINI_API_KEY: "AIzaSy123456789012345678901234" },
      hasMcpSampling: true,
      hasBinary: () => true,
    });
    expect(sampling).toMatchObject({ provider: "mcp-sampling" });

    expect(
      resolveBrainProvider({
        env: { GEMINI_API_KEY: "AIzaSy123456789012345678901234" },
        hasBinary: (bin) => bin === "agy" || bin === "claude" || bin === "codex",
      }),
    ).toMatchObject({ provider: "agy-cli" });

    expect(
      resolveBrainProvider({
        env: {},
        hasBinary: (bin) => bin === "claude" || bin === "codex",
      }),
    ).toMatchObject({ provider: "claude-cli" });

    expect(
      resolveBrainProvider({
        env: {},
        hasBinary: (bin) => bin === "codex",
      }),
    ).toMatchObject({ provider: "codex-cli" });

    expect(
      resolveBrainProvider({
        env: { GEMINI_API_KEY: "AIzaSy123456789012345678901234" },
        hasBinary: () => false,
      }),
    ).toMatchObject({ provider: "gemini" });
  });

  it("rejects unavailable explicit CLI/sampling providers and unsafe CLI model overrides", () => {
    expect(() =>
      resolveBrainProvider({
        provider: "agy-cli",
        env: {},
        hasBinary: () => false,
      }),
    ).toThrow(/agy/);

    expect(() =>
      resolveBrainProvider({
        provider: "mcp-sampling",
        env: {},
        hasMcpSampling: false,
      }),
    ).toThrow(/sampling/i);

    expect(() =>
      resolveBrainProvider({
        provider: "claude-cli",
        model: "--dangerously-skip-permissions",
        env: {},
        hasBinary: () => true,
      }),
    ).toThrow();
  });
});

describe("mcp-sampling stream and runGoal wiring", () => {
  it("streams text returned from mcpSampling callback and passes modelHint", async () => {
    const mcpSampling = vi.fn(async () => 'done "sampled"\n');
    const config: BrainProviderConfig = {
      provider: "mcp-sampling",
      model: "claude-sonnet-4-5",
    };
    const chunks = await collect(
      streamCompletion(config, {
        system: "SYS",
        messages: [{ role: "user", content: "GO" }],
        mcpSampling,
      }),
    );
    expect(chunks).toEqual(['done "sampled"\n']);
    expect(mcpSampling).toHaveBeenCalledWith(
      expect.objectContaining({
        systemPrompt: "SYS",
        messages: [{ role: "user", content: "GO" }],
        modelHint: "claude-sonnet-4-5",
        maxTokens: 1024,
      }),
    );
  });

  it("uses mcpSampling in runGoal when no CLI is available", async () => {
    const mcpSampling = vi.fn(async () => 'done "via sampling"\n');
    const bridge: BrainBridge = {
      open: vi.fn(async (url) => ({ tabId: 3, url })),
      snapshot: vi.fn(async () => ({ url: "https://example.com", elements: [], text: "Ready" })),
      act: vi.fn(async () => ({ ok: true })),
    };

    const result = await runGoal(
      { goal: "Finish", tabId: 3 },
      {
        bridge,
        env: {},
        hasBinary: () => false,
        mcpSampling,
      },
    );

    expect(result.status).toBe("done");
    expect(result.provider).toBe("mcp-sampling");
    expect(result.summary).toBe("via sampling");
    expect(mcpSampling).toHaveBeenCalledTimes(1);
  });

  it("reuses one persistent agy-cli child across turns in runGoal and closes it on completion", async () => {
    const killSignals: Array<NodeJS.Signals | number | undefined> = [];
    let spawnCount = 0;
    let turnSeen = 0;

    const spawnFn: SpawnFn = () => {
      spawnCount += 1;
      const emitter = new EventEmitter();
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      const child = Object.assign(emitter, {
        stdin,
        stdout,
        stderr,
        exitCode: null as number | null,
        killed: false,
        kill(signal?: NodeJS.Signals | number) {
          killSignals.push(signal);
          child.killed = true;
          return true;
        },
      }) as unknown as CliChildProcess;

      stdin.on("data", () => {
        turnSeen += 1;
        queueMicrotask(() => {
          if (turnSeen === 1) {
            stdout.write(
              `${JSON.stringify({ event: "step_update", step_update: { step_type: "agent_response", text_delta: "click e1\n" } })}\n`,
            );
            stdout.write(`${JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "click e1\n" } })}\n`);
          } else {
            stdout.write(
              `${JSON.stringify({ event: "step_update", step_update: { step_type: "agent_response", text_delta: 'done "finished"\n' } })}\n`,
            );
            stdout.write(`${JSON.stringify({ event: "result", result: { status: "SUCCESS", response: 'done "finished"\n' } })}\n`);
          }
        });
      });

      return child;
    };

    let step = 0;
    const bridge: BrainBridge = {
      open: vi.fn(async (url) => ({ tabId: 9, url })),
      snapshot: vi.fn(async () => {
        step += 1;
        return {
          url: `https://example.com/step${step}`,
          elementCount: 1,
          elements: [{ ref: "e1", role: "button", name: step === 1 ? "Next" : "Finish" }],
          text: `Step ${step}`,
        };
      }),
      act: vi.fn(async () => ({ ok: true })),
    };

    const result = await runGoal(
      { goal: "Advance and finish", tabId: 9 },
      {
        bridge,
        env: { PI_PROVIDER: "antigravity", PI_MODEL: "antigravity/gemini-2.5-pro", PI_REASONING_LEVEL: "high" },
        hasBinary: (bin) => bin === "agy",
        spawnFn,
        waitTimeoutMs: 50,
      },
    );

    expect(result.status).toBe("done");
    expect(result.provider).toBe("agy-cli");
    expect(result.model).toBe("gemini-2.5-pro");
    expect(result.turns).toBe(2);
    expect(spawnCount).toBe(1);
    expect(killSignals[0]).toBe("SIGTERM");
  });

  it("falls back to CLI default when host env exports a human display name instead of a CLI slug", () => {
    const resolved = resolveBrainProvider({
      env: { PI_PROVIDER: "antigravity", PI_MODEL: "Gemini Neon (High)", PI_REASONING_LEVEL: "high" },
      hasBinary: (bin) => bin === "agy",
    });
    expect(resolved.provider).toBe("agy-cli");
    expect(resolved.model).toBe("default");
    expect(resolved.cliModel).toBeUndefined();
    expect(resolved.effort).toBe("high");

    // Explicit unsafe overrides still throw loudly.
    expect(() =>
      resolveBrainProvider({
        provider: "agy-cli",
        model: "--dangerously-skip-permissions",
        env: {},
        hasBinary: (bin) => bin === "agy",
      }),
    ).toThrow(/Invalid CLI model/);
  });
});

describe("resolveBrainProviderForGoal dynamic fast-model selection", () => {
  it("respects explicit input.model and attaches inherited session model as fallbackConfig on CLI providers", async () => {
    const listAgyModels = vi.fn(async () => "gemini-helium-medium\n");
    const resolved = await resolveBrainProviderForGoal({
      model: "gemini-2.5-flash",
      effort: "low",
      env: {
        PI_PROVIDER: "antigravity",
        PI_MODEL: "antigravity/gemini-4-neon",
        PI_REASONING_LEVEL: "high",
      },
      hasBinary: (bin) => bin === "agy",
      listAgyModels,
    });
    expect(listAgyModels).not.toHaveBeenCalled();
    expect(resolved).toMatchObject({
      provider: "agy-cli",
      model: "gemini-2.5-flash",
      cliModel: "gemini-2.5-flash",
      effort: "low",
      fallbackConfig: {
        provider: "agy-cli",
        model: "gemini-4-neon",
        cliModel: "gemini-4-neon",
        effort: "high",
      },
    });
  });

  it("discovers fastest agy-cli model from catalog with low effort default and preserves inherited model as fallbackConfig", async () => {
    const resolved = await resolveBrainProviderForGoal({
      env: {
        PI_PROVIDER: "antigravity",
        PI_MODEL: "antigravity/gemini-4-neon",
        PI_REASONING_LEVEL: "high",
      },
      hasBinary: (bin) => bin === "agy",
      listAgyModels: async () =>
        [
          "gemini-4-neon-high    Gemini Neon",
          "gemini-2.5-flash-low  Gemini Flash",
          "gemini-helium-high    Gemini Helium",
        ].join("\n"),
    });
    expect(resolved).toMatchObject({
      provider: "agy-cli",
      model: "gemini-helium",
      cliModel: "gemini-helium",
      effort: "medium",
      fallbackConfig: {
        provider: "agy-cli",
        model: "gemini-4-neon",
        cliModel: "gemini-4-neon",
        effort: "high",
      },
    });
  });

  it("selects haiku alias with low effort default for claude-cli and preserves inherited model as fallbackConfig", async () => {
    const resolved = await resolveBrainProviderForGoal({
      env: {
        PI_PROVIDER: "claude-bridge",
        PI_MODEL: "claude-opus-4-6",
        PI_REASONING_LEVEL: "high",
      },
      hasBinary: (bin) => bin === "claude",
    });
    expect(resolved).toMatchObject({
      provider: "claude-cli",
      model: "haiku",
      cliModel: "haiku",
      effort: "low",
      fallbackConfig: {
        provider: "claude-cli",
        model: "claude-opus-4-6",
        cliModel: "claude-opus-4-6",
        effort: "high",
      },
    });
  });

  it("allows explicit effort to override the default low effort during fast-model auto-selection", async () => {
    const agyResolved = await resolveBrainProviderForGoal({
      effort: "high",
      env: {
        PI_PROVIDER: "antigravity",
        PI_MODEL: "antigravity/gemini-4-neon",
        PI_REASONING_LEVEL: "medium",
      },
      hasBinary: (bin) => bin === "agy",
      listAgyModels: async () => "gemini-helium-medium  Gemini Helium\n",
    });
    expect(agyResolved).toMatchObject({
      provider: "agy-cli",
      model: "gemini-helium",
      cliModel: "gemini-helium",
      effort: "high",
      fallbackConfig: {
        provider: "agy-cli",
        model: "gemini-4-neon",
        cliModel: "gemini-4-neon",
        effort: "medium",
      },
    });

    const claudeResolved = await resolveBrainProviderForGoal({
      effort: "medium",
      env: {
        PI_PROVIDER: "claude-bridge",
        PI_MODEL: "claude-opus-4-6",
        PI_REASONING_LEVEL: "high",
      },
      hasBinary: (bin) => bin === "claude",
    });
    expect(claudeResolved).toMatchObject({
      provider: "claude-cli",
      model: "haiku",
      cliModel: "haiku",
      effort: "medium",
      fallbackConfig: {
        provider: "claude-cli",
        model: "claude-opus-4-6",
        cliModel: "claude-opus-4-6",
        effort: "high",
      },
    });
  });

  it("falls back cleanly to inherited session model when agy models discovery fails or returns no match", async () => {
    const onError = await resolveBrainProviderForGoal({
      env: {
        PI_PROVIDER: "antigravity",
        PI_MODEL: "antigravity/gemini-4-neon",
        PI_REASONING_LEVEL: "high",
      },
      hasBinary: (bin) => bin === "agy",
      listAgyModels: async () => {
        throw new Error("agy models failed");
      },
    });
    expect(onError).toMatchObject({
      provider: "agy-cli",
      model: "gemini-4-neon",
      cliModel: "gemini-4-neon",
      effort: "high",
    });
    expect(onError.fallbackConfig).toBeUndefined();

    const onEmpty = await resolveBrainProviderForGoal({
      env: {
        PI_PROVIDER: "antigravity",
        PI_MODEL: "antigravity/gemini-4-neon",
      },
      hasBinary: (bin) => bin === "agy",
      listAgyModels: async () => "gemini-4-neon-high\n",
    });
    expect(onEmpty).toMatchObject({
      provider: "agy-cli",
      model: "gemini-4-neon",
      cliModel: "gemini-4-neon",
    });
    expect(onEmpty.fallbackConfig).toBeUndefined();
  });

  it("respects TABPILOT_BRAIN_MODEL without overriding it with fast-model discovery", async () => {
    const listAgyModels = vi.fn(async () => "gemini-helium-medium\n");
    const resolved = await resolveBrainProviderForGoal({
      env: {
        PI_PROVIDER: "antigravity",
        PI_MODEL: "antigravity/gemini-4-neon",
        TABPILOT_BRAIN_MODEL: "gemini-2.5-pro",
      },
      hasBinary: (bin) => bin === "agy",
      listAgyModels,
    });
    expect(listAgyModels).not.toHaveBeenCalled();
    expect(resolved).toMatchObject({
      provider: "agy-cli",
      model: "gemini-2.5-pro",
      cliModel: "gemini-2.5-pro",
    });
  });
});
