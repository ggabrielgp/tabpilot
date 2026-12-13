import { z } from "zod";
import { isHostInDomain, type Param, type Recipe } from "./recipe.js";

/** String formats we enforce; any other `format` is advertised to the agent only. */
const STRING_FORMATS: Record<string, () => z.ZodType<string>> = {
  date: () => z.iso.date(),
  "date-time": () => z.iso.datetime({ offset: true }),
  email: () => z.email(),
  uri: () => z.url(),
};

/** Lone UTF-16 surrogates cannot be URL-encoded or sent reliably to a page. */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const wellFormed = (schema: z.ZodType<string>) => schema.refine((s) => !LONE_SURROGATE.test(s), { message: "must be well-formed Unicode" });

function paramSchema(param: Param): z.ZodType {
  switch (param.type) {
    case "string": {
      if (param.enum) return z.enum(param.enum as [string, ...string[]]);
      return wellFormed(param.format && STRING_FORMATS[param.format] ? STRING_FORMATS[param.format]!() : z.string());
    }
    case "number": {
      const values = param.enum;
      return values ? z.number().refine((n) => values.includes(n), { message: `must be one of ${values.join(", ")}` }) : z.number();
    }
    case "boolean":
      return z.boolean();
  }
}

/** Validates tool-call arguments against a recipe's params: all required, no extras. */
export function recipeArgsSchema(recipe: Pick<Recipe, "params">) {
  return z.strictObject(Object.fromEntries(Object.entries(recipe.params).map(([name, p]) => [name, paramSchema(p)])));
}

export type RecipeArgs = Record<string, string | number | boolean>;

/**
 * Replaces `{param}` placeholders in one pass (substituted text is never
 * re-expanded). With `encode`, values are URL-encoded so they cannot change
 * the URL structure (host, path, query separators).
 */
export function fillTemplate(template: string, args: Record<string, unknown>, { encode = false } = {}): string {
  return template.replace(/\{([^{}]*)\}/g, (_, name: string) => {
    if (!Object.hasOwn(args, name)) throw new Error(`no argument for placeholder {${name}}`);
    const value = String(args[name]);
    return encode ? encodeURIComponent(value) : value;
  });
}

/** Security rule for every URL the player navigates to or lands on. */
export function navigationUrlProblem(url: string, domain: string): string | undefined {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return "url must be an absolute http(s) URL";
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return "url must be an absolute http(s) URL";
  if (!isHostInDomain(parsed.hostname, domain)) {
    return `host "${parsed.hostname}" is outside the recipe domain "${domain}"`;
  }
  return undefined;
}
