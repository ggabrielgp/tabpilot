import { z } from "zod";

/**
 * Recipe format v0: a declarative, replayable description of a browser task
 * that the MCP server exposes as one tool. See docs/BRIEF.md.
 */

/** MCP tool names: snake_case, starting with a letter, at most 64 chars. */
export const TOOL_NAME_PATTERN = /^[a-z][a-z0-9_]{0,63}$/;
const TOOL_NAME = TOOL_NAME_PATTERN;
/** Param names must be identifiers so `{name}` placeholders stay unambiguous. */
const PARAM_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** Bare lowercase hostname: no scheme, port or path. */
const HOSTNAME =
  /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;
/** `{param}` placeholders inside step values and goto URLs. */
const PLACEHOLDER = /\{([^{}]*)\}/g;
const HAS_PARAM_PLACEHOLDER = /\{[A-Za-z_][A-Za-z0-9_]*\}/;

const nonEmpty = z.string().min(1);

/**
 * One way to find an element. Each locator holds exactly one strategy; the
 * player tries a target's locators in order (role, label, placeholder, text,
 * then CSS as last resort).
 */
export const LocatorSchema = z.union([
  z.strictObject({ role: nonEmpty, name: nonEmpty.optional() }),
  z.strictObject({ label: nonEmpty }),
  z.strictObject({ placeholder: nonEmpty }),
  z.strictObject({ text: nonEmpty }),
  z.strictObject({ css: nonEmpty }),
]);

export const TargetSchema = z.strictObject({
  locators: z.array(LocatorSchema).min(1),
  /** Plain-language description kept for future AI-assisted self-repair. */
  context: z.string().optional(),
});

export const StepSchema = z.discriminatedUnion("op", [
  z.strictObject({ op: z.literal("goto"), url: nonEmpty }),
  z.strictObject({ op: z.literal("fill"), target: TargetSchema, value: z.string() }),
  z.strictObject({ op: z.literal("click"), target: TargetSchema }),
  z.strictObject({ op: z.literal("select"), target: TargetSchema, value: z.string() }),
  z.strictObject({
    op: z.literal("waitFor"),
    target: TargetSchema,
    timeoutMs: z.int().positive().optional(),
  }),
]);

export const ParamSchema = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("string"),
    description: z.string().optional(),
    format: nonEmpty.optional(),
    enum: z.array(z.string()).min(1).optional(),
  }),
  z.strictObject({
    type: z.literal("number"),
    description: z.string().optional(),
    enum: z.array(z.number()).min(1).optional(),
  }),
  z.strictObject({ type: z.literal("boolean"), description: z.string().optional() }),
]);

export const ExtractSchema = z.strictObject({
  target: TargetSchema,
  /** Extract every match instead of the first one. */
  many: z.boolean().default(false),
  /** Field name → CSS selector relative to each matched element. */
  fields: z.record(nonEmpty, nonEmpty).optional(),
});

export const RecipeMetaSchema = z.strictObject({
  source: z.enum(["manual", "auto"]).default("manual"),
  createdAt: z.iso.datetime().optional(),
  lastUsedAt: z.iso.datetime().optional(),
  useCount: z.int().nonnegative().default(0),
  failCount: z.int().nonnegative().default(0),
});

export const RecipeSchema = z
  .strictObject({
    version: z.literal(0),
    name: z.string().regex(TOOL_NAME, "name must be snake_case, start with a letter, max 64 chars"),
    description: nonEmpty,
    domain: z.string().regex(HOSTNAME, "domain must be a bare lowercase hostname"),
    effects: z.enum(["read-only", "side-effects"]),
    params: z.record(z.string().regex(PARAM_NAME, "param name must be an identifier"), ParamSchema),
    steps: z.array(StepSchema).min(1),
    extract: ExtractSchema,
    meta: RecipeMetaSchema.optional(),
  })
  .superRefine((recipe, ctx) => {
    const declared = new Set(Object.keys(recipe.params));
    const isAuto = recipe.meta?.source === "auto";

    const checkPlaceholders = (text: string, path: (string | number)[]) => {
      for (const [, param] of text.matchAll(PLACEHOLDER)) {
        if (!declared.has(param!)) {
          ctx.addIssue({ code: "custom", path, message: `placeholder {${param}} is not a declared param` });
        }
      }
    };

    recipe.steps.forEach((step, index) => {
      if (step.op === "goto") {
        const path = ["steps", index, "url"];
        checkPlaceholders(step.url, path);
        const problem = gotoDomainProblem(step.url, recipe.domain);
        if (problem) ctx.addIssue({ code: "custom", path, message: problem });
      } else if (step.op === "fill" || step.op === "select") {
        const valuePath = ["steps", index, "value"];
        checkPlaceholders(step.value, valuePath);
        if (isAuto && step.value.trim().length > 0 && !HAS_PARAM_PLACEHOLDER.test(step.value)) {
          ctx.addIssue({
            code: "custom",
            path: valuePath,
            message: "auto-learned recipes must parameterize fill/select values with {param} instead of hardcoded literals",
          });
        }
      }
    });
  });

export type Locator = z.infer<typeof LocatorSchema>;
export type Target = z.infer<typeof TargetSchema>;
export type Step = z.infer<typeof StepSchema>;
export type Param = z.infer<typeof ParamSchema>;
export type Extract = z.infer<typeof ExtractSchema>;
export type RecipeMeta = z.output<typeof RecipeMetaSchema>;
export type Recipe = z.output<typeof RecipeSchema>;

/** True when `host` is `domain` itself or one of its subdomains. */
export function isHostInDomain(host: string, domain: string): boolean {
  return host === domain || host.endsWith(`.${domain}`);
}

/** Security rule: a recipe only navigates within its recorded domain. */
function gotoDomainProblem(url: string, domain: string): string | undefined {
  // The WHATWG parser trims whitespace, drops tabs/newlines, treats "\" as "/"
  // and accepts "https:host". Rejecting those inputs and requiring a literal
  // "http(s)://" prefix makes the authority we inspect here the same one the
  // parser (and the browser at replay time) will use.
  if (/[\s\\\u0000-\u001f\u007f]/.test(url)) {
    return "goto url must not contain whitespace, control characters or backslashes";
  }
  const authority = /^https?:\/\/([^/?#]+)/i.exec(url)?.[1];
  if (authority === undefined) return "goto url must be an absolute http(s) URL";
  // Covers host, port and userinfo; checked before parsing, which may percent-encode braces.
  if (/[{}]/.test(authority)) return "goto host must not contain placeholders";

  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return "goto url must be an absolute http(s) URL";
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return "goto url must be an absolute http(s) URL";
  }
  if (!isHostInDomain(parsed.hostname, domain)) {
    return `goto host "${parsed.hostname}" is outside the recipe domain "${domain}"`;
  }
  return undefined;
}
