import { z } from "zod";

/**
 * Local streaming Brain schemas (`browser_run_goal`).
 * See odd/tasks/realtime-push-brain.md and odd/tasks/brain-subscription-zero-config.md.
 */

export const BrainProviderSchema = z.enum([
  "auto",
  "agy-cli",
  "claude-cli",
  "codex-cli",
  "mcp-sampling",
  "gemini",
  "openai",
  "anthropic",
]);

export const BrainEffortSchema = z.enum(["low", "medium", "high", "xhigh"]);

export const RunGoalInputSchema = z.strictObject({
  goal: z.string().min(1).max(4000),
  url: z.string().min(1).max(2048).optional(),
  tabId: z.int().nonnegative().optional(),
  browser: z.string().min(1).max(64).optional(),
  maxTurns: z.int().min(1).max(40).optional(),
  maxSeconds: z.int().min(5).max(300).optional(),
  provider: BrainProviderSchema.optional(),
  model: z.string().min(1).max(128).optional(),
  effort: BrainEffortSchema.optional(),
});

export const GoalStatusSchema = z.enum(["done", "handoff_required", "max_turns", "timeout", "stuck", "error"]);

export const GoalStepRecordSchema = z.strictObject({
  turn: z.int().positive(),
  line: z.string(),
  outcome: z.enum(["ok", "handoff", "error", "skipped"]),
  detail: z.string().optional(),
});

export const GoalResultSchema = z.strictObject({
  status: GoalStatusSchema,
  summary: z.string(),
  reason: z.string().optional(),
  tabId: z.int().nonnegative().optional(),
  url: z.string().optional(),
  turns: z.int().nonnegative(),
  stepsExecuted: z.int().nonnegative(),
  elapsedMs: z.int().nonnegative(),
  provider: z.string(),
  model: z.string(),
  actions: z.array(GoalStepRecordSchema),
  lastSnapshot: z.record(z.string(), z.unknown()).optional(),
});

export type BrainProvider = z.infer<typeof BrainProviderSchema>;
export type ResolvedBrainProvider = Exclude<BrainProvider, "auto">;
export type BrainEffort = z.infer<typeof BrainEffortSchema>;
export type RunGoalInput = z.infer<typeof RunGoalInputSchema>;
export type GoalStatus = z.infer<typeof GoalStatusSchema>;
export type GoalStepRecord = z.infer<typeof GoalStepRecordSchema>;
export type GoalResult = z.infer<typeof GoalResultSchema>;
