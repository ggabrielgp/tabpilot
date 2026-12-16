import { z } from "zod";
import { StepSchema, TargetSchema } from "./recipe.js";

/**
 * Live browser agent protocol schemas (V2 Milestone 1).
 * See docs/ARCHITECTURE-V2.md and odd/tasks/v2-live-agent.md.
 */

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function isWellFormedUnicode(value: string): boolean {
  const fn = (value as unknown as { isWellFormed?: () => boolean }).isWellFormed;
  return typeof fn === "function" ? fn.call(value) : !LONE_SURROGATE.test(value);
}

/**
 * Security boundary (S4): live navigation accepts only absolute http(s) URLs.
 * Rejects whitespace, control characters, backslashes, and non-http(s) schemes
 * (file:, javascript:, about:, chrome:, moz-extension:, data:, etc.).
 */
export function httpUrlProblem(url: string): string | undefined {
  if (url.length === 0) return "url must be an absolute http(s) URL";
  if (/[\s\\\u0000-\u001f\u007f]/.test(url)) {
    return "url must not contain whitespace, control characters or backslashes";
  }
  if (!/^https?:\/\/[^/?#]+/i.test(url)) {
    return "url must be an absolute http(s) URL";
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return "url must be an absolute http(s) URL";
  }
  if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || !parsed.hostname) {
    return "url must be an absolute http(s) URL";
  }
  return undefined;
}

export const HttpUrlSchema = z.string().superRefine((url, ctx) => {
  const problem = httpUrlProblem(url);
  if (problem) ctx.addIssue({ code: "custom", message: problem });
});

export const LiveRefSchema = z.string().regex(/^e[1-9][0-9]{0,4}$/, "ref must match e1..e99999");

const WellFormedStringSchema = z.string().refine(isWellFormedUnicode, {
  message: "value must be well-formed Unicode",
});

export const LiveActionSchema = z
  .discriminatedUnion("op", [
    z.strictObject({
      op: z.literal("goto"),
      url: HttpUrlSchema,
    }),
    z.strictObject({
      op: z.literal("click"),
      ref: LiveRefSchema.optional(),
      target: TargetSchema.optional(),
    }),
    z.strictObject({
      op: z.literal("fill"),
      ref: LiveRefSchema.optional(),
      target: TargetSchema.optional(),
      value: WellFormedStringSchema,
    }),
    z.strictObject({
      op: z.literal("select"),
      ref: LiveRefSchema.optional(),
      target: TargetSchema.optional(),
      value: z.string(),
    }),
    z.strictObject({
      op: z.literal("press"),
      key: z.string().min(1).max(32),
      ref: LiveRefSchema.optional(),
      target: TargetSchema.optional(),
    }),
    z.strictObject({
      op: z.literal("scroll"),
      direction: z.enum(["up", "down", "top", "bottom"]),
      amount: z.int().positive().max(10_000).optional(),
      ref: LiveRefSchema.optional(),
    }),
    z.strictObject({
      op: z.literal("waitFor"),
      ref: LiveRefSchema.optional(),
      target: TargetSchema.optional(),
      text: z.string().min(1).max(200).optional(),
      /** Wait for the ref/target/text to disappear (or stop being visible) instead of appear. */
      gone: z.boolean().optional(),
      /** Wait for the page to settle: loaded, DOM quiet and no navigation pending. Used alone. */
      settled: z.literal(true).optional(),
      timeoutMs: z.int().positive().max(30_000).optional(),
    }),
  ])
  .superRefine((action, ctx) => {
    if ((action.op === "click" || action.op === "fill" || action.op === "select") && !action.ref && !action.target) {
      ctx.addIssue({
        code: "custom",
        message: `${action.op} action requires at least one of ref or target`,
      });
    }
    if (action.op === "waitFor") {
      const hasCondition = Boolean(action.ref || action.target || action.text);
      if (action.settled) {
        if (hasCondition || action.gone !== undefined) {
          ctx.addIssue({
            code: "custom",
            message: "waitFor settled cannot be combined with ref, target, text, or gone",
          });
        }
      } else if (!hasCondition) {
        ctx.addIssue({
          code: "custom",
          message: action.gone
            ? "waitFor gone requires at least one of ref, target, or text"
            : "waitFor action requires at least one of ref, target, text, or settled",
        });
      }
    }
  });

/**
 * Options that shape a snapshot (browser_snapshot, and the snapshot browser_act returns).
 * Compact is the default: interactive elements only, no bbox, empty fields omitted.
 * `mode: "full"` (or `includeBbox: true` with `interactiveOnly: false`) restores the verbose output.
 */
const SnapshotShapeFields = {
  maxElements: z.int().min(1).max(300).optional(),
  includeText: z.boolean().optional(),
  includeBbox: z.boolean().optional(),
  interactiveOnly: z.boolean().optional(),
  mode: z.enum(["compact", "full"]).optional(),
};

/**
 * What browser_act returns after the batch: `true`/`"diff"` (default) a diff against the last
 * snapshot the agent received when one applies (full otherwise), `"full"` always a full
 * snapshot, `false` no snapshot.
 */
export const SnapshotAfterSchema = z.union([z.boolean(), z.enum(["diff", "full"])]);

export const BrowserCommandSchema = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("open"),
    url: HttpUrlSchema,
    newTab: z.boolean().optional(),
  }),
  z.strictObject({
    action: z.literal("tabs"),
  }),
  z.strictObject({
    action: z.literal("close"),
    tabId: z.int().positive(),
    force: z.boolean().optional(),
  }),
  z.strictObject({
    action: z.literal("release"),
    tabId: z.int().positive().optional(),
  }),
  z.strictObject({
    action: z.literal("snapshot"),
    tabId: z.int().positive().optional(),
    ...SnapshotShapeFields,
  }),
  z.strictObject({
    action: z.literal("act"),
    tabId: z.int().positive().optional(),
    actions: z.array(LiveActionSchema).min(1).max(20),
    visual: z.boolean().optional(),
    snapshotAfter: SnapshotAfterSchema.optional(),
    ...SnapshotShapeFields,
  }),
  z.strictObject({
    action: z.literal("screenshot"),
    tabId: z.int().positive().optional(),
    quality: z.int().min(20).max(95).optional(),
  }),
  z.strictObject({
    action: z.literal("wait_for_human"),
    tabId: z.int().positive().optional(),
    reason: z.string().min(1).max(300),
    mode: z.enum(["notify", "block"]).optional(),
    timeoutMs: z.int().positive().max(300_000).optional(),
  }),
  z.strictObject({
    action: z.literal("get_trace"),
    tabId: z.int().positive().optional(),
  }),
]);

/**
 * Progress a live content script reports (fire-and-forget) right after a click or
 * key press, i.e. an action that may start a full-page navigation and unload the
 * script before it can reply. It tells the background how many actions of the batch
 * already ran so the rest can resume on the new page (S4).
 */
export const LIVE_PROGRESS_MESSAGE_TYPE = "tabpilot:live-progress";

export const LiveProgressMessageSchema = z.strictObject({
  type: z.literal(LIVE_PROGRESS_MESSAGE_TYPE),
  progressId: z.string().min(1).max(100),
  completedSteps: z.int().min(0).max(20),
  recordedSteps: z.array(StepSchema).max(20).optional(),
});

export const LIVE_TOOL_NAMES = [
  "browser_browsers",
  "browser_open",
  "browser_tabs",
  "browser_close",
  "browser_release",
  "browser_snapshot",
  "browser_act",
  "browser_screenshot",
  "browser_wait_for_human",
  "browser_get_trace",
  "browser_save_recipe",
  "browser_run_goal",
] as const;

export const LocaleSchema = z.enum(["en", "es"]);

export const BrowserPromptTypeSchema = z.enum(["geolocation", "notifications"]);

export const UserConfigSchema = z.strictObject({
  locale: LocaleSchema.default("en"),
  keepTabsOpen: z.boolean().default(false),
  pauseOnBrowserPrompts: z.boolean().default(true),
  showVisualOverlay: z.boolean().default(true),
  autoLearnRecipes: z.boolean().default(true),
});

export type SnapshotAfter = z.infer<typeof SnapshotAfterSchema>;
export type LiveRef = z.infer<typeof LiveRefSchema>;
export type LiveAction = z.infer<typeof LiveActionSchema>;
export type LiveProgressMessage = z.infer<typeof LiveProgressMessageSchema>;
export type BrowserCommand = z.infer<typeof BrowserCommandSchema>;
export type LiveToolName = (typeof LIVE_TOOL_NAMES)[number];
export type Locale = z.infer<typeof LocaleSchema>;
export type BrowserPromptType = z.infer<typeof BrowserPromptTypeSchema>;
export type UserConfig = z.output<typeof UserConfigSchema>;
export type UserConfigInput = z.input<typeof UserConfigSchema>;
