import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import {
  createAgyCliSession,
  normalizeCliEffort,
  normalizeCliModel,
  pickFastestAgyModel,
  resolveCliBinary,
  streamAgyCli,
  streamClaudeCli,
  streamCodexCli,
  validateCliIdentifier,
  type CliChildProcess,
  type CliProviderConfig,
  type SpawnFn,
} from "../src/brain/cli-providers.js";

interface FakeChildHandle {
  child: CliChildProcess;
  stdinChunks: string[];
  stdinEnded: boolean;
  killSignals: Array<NodeJS.Signals | number | undefined>;
  emitStdout(line: string): void;
  emitStderr(text: string): void;
  finish(code?: number | null): void;
}

function createFakeChild(options?: { onStdinWrite?: (line: string, handle: FakeChildHandle) => void }): FakeChildHandle {
  const emitter = new EventEmitter();
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const stdinChunks: string[] = [];
  const killSignals: Array<NodeJS.Signals | number | undefined> = [];

  const handle: FakeChildHandle = {
    child: Object.assign(emitter, {
      stdin,
      stdout,
      stderr,
      exitCode: null as number | null,
      killed: false,
      kill(signal?: NodeJS.Signals | number) {
        killSignals.push(signal);
        handle.child.killed = true;
        return true;
      },
    }) as unknown as CliChildProcess,
    stdinChunks,
    stdinEnded: false,
    killSignals,
    emitStdout(line: string) {
      stdout.write(`${line}\n`);
    },
    emitStderr(text: string) {
      stderr.write(text);
    },
    finish(code: number | null = 0) {
      handle.child.exitCode = code;
      stdout.end();
      stderr.end();
      emitter.emit("exit", code, null);
      emitter.emit("close", code, null);
    },
  };

  stdin.on("data", (chunk: Buffer) => {
    const str = chunk.toString("utf8");
    stdinChunks.push(str);
    options?.onStdinWrite?.(str, handle);
  });
  stdin.on("finish", () => {
    handle.stdinEnded = true;
  });

  return handle;
}

async function collect(iter: AsyncIterable<string>): Promise<string[]> {
  const out: string[] = [];
  for await (const chunk of iter) out.push(chunk);
  return out;
}

describe("CLI security validation helpers", () => {
  it("strips known provider prefixes and validates safe identifiers", () => {
    expect(normalizeCliModel("antigravity/gemini-2.5-pro")).toBe("gemini-2.5-pro");
    expect(normalizeCliModel("claude-bridge/claude-sonnet-4-5")).toBe("claude-sonnet-4-5");
    expect(normalizeCliModel("openai-codex/gpt-5.1")).toBe("gpt-5.1");
    expect(normalizeCliModel("google/gemini-2.5-flash")).toBe("gemini-2.5-flash");
    expect(normalizeCliModel("anthropic/claude-opus-4")).toBe("claude-opus-4");
    expect(normalizeCliModel("gemini-2.5-flash:latest")).toBe("gemini-2.5-flash:latest");
    expect(normalizeCliModel("")).toBeUndefined();
    expect(normalizeCliModel(undefined)).toBeUndefined();

    expect(normalizeCliEffort("high")).toBe("high");
    expect(normalizeCliEffort("off")).toBeUndefined();
    expect(normalizeCliEffort("none")).toBeUndefined();
    expect(normalizeCliEffort("  ")).toBeUndefined();
  });

  it("rejects flag injection and disallowed characters in model and effort", () => {
    for (const bad of ["--model=evil", "-p", "foo;rm -rf /", "model name", "a$(id)", "a`id`", "a\nb"]) {
      expect(() => validateCliIdentifier(bad, "model")).toThrow();
      expect(() => normalizeCliModel(bad)).toThrow();
    }
    expect(() => normalizeCliModel("antigravity/--bad")).toThrow();
    expect(() => normalizeCliEffort("--effort=max")).toThrow();
    expect(() => normalizeCliEffort("high && id")).toThrow();
  });

  it("resolves binary override env vars safely", () => {
    expect(resolveCliBinary("agy-cli", {})).toBe("agy");
    expect(resolveCliBinary("agy-cli", { AGY_BIN: "/opt/bin/agy" })).toBe("/opt/bin/agy");
    expect(resolveCliBinary("claude-cli", { CLAUDE_BIN: "/usr/local/bin/claude" })).toBe("/usr/local/bin/claude");
    expect(resolveCliBinary("codex-cli", { CODEX_BIN: "/usr/local/bin/codex" })).toBe("/usr/local/bin/codex");
  });
});

describe("pickFastestAgyModel", () => {
  it("strips reasoning suffixes, skips headers/invalid lines, and picks by priority helium > hydrogen > flash > mini/lite/fast", () => {
    const fullCatalog = [
      "Available models:",
      "SLUG                          DISPLAY NAME",
      "---------------------------   -----------------------",
      "--injected-flag               Bad Flag",
      "gemini-4-neon-high            Gemini Neon (High)",
      "gpt-5-mini-low                GPT 5 Mini (Low)",
      "gemini-2.5-flash-medium       Gemini 2.5 Flash (Medium)",
      "gemini-hydrogen-high          Gemini Hydrogen (High)",
      "gemini-helium-low             Gemini Helium (Low)",
      "gemini-helium-high            Gemini Helium (High)",
    ].join("\n");
    expect(pickFastestAgyModel(fullCatalog)).toBe("gemini-helium");

    const hydrogenCatalog = [
      "gemini-4-neon-high   Gemini Neon",
      "gemini-2.5-flash     Gemini Flash",
      "gemini-hydrogen-low  Gemini Hydrogen",
    ].join("\n");
    expect(pickFastestAgyModel(hydrogenCatalog)).toBe("gemini-hydrogen");

    const flashCatalog = [
      "gemini-4-neon-high   Gemini Neon",
      "gpt-4o-mini          GPT 4o Mini",
      "gemini-2.5-flash-high Gemini Flash",
    ].join("\n");
    expect(pickFastestAgyModel(flashCatalog)).toBe("gemini-2.5-flash");

    const miniCatalog = [
      "gemini-4-neon-high   Gemini Neon",
      "gemini-lite-medium   Gemini Lite",
    ].join("\n");
    expect(pickFastestAgyModel(miniCatalog)).toBe("gemini-lite");
  });

  it("returns undefined when no fast model matches or catalog has only invalid/banner lines", () => {
    expect(pickFastestAgyModel("")).toBeUndefined();
    expect(pickFastestAgyModel("No models found\n---")).toBeUndefined();
    expect(
      pickFastestAgyModel([
        "gemini-4-neon-high   Gemini Neon",
        "gemini-4-carbon-high Gemini Carbon",
        "invalid;slug         Bad",
      ].join("\n")),
    ).toBeUndefined();
  });
});

describe("agy-cli persistent streaming session", () => {
  it("reuses one warm child across turns, streams live text_delta chunks, sends delta only on turn 2, and cleans up on close", async () => {
    const handles: FakeChildHandle[] = [];
    const spawnCalls: Array<{ cmd: string; args: readonly string[]; opts: Record<string, unknown> }> = [];
    let turnSeen = 0;

    const spawnFn: SpawnFn = (cmd, args, opts) => {
      spawnCalls.push({ cmd, args, opts });
      const handle = createFakeChild({
        onStdinWrite(_line, h) {
          turnSeen += 1;
          if (turnSeen === 1) {
            queueMicrotask(() => {
              h.emitStdout(JSON.stringify({ event: "step_update", step_update: { step_type: "thinking", text_delta: "ignored" } }));
              h.emitStdout(JSON.stringify({ event: "step_update", step_update: { step_type: "agent_response", text_delta: "click " } }));
              h.emitStdout(JSON.stringify({ event: "step_update", step_update: { step_type: "agent_response", text_delta: "e1\n" } }));
              h.emitStdout(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "click e1\n" } }));
            });
          } else {
            queueMicrotask(() => {
              // No delta: fallback to result.response once
              h.emitStdout(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: 'done "ok"\n' } }));
            });
          }
        },
      });
      handles.push(handle);
      return handle.child;
    };

    const config: CliProviderConfig = {
      provider: "agy-cli",
      model: "gemini-2.5-pro",
      cliModel: "gemini-2.5-pro",
      effort: "high",
      bin: "agy",
    };

    const session = createAgyCliSession(config, { spawnFn });
    const turn1 = await collect(
      session.sendTurn({
        system: "SYSTEM_PROMPT",
        messages: [{ role: "user", content: "TURN_1_STATE" }],
      }),
    );
    const turn2 = await collect(
      session.sendTurn({
        system: "SYSTEM_PROMPT",
        messages: [{ role: "user", content: "TURN_2_STATE" }],
      }),
    );

    expect(turn1).toEqual(["click ", "e1\n"]);
    expect(turn2).toEqual(['done "ok"\n']);
    expect(spawnCalls).toHaveLength(1);
    expect(spawnCalls[0]!.cmd).toBe("agy");
    expect(spawnCalls[0]!.args).toEqual([
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--disable-slash-commands",
      "--model",
      "gemini-2.5-pro",
      "--effort",
      "high",
    ]);
    expect(spawnCalls[0]!.opts).toEqual({
      shell: false,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    // Prompt never appears in argv
    expect(spawnCalls[0]!.args.join(" ")).not.toContain("SYSTEM_PROMPT");
    expect(spawnCalls[0]!.args.join(" ")).not.toContain("TURN_1_STATE");

    const parsedInput1 = JSON.parse(handles[0]!.stdinChunks[0]!.trim());
    expect(parsedInput1).toEqual({
      event: "user",
      message: { role: "user", content: "SYSTEM_PROMPT\n\nTURN_1_STATE" },
    });
    const parsedInput2 = JSON.parse(handles[0]!.stdinChunks[1]!.trim());
    expect(parsedInput2).toEqual({
      event: "user",
      message: { role: "user", content: "TURN_2_STATE" },
    });

    session.close();
    expect(handles[0]!.killSignals[0]).toBe("SIGTERM");
  });

  it("respawns cleanly with full prompt if the persistent child exited unexpectedly between turns", async () => {
    const handles: FakeChildHandle[] = [];
    const spawnFn: SpawnFn = () => {
      const h = createFakeChild({
        onStdinWrite(_line, handle) {
          queueMicrotask(() => {
            handle.emitStdout(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "ok\n" } }));
          });
        },
      });
      handles.push(h);
      return h.child;
    };

    const session = createAgyCliSession(
      { provider: "agy-cli", model: "default", bin: "agy" },
      { spawnFn },
    );

    await collect(session.sendTurn({ system: "SYS", messages: [{ role: "user", content: "T1" }] }));
    handles[0]!.finish(1);

    await collect(session.sendTurn({ system: "SYS", messages: [{ role: "user", content: "T2" }] }));
    expect(handles).toHaveLength(2);
    const respawnInput = JSON.parse(handles[1]!.stdinChunks[0]!.trim());
    expect(respawnInput.message.content).toBe("SYS\n\nT2");
    session.close();
  });

  it("redacts secrets on agy-cli ERROR result and kills child on AbortSignal", async () => {
    const spawnErrFn: SpawnFn = () =>
      createFakeChild({
        onStdinWrite(_line, h) {
          queueMicrotask(() => {
            h.emitStdout(
              JSON.stringify({
                event: "result",
                result: { status: "ERROR", error: "Auth failed Bearer super-secret-agy-token-1234" },
              }),
            );
          });
        },
      }).child;

    await expect(
      collect(
        streamAgyCli(
          { provider: "agy-cli", model: "default", bin: "agy" },
          { system: "SYS", messages: [{ role: "user", content: "go" }], spawnFn: spawnErrFn },
        ),
      ),
    ).rejects.toThrow(/\[REDACTED\]/);

    let abortHandle!: FakeChildHandle;
    const ac = new AbortController();
    const spawnAbortFn: SpawnFn = () => {
      abortHandle = createFakeChild();
      queueMicrotask(() => ac.abort());
      return abortHandle.child;
    };
    const res = await collect(
      streamAgyCli(
        { provider: "agy-cli", model: "default", bin: "agy" },
        { system: "SYS", messages: [{ role: "user", content: "go" }], signal: ac.signal, spawnFn: spawnAbortFn },
      ),
    );
    expect(res).toEqual([]);
    expect(abortHandle.killSignals[0]).toBe("SIGTERM");
  });
});

describe("claude-cli per-turn streaming", () => {
  it("passes stripped-overhead flags, writes prompt on stdin, streams text_delta, and never leaks prompt in argv", async () => {
    let capturedArgs: readonly string[] = [];
    let capturedOpts: Record<string, unknown> = {};
    let handle!: FakeChildHandle;

    const spawnFn: SpawnFn = (cmd, args, opts) => {
      expect(cmd).toBe("claude");
      capturedArgs = args;
      capturedOpts = opts;
      handle = createFakeChild({
        onStdinWrite(_line, h) {
          queueMicrotask(() => {
            h.emitStdout(
              JSON.stringify({
                type: "stream_event",
                event: { type: "content_block_delta", delta: { type: "text_delta", text: "fill e1 " } },
              }),
            );
            h.emitStdout(
              JSON.stringify({
                type: "stream_event",
                event: { type: "content_block_delta", delta: { type: "text_delta", text: '"hi"\n' } },
              }),
            );
            h.emitStdout(JSON.stringify({ type: "result", is_error: false, result: 'fill e1 "hi"\n' }));
            h.finish(0);
          });
        },
      });
      return handle.child;
    };

    const chunks = await collect(
      streamClaudeCli(
        { provider: "claude-cli", model: "claude-sonnet-4-5", cliModel: "claude-sonnet-4-5", effort: "medium", bin: "claude" },
        {
          system: "SECRET_SYS",
          messages: [{ role: "user", content: "SECRET_USER" }],
          spawnFn,
        },
      ),
    );

    expect(chunks).toEqual(["fill e1 ", '"hi"\n']);
    expect(capturedOpts).toEqual({
      shell: false,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    expect(capturedArgs).toEqual([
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
      "--model",
      "claude-sonnet-4-5",
      "--effort",
      "medium",
    ]);
    expect(capturedArgs.join(" ")).not.toContain("SECRET_SYS");
    expect(handle.stdinChunks.join("")).toBe("SECRET_SYS\n\nSECRET_USER");
    expect((handle.child.stdin as PassThrough).writableEnded).toBe(true);
  });

  it("falls back to result text when no deltas arrived and throws redacted error on is_error", async () => {
    const okSpawn: SpawnFn = () =>
      createFakeChild({
        onStdinWrite(_line, h) {
          queueMicrotask(() => {
            h.emitStdout(JSON.stringify({ type: "result", is_error: false, result: 'done "ok"\n' }));
            h.finish(0);
          });
        },
      }).child;

    expect(
      await collect(
        streamClaudeCli(
          { provider: "claude-cli", model: "default", bin: "claude" },
          { system: "s", messages: [{ role: "user", content: "u" }], spawnFn: okSpawn },
        ),
      ),
    ).toEqual(['done "ok"\n']);

    const errSpawn: SpawnFn = () =>
      createFakeChild({
        onStdinWrite(_line, h) {
          queueMicrotask(() => {
            h.emitStdout(
              JSON.stringify({ type: "result", is_error: true, result: "Bad key sk-ant-secret1234567890" }),
            );
            h.finish(1);
          });
        },
      }).child;

    await expect(
      collect(
        streamClaudeCli(
          { provider: "claude-cli", model: "default", bin: "claude" },
          { system: "s", messages: [{ role: "user", content: "u" }], spawnFn: errSpawn },
        ),
      ),
    ).rejects.toThrow(/\[REDACTED\]/);
  });
});

describe("codex-cli per-turn streaming", () => {
  it("invokes codex exec --json - via stdin and parses delta and item.completed events without duplication", async () => {
    let capturedArgs: readonly string[] = [];
    const spawnDelta: SpawnFn = (cmd, args, opts) => {
      expect(cmd).toBe("codex");
      capturedArgs = args;
      expect(opts).toEqual({ shell: false, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
      return createFakeChild({
        onStdinWrite(_line, h) {
          queueMicrotask(() => {
            h.emitStdout(JSON.stringify({ type: "item.agent_message.delta", delta: "click " }));
            h.emitStdout(JSON.stringify({ type: "item.agent_message.delta", delta: "e2\n" }));
            h.emitStdout(
              JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "click e2\n" } }),
            );
            h.finish(0);
          });
        },
      }).child;
    };

    const chunks = await collect(
      streamCodexCli(
        { provider: "codex-cli", model: "gpt-5.1", cliModel: "gpt-5.1", bin: "codex" },
        { system: "SYS", messages: [{ role: "user", content: "GO" }], spawnFn: spawnDelta },
      ),
    );
    expect(capturedArgs).toEqual(["exec", "--json", "--model", "gpt-5.1", "-"]);
    expect(chunks).toEqual(["click ", "e2\n"]);

    const spawnCompletedOnly: SpawnFn = () =>
      createFakeChild({
        onStdinWrite(_line, h) {
          queueMicrotask(() => {
            h.emitStdout(
              JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: 'done "codex"\n' } }),
            );
            h.finish(0);
          });
        },
      }).child;

    expect(
      await collect(
        streamCodexCli(
          { provider: "codex-cli", model: "default", bin: "codex" },
          { system: "SYS", messages: [{ role: "user", content: "GO" }], spawnFn: spawnCompletedOnly },
        ),
      ),
    ).toEqual(['done "codex"\n']);
  });
});
