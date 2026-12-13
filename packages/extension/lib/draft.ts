import {
  RecipeSchema,
  TOOL_NAME_PATTERN,
  isHostInDomain,
  type Extract,
  type Locator,
  type Param,
  type Recipe,
  type Step,
  type Target,
} from "@tabpilot/shared";

const PARAM_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SINGLE_PLACEHOLDER = /^\{([A-Za-z_][A-Za-z0-9_]*)\}$/;
const ANY_PLACEHOLDER = /\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

export type Effects = Recipe["effects"];

export interface RecipeDraft {
  name: string;
  description: string;
  domain: string;
  effects: Effects;
  params: Record<string, Param>;
  /** Original literal values captured before parameterization (for revert or testing). */
  paramSamples: Record<string, string>;
  steps: Step[];
  extract: Extract | null;
}

function parseHttpUrl(url: string): URL | null {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed;
  } catch {
    return null;
  }
}

function toSnakeCase(raw: string): string {
  return raw
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .replace(/_+/g, "_");
}

/** Suggests a valid TOOL_NAME_PATTERN (`^[a-z][a-z0-9_]{0,63}$`) name from page title and domain. */
export function suggestRecipeName(title: string, domain: string): string {
  const fromTitle = toSnakeCase(title).replace(/^[^a-z]+/, "");
  if (fromTitle && TOOL_NAME_PATTERN.test(fromTitle.slice(0, 64))) {
    return fromTitle.slice(0, 64);
  }
  const fromDomain = toSnakeCase(domain).replace(/^[^a-z]+/, "");
  if (fromDomain) {
    const candidate = `${fromDomain}_recipe`.slice(0, 64).replace(/_+$/, "");
    if (TOOL_NAME_PATTERN.test(candidate)) return candidate;
  }
  return "new_recipe";
}

function locatorHint(locator: Locator): string | undefined {
  if ("label" in locator) return locator.label;
  if ("role" in locator && locator.name) return locator.name;
  if ("placeholder" in locator) return locator.placeholder;
  if ("text" in locator) return locator.text;
  if ("css" in locator) {
    const idOrAttr = /#([A-Za-z0-9_-]+)|name=["']([^"']+)["']/.exec(locator.css);
    return idOrAttr?.[1] ?? idOrAttr?.[2];
  }
  return undefined;
}

/** Suggests a unique, valid parameter identifier derived from a step's locators. */
export function suggestParamName(step: Step, existing: Record<string, Param>): string {
  let base = "param";
  if ("target" in step) {
    for (const loc of step.target.locators) {
      const hint = locatorHint(loc);
      if (!hint) continue;
      const slug = toSnakeCase(hint).replace(/^[^a-z]+/, "");
      if (slug && PARAM_NAME_PATTERN.test(slug)) {
        base = slug.slice(0, 32);
        break;
      }
    }
  }
  if (!(base in existing)) return base;
  let n = 2;
  while (`${base}_${n}` in existing) n += 1;
  return `${base}_${n}`;
}

export function createEmptyDraft(url?: string, title = ""): RecipeDraft {
  const parsed = url ? parseHttpUrl(url) : null;
  const domain = parsed ? parsed.hostname.toLowerCase() : "";
  const steps: Step[] = parsed ? [{ op: "goto", url: parsed.href }] : [];
  return {
    name: domain || title ? suggestRecipeName(title, domain) : "",
    description: "",
    domain,
    effects: "read-only",
    params: {},
    paramSamples: {},
    steps,
    extract: null,
  };
}

export function draftFromRecipe(recipe: Recipe): RecipeDraft {
  return {
    name: recipe.name,
    description: recipe.description,
    domain: recipe.domain,
    effects: recipe.effects,
    params: { ...recipe.params },
    paramSamples: {},
    steps: recipe.steps.map((s) => structuredClone(s)),
    extract: structuredClone(recipe.extract),
  };
}

function sameTarget(a: Target, b: Target): boolean {
  const cssA = a.locators.find((l) => "css" in l);
  const cssB = b.locators.find((l) => "css" in l);
  if (cssA && cssB) return cssA.css === cssB.css;
  return JSON.stringify(a.locators) === JSON.stringify(b.locators);
}

/**
 * Appends a recorded step to the draft:
 * - Enforces single-domain rule on `goto` steps (S4).
 * - Coalesces consecutive `fill` steps targeting the same element.
 * - Deduplicates consecutive identical `goto` URLs.
 */
export function appendRecordedStep(draft: RecipeDraft, step: Step): { draft: RecipeDraft; warning?: string } {
  if (step.op === "goto") {
    const parsed = parseHttpUrl(step.url);
    if (!parsed) {
      return { draft, warning: `Ignored non-http(s) navigation: ${step.url}` };
    }
    const host = parsed.hostname.toLowerCase();
    const domain = draft.domain || host;
    if (draft.domain && !isHostInDomain(host, draft.domain)) {
      return {
        draft,
        warning: `Ignored navigation to "${host}": outside recorded domain "${draft.domain}".`,
      };
    }
    const last = draft.steps[draft.steps.length - 1];
    if (last?.op === "goto" && last.url === parsed.href) {
      return { draft: { ...draft, domain } };
    }
    return { draft: { ...draft, domain, steps: [...draft.steps, { op: "goto", url: parsed.href }] } };
  }

  const last = draft.steps[draft.steps.length - 1];
  if (step.op === "fill" && last?.op === "fill" && sameTarget(last.target, step.target)) {
    const steps = [...draft.steps.slice(0, -1), step];
    return { draft: { ...draft, steps } };
  }

  return { draft: { ...draft, steps: [...draft.steps, step] } };
}

export function removeStep(draft: RecipeDraft, index: number): RecipeDraft {
  if (index < 0 || index >= draft.steps.length) return draft;
  const steps = draft.steps.filter((_, i) => i !== index);
  return { ...draft, steps };
}

export function addWaitForStep(draft: RecipeDraft, target: Target, timeoutMs?: number): RecipeDraft {
  const step: Step = timeoutMs ? { op: "waitFor", target, timeoutMs } : { op: "waitFor", target };
  return { ...draft, steps: [...draft.steps, step] };
}

function isParamReferenced(steps: Step[], name: string): boolean {
  for (const step of steps) {
    const text = step.op === "goto" ? step.url : step.op === "fill" || step.op === "select" ? step.value : "";
    for (const match of text.matchAll(ANY_PLACEHOLDER)) {
      if (match[1] === name) return true;
    }
  }
  return false;
}

export function parameterizeStep(
  draft: RecipeDraft,
  stepIndex: number,
  paramName: string,
  param: Param = { type: "string" },
): { ok: true; draft: RecipeDraft } | { ok: false; error: string } {
  if (!PARAM_NAME_PATTERN.test(paramName)) {
    return { ok: false, error: `Invalid parameter name "${paramName}": use letters, digits, and underscores.` };
  }
  const step = draft.steps[stepIndex];
  if (!step || (step.op !== "fill" && step.op !== "select")) {
    return { ok: false, error: "Only fill and select steps can be parameterized directly." };
  }
  const existingSample = SINGLE_PLACEHOLDER.test(step.value) ? undefined : step.value;
  const nextStep: Step = { ...step, value: `{${paramName}}` };
  const steps = draft.steps.map((s, i) => (i === stepIndex ? nextStep : s));
  const params = { ...draft.params, [paramName]: param };
  const paramSamples =
    existingSample !== undefined ? { ...draft.paramSamples, [paramName]: existingSample } : { ...draft.paramSamples };
  return { ok: true, draft: { ...draft, steps, params, paramSamples } };
}

export function unparameterizeStep(draft: RecipeDraft, stepIndex: number): RecipeDraft {
  const step = draft.steps[stepIndex];
  if (!step || (step.op !== "fill" && step.op !== "select")) return draft;
  const match = SINGLE_PLACEHOLDER.exec(step.value);
  if (!match) return draft;
  const name = match[1]!;
  const restoredValue = draft.paramSamples[name] ?? "";
  const steps = draft.steps.map((s, i) => (i === stepIndex ? { ...step, value: restoredValue } : s));
  const params = { ...draft.params };
  if (!isParamReferenced(steps, name)) {
    delete params[name];
  }
  return { ...draft, steps, params };
}

export function setParam(
  draft: RecipeDraft,
  name: string,
  param: Param,
): { ok: true; draft: RecipeDraft } | { ok: false; error: string } {
  if (!PARAM_NAME_PATTERN.test(name)) {
    return { ok: false, error: `Invalid parameter name "${name}".` };
  }
  return { ok: true, draft: { ...draft, params: { ...draft.params, [name]: param } } };
}

export function removeParam(draft: RecipeDraft, name: string): RecipeDraft {
  if (!(name in draft.params)) return draft;
  const params = { ...draft.params };
  delete params[name];
  return { ...draft, params };
}

/** Validates the draft against RecipeSchema v0 and returns a saveable Recipe or human-readable errors. */
export function buildRecipe(draft: RecipeDraft): { ok: true; recipe: Recipe } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  if (!draft.extract) {
    errors.push("extract: pick a result region on the page before saving.");
  }
  const candidate = {
    version: 0 as const,
    name: draft.name.trim(),
    description: draft.description.trim(),
    domain: draft.domain.trim().toLowerCase(),
    effects: draft.effects,
    params: draft.params,
    steps: draft.steps,
    extract: draft.extract ?? undefined,
  };
  const parsed = RecipeSchema.safeParse(candidate);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      const path = issue.path.join(".") || "recipe";
      if (path === "extract" && !draft.extract) continue;
      errors.push(`${path}: ${issue.message}`);
    }
    return { ok: false, errors };
  }
  return { ok: true, recipe: parsed.data };
}
