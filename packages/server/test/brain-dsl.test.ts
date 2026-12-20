import { describe, expect, it } from "vitest";
import {
  LineStreamParser,
  StreamDivergenceError,
  StreamGuard,
  dslCommandToLiveAction,
  parseDslLine,
  resolveTarget,
} from "../src/brain/dsl.js";

describe("brain DSL parser", () => {
  it("parses all supported single-line commands case-insensitively and strips bullets/numbers", () => {
    expect(parseDslLine('GOTO "https://example.com/search"')).toEqual({
      ok: true,
      command: { kind: "action", action: "goto", url: "https://example.com/search" },
    });

    expect(parseDslLine("- click e12")).toEqual({
      ok: true,
      command: { kind: "action", action: "click", target: { ref: "e12" } },
    });

    expect(parseDslLine('1. Click @"Continuar"')).toEqual({
      ok: true,
      command: { kind: "action", action: "click", target: { label: "Continuar" } },
    });

    expect(parseDslLine('fill e4 "hello \\"world\\""')).toEqual({
      ok: true,
      command: { kind: "action", action: "fill", target: { ref: "e4" }, value: 'hello "world"' },
    });

    expect(parseDslLine('* fill @"Teléfono" "987654321"')).toEqual({
      ok: true,
      command: { kind: "action", action: "fill", target: { label: "Teléfono" }, value: "987654321" },
    });

    expect(parseDslLine('select e7 "V VALPARAÍSO"')).toEqual({
      ok: true,
      command: { kind: "action", action: "select", target: { ref: "e7" }, value: "V VALPARAÍSO" },
    });

    expect(parseDslLine('2) select @"Región" "V VALPARAÍSO"')).toEqual({
      ok: true,
      command: { kind: "action", action: "select", target: { label: "Región" }, value: "V VALPARAÍSO" },
    });

    expect(parseDslLine("press Enter")).toEqual({
      ok: true,
      command: { kind: "action", action: "press", key: "Enter" },
    });

    expect(parseDslLine("press e12 Enter")).toEqual({
      ok: true,
      command: { kind: "action", action: "press", key: "Enter", target: { ref: "e12" } },
    });

    expect(parseDslLine('press @"Buscar" Enter')).toEqual({
      ok: true,
      command: { kind: "action", action: "press", key: "Enter", target: { label: "Buscar" } },
    });

    expect(parseDslLine("scroll down 500")).toEqual({
      ok: true,
      command: { kind: "action", action: "scroll", direction: "down", amount: 500 },
    });

    expect(parseDslLine("scroll up")).toEqual({
      ok: true,
      command: { kind: "action", action: "scroll", direction: "up" },
    });

    expect(parseDslLine("scroll top e3")).toEqual({
      ok: true,
      command: { kind: "action", action: "scroll", direction: "top", ref: "e3" },
    });

    expect(parseDslLine("scroll bottom")).toEqual({
      ok: true,
      command: { kind: "action", action: "scroll", direction: "bottom" },
    });

    expect(parseDslLine('wait "Resultados"')).toEqual({
      ok: true,
      command: { kind: "action", action: "wait", mode: "text", text: "Resultados" },
    });

    expect(parseDslLine("wait gone e12")).toEqual({
      ok: true,
      command: { kind: "action", action: "wait", mode: "gone", target: { ref: "e12" } },
    });

    expect(parseDslLine("wait settled")).toEqual({
      ok: true,
      command: { kind: "action", action: "wait", mode: "settled" },
    });

    expect(parseDslLine('handoff "Need user to complete 2FA"')).toEqual({
      ok: true,
      command: { kind: "handoff", reason: "Need user to complete 2FA" },
    });

    expect(parseDslLine('done "Found 3 flights"')).toEqual({
      ok: true,
      command: { kind: "done", summary: "Found 3 flights" },
    });
  });

  it("rejects unknown verbs and malformed lines cleanly", () => {
    expect(parseDslLine("")).toMatchObject({ ok: false });
    expect(parseDslLine("eval \"alert(1)\"")).toMatchObject({ ok: false });
    expect(parseDslLine("click")).toMatchObject({ ok: false });
    expect(parseDslLine('fill e1 "unterminated')).toMatchObject({ ok: false });
    expect(parseDslLine("scroll sideways 200")).toMatchObject({ ok: false });
    expect(parseDslLine("done")).toMatchObject({ ok: false });
    expect(parseDslLine('handoff ""')).toMatchObject({ ok: false });
  });
});

describe("resolveTarget & dslCommandToLiveAction", () => {
  const elements = [
    { ref: "e1", role: "textbox", name: "Correo electrónico", placeholder: "tu@correo.cl" },
    { ref: "e2", role: "button", name: "Continuar" },
    { ref: "e3", role: "button", name: "Continuar con Google" },
    { ref: "e4", role: "textbox", placeholder: "Buscar productos..." },
  ];

  it("passes direct refs through without scanning", () => {
    expect(resolveTarget("e12", elements)).toEqual({ ref: "e12" });
    expect(resolveTarget({ ref: "e2" }, elements)).toEqual({ ref: "e2" });
  });

  it("prefers exact case-insensitive match over substring match", () => {
    expect(resolveTarget({ label: "continuar" }, elements)).toEqual({ ref: "e2" });
    expect(resolveTarget({ label: "buscar productos" }, elements)).toEqual({ ref: "e4" });
  });

  it("falls back to Target locators when no snapshot element matches", () => {
    expect(resolveTarget({ label: "Iniciar sesión" }, elements)).toEqual({
      target: {
        locators: [
          { text: "Iniciar sesión" },
          { label: "Iniciar sesión" },
          { placeholder: "Iniciar sesión" },
        ],
      },
    });
  });

  it("converts parsed commands to valid LiveAction payloads", () => {
    const parsed = parseDslLine('fill @"Correo electrónico" "ana@test.cl"');
    expect(parsed.ok).toBe(true);
    if (!parsed.ok || parsed.command.kind !== "action") return;
    expect(dslCommandToLiveAction(parsed.command, elements)).toEqual({
      op: "fill",
      ref: "e1",
      value: "ana@test.cl",
    });
  });
});

describe("StreamGuard & LineStreamParser", () => {
  it("yields complete lines immediately on newline and flushes remainder", () => {
    const parser = new LineStreamParser();
    expect(parser.feed("click ")).toEqual([]);
    expect(parser.feed("e1\nfi")).toEqual(["click e1"]);
    expect(parser.feed('ll e2 "hi"\n\n  done "ok"')).toEqual(['fill e2 "hi"']);
    expect(parser.flush()).toEqual(['done "ok"']);
    expect(parser.flush()).toEqual([]);
  });

  it("drops duplicate prefix chunks on retry attempts and emits only new suffix", () => {
    const parser = new LineStreamParser();
    expect(parser.feed("click e1\nfill ", 0)).toEqual(["click e1"]);

    // Retry attempt 1 replays already-emitted text then continues
    expect(parser.feed("click e1\n", 1)).toEqual([]);
    expect(parser.feed('fill e2 "abc"\n', 1)).toEqual(['fill e2 "abc"']);
    expect(parser.feed('done "ok"\n', 1)).toEqual(['done "ok"']);
  });

  it("rejects diverged retries with StreamDivergenceError", () => {
    const guard = new StreamGuard();
    expect(guard.push("click e1\n", 0)).toBe("click e1\n");
    expect(() => guard.push("click e9\n", 1)).toThrow(StreamDivergenceError);
  });

  it("ignores stale attempt numbers", () => {
    const guard = new StreamGuard();
    expect(guard.push("click e1\n", 2)).toBe("click e1\n");
    expect(guard.push("click e1\n", 1)).toBe("");
  });

  it("accepts unquoted, single-quoted, and backtick-wrapped goto URLs", () => {
    expect(parseDslLine("goto https://www.starken.cl/preemision")).toEqual({
      ok: true,
      command: { kind: "action", action: "goto", url: "https://www.starken.cl/preemision" },
    });
    expect(parseDslLine("goto 'https://www.starken.cl/preemision'")).toEqual({
      ok: true,
      command: { kind: "action", action: "goto", url: "https://www.starken.cl/preemision" },
    });
    expect(parseDslLine("goto `https://www.starken.cl/preemision`")).toEqual({
      ok: true,
      command: { kind: "action", action: "goto", url: "https://www.starken.cl/preemision" },
    });
  });
});
