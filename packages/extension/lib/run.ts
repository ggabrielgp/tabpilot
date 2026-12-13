import {
  fillTemplate,
  navigationUrlProblem,
  recipeArgsSchema,
  type BridgeError,
  type Locator,
  type Recipe,
} from "@tabpilot/shared";
import type { PageCommand, PageResult } from "./page.js";

/** Browser tab operations the player needs; Firefox implements it, tests fake it. */
export interface TabDriver {
  /** Whether the user granted host access to the domain and its subdomains. */
  hasHostAccess(domain: string): Promise<boolean>;
  /** Opens a new background tab and resolves once it has loaded. */
  open(url: string): Promise<number>;
  navigate(tabId: number, url: string): Promise<void>;
  /** The tab's URL, or undefined when the extension cannot see it. */
  currentUrl(tabId: number): Promise<string | undefined>;
  /** Runs one command in the tab's current page; the page refuses it outside `domain`. */
  exec(tabId: number, command: PageCommand, domain: string): Promise<PageResult>;
  /** Waits for a navigation the last action may have started. */
  settle(tabId: number): Promise<void>;
  close(tabId: number): Promise<void>;
}

export type RunOutcome = { ok: true; result: unknown } | { ok: false; error: BridgeError };

type StepRef = { index: number; op: string };

const failure = (code: BridgeError["code"], message: string, step?: BridgeError["step"]): RunOutcome => ({
  ok: false,
  error: step ? { code, message, step } : { code, message },
});

class StepFailure extends Error {
  constructor(
    readonly code: BridgeError["code"],
    message: string,
    readonly step: NonNullable<BridgeError["step"]>,
  ) {
    super(message);
  }
}

const stepFailure = (code: BridgeError["code"], ref: StepRef, detail: string, locatorsTried: Locator[] = []) =>
  new StepFailure(code, `step ${ref.index} (${ref.op}) ${code === "domain_mismatch" ? "left the recipe domain" : "failed"}: ${detail}`, {
    ...ref,
    locatorsTried,
  });

/**
 * Replays a recipe (already schema-validated) in a new background tab, closed
 * afterwards. Open question 2: odd/tasks/t3-player.md L2. The domain is checked
 * before navigating, inside the page before each command, and after each step.
 */
export async function runRecipe(recipe: Recipe, rawArgs: unknown, driver: TabDriver): Promise<RunOutcome> {
  const parsed = recipeArgsSchema(recipe).safeParse(rawArgs);
  if (!parsed.success) {
    const details = parsed.error.issues.map((i) => `${i.path.join(".") || (i.code === "unrecognized_keys" ? i.keys.join(", ") : "(arguments)")}: ${i.message}`);
    return failure("invalid_request", `invalid arguments: ${details.join("; ")}`);
  }
  const args = parsed.data;
  if (recipe.effects !== "read-only") return failure("side_effects_refused", `recipe "${recipe.name}" has side effects`);
  try {
    if (!(await driver.hasHostAccess(recipe.domain))) {
      return failure("permission_required", `TabPilot has no access to ${recipe.domain}: allow it in about:addons → TabPilot → Permissions`);
    }
  } catch (error) {
    return failure("internal", (error as Error).message);
  }

  const steps = recipe.steps;
  const first = steps[0]!;
  const startRef: StepRef = { index: 0, op: first.op === "goto" ? "goto" : "open" };
  const urlFor = (template: string, ref: StepRef) => {
    const url = fillTemplate(template, args, { encode: true });
    const problem = navigationUrlProblem(url, recipe.domain);
    if (problem) throw new StepFailure("domain_mismatch", `step ${ref.index} (${ref.op}) rejected: ${problem}`, { ...ref, locatorsTried: [] });
    return url;
  };

  let tabId: number;
  try {
    const startUrl = first.op === "goto" ? urlFor(first.url, startRef) : urlFor(`https://${recipe.domain}/`, startRef);
    tabId = await driver.open(startUrl);
  } catch (error) {
    if (error instanceof StepFailure) return failure(error.code, error.message, error.step);
    return failure("step_failed", `step 0 (${startRef.op}) failed: ${(error as Error).message}`, { ...startRef, locatorsTried: [] });
  }

  let current: StepRef = startRef;
  try {
    const checkDomain = async () => {
      const problem = navigationUrlProblem((await driver.currentUrl(tabId)) ?? "", recipe.domain);
      if (problem) throw stepFailure("domain_mismatch", current, problem);
    };
    const exec = async (command: PageCommand) => {
      const result = await driver.exec(tabId, command, recipe.domain);
      if (result.ok) return result.value;
      if (result.offDomain) throw stepFailure("domain_mismatch", current, result.message);
      throw stepFailure("step_failed", current, result.message, result.locatorsTried as Locator[]);
    };

    await checkDomain();
    for (const [index, step] of steps.entries()) {
      current = { index, op: step.op };
      if (index === 0 && step.op === "goto") continue; // already opened
      switch (step.op) {
        case "goto":
          await driver.navigate(tabId, urlFor(step.url, current));
          break;
        case "fill":
        case "select":
          await exec({ kind: step.op, target: step.target, value: fillTemplate(step.value, args) });
          break;
        case "click":
          await exec({ kind: "click", target: step.target });
          await driver.settle(tabId);
          break;
        case "waitFor":
          await exec(step.timeoutMs ? { kind: "waitFor", target: step.target, timeoutMs: step.timeoutMs } : { kind: "waitFor", target: step.target });
          break;
      }
      await checkDomain();
    }
    current = { index: steps.length, op: "extract" };
    const result = await exec({ kind: "extract", extract: recipe.extract });
    await checkDomain();
    return { ok: true, result };
  } catch (error) {
    if (error instanceof StepFailure) return failure(error.code, error.message, error.step);
    // Driver failures (load timeouts, closed tab) still name the step (brief S6).
    const step = stepFailure("step_failed", current, (error as Error).message);
    return failure(step.code, step.message, step.step);
  } finally {
    await driver.close(tabId).catch(() => {});
  }
}
