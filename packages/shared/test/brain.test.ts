import { describe, expect, it } from "vitest";
import {
  BrainEffortSchema,
  BrainProviderSchema,
  GoalResultSchema,
  GoalStatusSchema,
  GoalStepRecordSchema,
  RunGoalInputSchema,
  type BrainEffort,
  type BrainProvider,
  type GoalResult,
  type GoalStatus,
  type GoalStepRecord,
  type RunGoalInput,
} from "../src/index.js";

describe("BrainProviderSchema", () => {
  it.each([
    "auto",
    "agy-cli",
    "claude-cli",
    "codex-cli",
    "mcp-sampling",
    "gemini",
    "openai",
    "anthropic",
  ] as const)("accepts provider %s", (provider) => {
    const parsed: BrainProvider = BrainProviderSchema.parse(provider);
    expect(parsed).toBe(provider);
  });

  it.each(["", "ollama", "GEMINI", "claude", "local", "agy", "codex"])("rejects unknown provider %j", (provider) => {
    expect(BrainProviderSchema.safeParse(provider).success).toBe(false);
  });
});

describe("BrainEffortSchema", () => {
  it.each(["low", "medium", "high", "xhigh"] as const)("accepts effort %s", (effort) => {
    const parsed: BrainEffort = BrainEffortSchema.parse(effort);
    expect(parsed).toBe(effort);
  });

  it.each(["", "off", "none", "max", "MEDIUM"])("rejects invalid effort %j", (effort) => {
    expect(BrainEffortSchema.safeParse(effort).success).toBe(false);
  });
});

describe("RunGoalInputSchema", () => {
  it("accepts minimal and full valid inputs", () => {
    const minimal: RunGoalInput = { goal: "Find the cheapest flight to SCL" };
    expect(RunGoalInputSchema.parse(minimal)).toEqual(minimal);

    const full: RunGoalInput = {
      goal: "a".repeat(4000),
      url: "https://example.com",
      tabId: 0,
      browser: "firefox",
      maxTurns: 40,
      maxSeconds: 300,
      provider: "gemini",
      model: "gemini-2.5-flash",
      effort: "medium",
    };
    expect(RunGoalInputSchema.parse(full)).toEqual(full);
    expect(RunGoalInputSchema.parse({ goal: "x", maxTurns: 1, maxSeconds: 5 })).toEqual({
      goal: "x",
      maxTurns: 1,
      maxSeconds: 5,
    });
  });

  it("rejects out-of-bounds values, invalid types, and extra keys", () => {
    expect(RunGoalInputSchema.safeParse({ goal: "" }).success).toBe(false);
    expect(RunGoalInputSchema.safeParse({ goal: "a".repeat(4001) }).success).toBe(false);
    expect(RunGoalInputSchema.safeParse({ goal: "ok", url: "" }).success).toBe(false);
    expect(RunGoalInputSchema.safeParse({ goal: "ok", url: "u".repeat(2049) }).success).toBe(false);
    expect(RunGoalInputSchema.safeParse({ goal: "ok", tabId: -1 }).success).toBe(false);
    expect(RunGoalInputSchema.safeParse({ goal: "ok", tabId: 1.5 }).success).toBe(false);
    expect(RunGoalInputSchema.safeParse({ goal: "ok", browser: "" }).success).toBe(false);
    expect(RunGoalInputSchema.safeParse({ goal: "ok", browser: "b".repeat(65) }).success).toBe(false);
    expect(RunGoalInputSchema.safeParse({ goal: "ok", maxTurns: 0 }).success).toBe(false);
    expect(RunGoalInputSchema.safeParse({ goal: "ok", maxTurns: 41 }).success).toBe(false);
    expect(RunGoalInputSchema.safeParse({ goal: "ok", maxTurns: 2.5 }).success).toBe(false);
    expect(RunGoalInputSchema.safeParse({ goal: "ok", maxSeconds: 4 }).success).toBe(false);
    expect(RunGoalInputSchema.safeParse({ goal: "ok", maxSeconds: 301 }).success).toBe(false);
    expect(RunGoalInputSchema.safeParse({ goal: "ok", maxSeconds: 10.5 }).success).toBe(false);
    expect(RunGoalInputSchema.safeParse({ goal: "ok", provider: "unknown" }).success).toBe(false);
    expect(RunGoalInputSchema.safeParse({ goal: "ok", model: "" }).success).toBe(false);
    expect(RunGoalInputSchema.safeParse({ goal: "ok", model: "m".repeat(129) }).success).toBe(false);
    expect(RunGoalInputSchema.safeParse({ goal: "ok", effort: "turbo" }).success).toBe(false);
    expect(RunGoalInputSchema.safeParse({ goal: "ok", extra: true }).success).toBe(false);
  });
});

describe("GoalStatusSchema and GoalStepRecordSchema", () => {
  it.each(["done", "handoff_required", "max_turns", "timeout", "stuck", "error"] as const)(
    "accepts goal status %s",
    (status) => {
      const parsed: GoalStatus = GoalStatusSchema.parse(status);
      expect(parsed).toBe(status);
    },
  );

  it("rejects unknown goal status", () => {
    expect(GoalStatusSchema.safeParse("cancelled").success).toBe(false);
  });

  it("validates step records strictly", () => {
    const okStep: GoalStepRecord = { turn: 1, line: 'click @"Search"', outcome: "ok" };
    expect(GoalStepRecordSchema.parse(okStep)).toEqual(okStep);

    const handoffStep: GoalStepRecord = {
      turn: 2,
      line: 'fill @"Password" "secret"',
      outcome: "handoff",
      detail: "password field requires human input",
    };
    expect(GoalStepRecordSchema.parse(handoffStep)).toEqual(handoffStep);

    for (const outcome of ["ok", "handoff", "error", "skipped"] as const) {
      expect(GoalStepRecordSchema.safeParse({ turn: 1, line: "wait", outcome }).success).toBe(true);
    }

    expect(GoalStepRecordSchema.safeParse({ turn: 0, line: "click", outcome: "ok" }).success).toBe(false);
    expect(GoalStepRecordSchema.safeParse({ turn: -1, line: "click", outcome: "ok" }).success).toBe(false);
    expect(GoalStepRecordSchema.safeParse({ turn: 1.5, line: "click", outcome: "ok" }).success).toBe(false);
    expect(GoalStepRecordSchema.safeParse({ turn: 1, line: "click", outcome: "failed" }).success).toBe(false);
    expect(GoalStepRecordSchema.safeParse({ ...okStep, extra: 1 }).success).toBe(false);
  });
});

describe("GoalResultSchema", () => {
  const baseResult: GoalResult = {
    status: "done",
    summary: "Completed search",
    turns: 2,
    stepsExecuted: 3,
    elapsedMs: 1450,
    provider: "gemini",
    model: "gemini-2.5-flash",
    actions: [{ turn: 1, line: 'click @"Search"', outcome: "ok" }],
  };

  it("accepts minimal and full goal results", () => {
    expect(GoalResultSchema.parse(baseResult)).toEqual(baseResult);

    const fullResult: GoalResult = {
      ...baseResult,
      status: "handoff_required",
      reason: "2FA required",
      tabId: 0,
      url: "https://example.com/2fa",
      turns: 0,
      stepsExecuted: 0,
      elapsedMs: 0,
      actions: [],
      lastSnapshot: { url: "https://example.com/2fa", elements: [] },
    };
    expect(GoalResultSchema.parse(fullResult)).toEqual(fullResult);
  });

  it("rejects invalid counts, status, types, and extra keys", () => {
    expect(GoalResultSchema.safeParse({ ...baseResult, status: "unknown" }).success).toBe(false);
    expect(GoalResultSchema.safeParse({ ...baseResult, tabId: -1 }).success).toBe(false);
    expect(GoalResultSchema.safeParse({ ...baseResult, turns: -1 }).success).toBe(false);
    expect(GoalResultSchema.safeParse({ ...baseResult, stepsExecuted: -1 }).success).toBe(false);
    expect(GoalResultSchema.safeParse({ ...baseResult, elapsedMs: -1 }).success).toBe(false);
    expect(GoalResultSchema.safeParse({ ...baseResult, elapsedMs: 12.5 }).success).toBe(false);
    expect(GoalResultSchema.safeParse({ ...baseResult, lastSnapshot: "bad" }).success).toBe(false);
    expect(GoalResultSchema.safeParse({ ...baseResult, extra: true }).success).toBe(false);
  });
});
