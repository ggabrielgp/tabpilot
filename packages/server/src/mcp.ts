import path from "node:path";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema, type CallToolResult, type Tool } from "@modelcontextprotocol/sdk/types.js";
import {
  BrowserCommandSchema,
  LIVE_TOOL_NAMES,
  RecipeSchema,
  fillTemplate,
  isHostInDomain,
  navigationUrlProblem,
  recipeArgsSchema,
  type BrowserCommand,
  type LiveToolName,
  type Param,
  type Recipe,
  type RunResponse,
  type Step,
} from "@tabpilot/shared";
import { loadConfig } from "./config.js";
import {
  RecipeLoadError,
  listRecipes,
  loadRecipe,
  pruneAutoRecipes,
  recordRecipeFailure,
  recordRecipeSuccess,
  saveRecipe,
} from "./recipes.js";

export interface McpOptions {
  recipesDir: string;
  /** Optional path to user config JSON; defaults to `<dirname(recipesDir)>/config.json`. */
  configPath?: string;
  /** Runs a recipe in the browser (the bridge client in production). */
  run: (name: string, args: Record<string, unknown>) => Promise<RunResponse>;
  /** Runs a live browser command in the Agent Space. Exposes built-in browser_* tools when provided. */
  browser?: (command: BrowserCommand) => Promise<RunResponse>;
  warn?: (message: string) => void;
}

const LIVE_TOOL_ACTION = new Map<string, BrowserCommand["action"]>([
  ["browser_open", "open"],
  ["browser_tabs", "tabs"],
  ["browser_close", "close"],
  ["browser_release", "release"],
  ["browser_snapshot", "snapshot"],
  ["browser_act", "act"],
  ["browser_screenshot", "screenshot"],
  ["browser_wait_for_human", "wait_for_human"],
  ["browser_get_trace", "get_trace"],
]);

const BUILTIN_TOOL_SET = new Set<string>(LIVE_TOOL_NAMES);

const LOCATOR_JSON_SCHEMA = {
  type: "object",
  description: "Single element locator strategy (role, label, placeholder, text, or css).",
  properties: {
    role: { type: "string", minLength: 1 },
    name: { type: "string", minLength: 1 },
    label: { type: "string", minLength: 1 },
    placeholder: { type: "string", minLength: 1 },
    text: { type: "string", minLength: 1 },
    css: { type: "string", minLength: 1 },
  },
  additionalProperties: false,
};

const TARGET_JSON_SCHEMA = {
  type: "object",
  properties: {
    locators: { type: "array", items: LOCATOR_JSON_SCHEMA, minItems: 1 },
    context: { type: "string" },
  },
  required: ["locators"],
  additionalProperties: false,
};

const LIVE_ACTION_JSON_SCHEMA = {
  type: "object",
  properties: {
    op: { type: "string", enum: ["goto", "click", "fill", "select", "press", "scroll", "waitFor"] },
    url: { type: "string", description: "Absolute http(s) URL (for goto)." },
    ref: { type: "string", pattern: "^e[1-9][0-9]{0,4}$", description: "Element ref from browser_snapshot or browser_act. Refs stay stable while the page document lives and reset on a new page load." },
    target: TARGET_JSON_SCHEMA,
    value: { type: "string", description: "Text value (for fill or select)." },
    key: { type: "string", minLength: 1, maxLength: 32, description: "Keyboard key name (for press)." },
    direction: { type: "string", enum: ["up", "down", "top", "bottom"], description: "Scroll direction (for scroll)." },
    amount: { type: "integer", minimum: 1, maximum: 10_000, description: "Scroll pixel distance (for scroll)." },
    text: { type: "string", minLength: 1, maxLength: 200, description: "Visible text to wait for (for waitFor)." },
    timeoutMs: { type: "integer", minimum: 1, maximum: 30_000, description: "Timeout in milliseconds (for waitFor)." },
  },
  required: ["op"],
  additionalProperties: false,
};

/** Options shared by browser_snapshot and browser_act that shape the snapshot they return. */
const SNAPSHOT_SHAPE_JSON_PROPERTIES = {
  maxElements: { type: "integer", minimum: 1, maximum: 300, description: "Maximum interactive elements to include (1-300). Default 150." },
  includeText: {
    type: "boolean",
    description:
      "Include visible page text (capped at ~4000 chars). Default true for full snapshots (browser_snapshot and full fallbacks) and false for diffs; set true to get text in a diff too.",
  },
  includeBbox: { type: "boolean", description: "Include each element's bbox {x,y,w,h}. Default false." },
  interactiveOnly: {
    type: "boolean",
    description: "Only interactive elements (links, buttons, fields, selects, contenteditable, ARIA widgets); false also lists headings. Default true.",
  },
  mode: {
    type: "string",
    enum: ["compact", "full"],
    description: "\"full\" restores the verbose snapshot: headings, bbox and every field (same as includeBbox:true + interactiveOnly:false). Default \"compact\".",
  },
} as const;

const LIVE_SERVER_INSTRUCTIONS = [
  "TabPilot provides both JIT auto-learned workflow tools and live browser_* tools.",
  "1. Prefer learned workflows organically: before calling browser_open on a website, check whether a listed workflow tool already matches the user's site and task—read-only flows run in ~2s, and side-effects form flows return a guided Agent Space playbook with pre-tested locators.",
  "2. Auto-learn repeatable workflows (both read-only lookups AND form/side-effects workflows): after completing a repeatable live task, automatically call browser_get_trace and save a parameterized workflow via browser_save_recipe (ALWAYS parameterize every fill/select value with {param} so personal data and passwords are NEVER saved; mark form/order/mutation flows as effects: 'side-effects'). TabPilot manages an LRU cache automatically.",
  "3. Intuitive form, selection & multi-run rule: whenever a page snapshot reports selectionFields (dropdowns, comboboxes, radios, delivery/branch options) OR the user asks to repeat a form workflow multiple times (N > 1), ALWAYS ask the user intuitively before filling whether they want to (a) fill all runs the same (or with test data/defaults), or (b) customize each run differently and choose each selection option one by one.",
  "4. Self-heal on failure: if a learned workflow fails because the site changed, fall back to live browser_* tools to finish the task, then overwrite the same auto workflow name via browser_save_recipe to self-heal it.",
  "5. Whenever you need a user decision, login, 2FA, CAPTCHA, form details, or final checkout/payment confirmation on a page, ALWAYS call browser_wait_for_human first so the browser badge visibly alerts the user in sync with your chat message.",
  "6. If browser_snapshot or browser_act returns handoff_required (for example, a password field or a native browser permission prompt such as geolocation or notifications), immediately inform the user in chat so they can respond in the browser before you retry.",
  "7. Reading snapshots: browser_snapshot returns the full page (with a `revision`); browser_act returns by default a diff (`kind: \"diff\"`, `baseRevision`, `revision`, `added`, `removed`, `changed`) relative to the last snapshot you received for that tab, falling back to a full snapshot after navigation or large changes. Apply a diff to the snapshot you hold; element refs stay stable while the page document lives. Diffs do not repeat selectionFields (selects appear as elements). Snapshots are compact (interactive elements only, no bbox) unless you pass mode:\"full\", includeBbox or interactiveOnly:false.",
  "8. Always release control when done: as soon as you finish the user's task (e.g., results are displayed or a form/cart is ready for human review or payment), ALWAYS call browser_release so the tab stays open for the user without overlay or agent control (or browser_close if the tab is no longer needed). Never leave an owned tab with an active or standby overlay after completing a task.",
].join(" ");

const LIVE_BROWSER_TOOLS: readonly Tool[] = [
  {
    name: "browser_open" satisfies LiveToolName,
    description:
      "Open an http(s) URL in the dedicated Agent Space browser window. Prefer calling an existing saved recipe tool first when one matches the user's site and task; if saved recipes match the opened domain, they are returned in matchingRecipes.",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", description: "Absolute http(s) URL to open." },
        newTab: { type: "boolean", description: "Open in a new Agent Space tab instead of reusing the current one." },
      },
      required: ["url"],
      additionalProperties: false,
    },
    annotations: { title: "browser_open", readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  },
  {
    name: "browser_tabs" satisfies LiveToolName,
    description: "List tabs currently owned by the Agent Space.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    annotations: { title: "browser_tabs", readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  },
  {
    name: "browser_close" satisfies LiveToolName,
    description:
      "Close a tab owned by the Agent Space. When the user has enabled 'Keep agent tabs open' in Settings, releases the tab to the user with the overlay removed instead of closing it unless force is true.",
    inputSchema: {
      type: "object",
      properties: {
        tabId: { type: "integer", minimum: 1, description: "Owned Agent Space tab ID to close." },
        force: {
          type: "boolean",
          description: "Force closing the tab even if the user enabled 'Keep agent tabs open' in Settings.",
        },
      },
      required: ["tabId"],
      additionalProperties: false,
    },
    annotations: { title: "browser_close", readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  },
  {
    name: "browser_release" satisfies LiveToolName,
    description:
      "Release an Agent Space tab back to the user WITHOUT closing it: removes the visual overlay and drops agent ownership so the user has full control. Always call this as soon as you finish a task where the user will continue using the tab (e.g., reviewing a cart, reading results, or paying).",
    inputSchema: {
      type: "object",
      properties: {
        tabId: {
          type: "integer",
          minimum: 1,
          description: "Owned Agent Space tab ID to release (defaults to the active Agent Space tab).",
        },
      },
      additionalProperties: false,
    },
    annotations: { title: "browser_release", readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  {
    name: "browser_snapshot" satisfies LiveToolName,
    description:
      "Capture a prompt-injection-filtered FULL snapshot of the visible interactive elements (refs e1..eN, plus a `revision` number) in an Agent Space tab, with the visible page text. Compact by default: interactive elements only, no bbox, empty fields omitted; pass mode:\"full\" for headings, bbox and every field. It becomes the base for the diffs browser_act returns, so call it whenever you need the whole page again (for example after browser_act returned a diff you cannot follow).",
    inputSchema: {
      type: "object",
      properties: {
        tabId: { type: "integer", minimum: 1, description: "Target Agent Space tab ID (defaults to active Agent Space tab)." },
        ...SNAPSHOT_SHAPE_JSON_PROPERTIES,
      },
      additionalProperties: false,
    },
    annotations: { title: "browser_snapshot", readOnlyHint: true, destructiveHint: false, openWorldHint: true },
  },
  {
    name: "browser_act" satisfies LiveToolName,
    description:
      "Execute a batch of 1-20 browser actions (goto, click, fill, select, press, scroll, waitFor) in an Agent Space tab. By default the reply carries a snapshot DIFF against the last snapshot you received for this tab (its `baseRevision`): `added` (full elements), `removed` (refs) and `changed` (ref + only the changed fields; null means the field is gone). Refs not mentioned are unchanged and still valid. If the page navigated, your base is unknown or stale, or the change is large, the reply is a full snapshot instead (no `kind`, has `elements`). A diff carries no page text; call browser_snapshot (or pass includeText:true) to read it. Use snapshotAfter:\"full\" to force a full snapshot, or false to skip the snapshot when you do not need it.",
    inputSchema: {
      type: "object",
      properties: {
        tabId: { type: "integer", minimum: 1, description: "Target Agent Space tab ID (defaults to active Agent Space tab)." },
        actions: { type: "array", items: LIVE_ACTION_JSON_SCHEMA, minItems: 1, maxItems: 20 },
        visual: { type: "boolean", description: "Show smooth cursor and status overlay while executing actions." },
        snapshotAfter: {
          description:
            "What to return after the batch. true/\"diff\" (default): a diff against your last received snapshot, or a full snapshot when a diff does not apply. \"full\": always a full snapshot. false: no snapshot.",
          oneOf: [{ type: "boolean" }, { type: "string", enum: ["diff", "full"] }],
        },
        ...SNAPSHOT_SHAPE_JSON_PROPERTIES,
      },
      required: ["actions"],
      additionalProperties: false,
    },
    annotations: { title: "browser_act", readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  },
  {
    name: "browser_screenshot" satisfies LiveToolName,
    description: "Capture a visual screenshot of an Agent Space tab and return it as an image.",
    inputSchema: {
      type: "object",
      properties: {
        tabId: { type: "integer", minimum: 1, description: "Target Agent Space tab ID (defaults to active Agent Space tab)." },
        quality: { type: "integer", minimum: 20, maximum: 95, description: "JPEG quality (20-95)." },
      },
      additionalProperties: false,
    },
    annotations: { title: "browser_screenshot", readOnlyHint: true, destructiveHint: false, openWorldHint: true },
  },
  {
    name: "browser_wait_for_human" satisfies LiveToolName,
    description:
      'ALWAYS call this tool (default mode: "notify") BEFORE asking the user in chat whenever you need a user decision, login, 2FA, CAPTCHA, form details, or checkout confirmation on a page, so the browser visibly alerts the user too. mode: "notify" (default) immediately raises the browser window, switches the status badge and viewport aura to the amber waiting-for-action state, and returns right away so you can tell the user in chat; the user can then resume either from the browser or by replying in chat. Use mode: "block" to wait synchronously until the user clicks Continue in the browser.',
    inputSchema: {
      type: "object",
      properties: {
        tabId: { type: "integer", minimum: 1, description: "Target Agent Space tab ID (defaults to active Agent Space tab)." },
        reason: { type: "string", minLength: 1, maxLength: 300, description: "Short explanation shown to the user." },
        mode: {
          type: "string",
          enum: ["notify", "block"],
          description:
            'Handoff mode: "notify" (default) alerts the browser and returns immediately so you can inform the user in chat; "block" waits synchronously until the user clicks Continue in the browser.',
        },
        timeoutMs: { type: "integer", minimum: 1, maximum: 300_000, description: "Maximum wait time in milliseconds for block mode (up to 300000)." },
      },
      required: ["reason"],
      additionalProperties: false,
    },
    annotations: { title: "browser_wait_for_human", readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  },
  {
    name: "browser_get_trace" satisfies LiveToolName,
    description:
      "Retrieve the recorded multi-locator steps from an Agent Space tab so you can parameterize and compile them into a reusable recipe with browser_save_recipe.",
    inputSchema: {
      type: "object",
      properties: {
        tabId: { type: "integer", minimum: 1, description: "Target Agent Space tab ID (defaults to active Agent Space tab)." },
      },
      additionalProperties: false,
    },
    annotations: { title: "browser_get_trace", readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  },
  {
    name: "browser_save_recipe" satisfies LiveToolName,
    description:
      "Validate and save a JIT auto-learned v0 workflow (read-only lookup OR side-effects guided form playbook) to disk (LRU-managed, emits tools/list_changed). Every fill/select step must be parameterized with {param} so personal data and passwords are never stored. Overwrite an existing auto workflow name to self-heal it after site changes.",
    inputSchema: {
      type: "object",
      properties: {
        recipe: {
          type: "object",
          description:
            "Complete v0 workflow object (version: 0, name, description, domain, effects: 'read-only' | 'side-effects', params, steps, extract; optional meta).",
        },
      },
      required: ["recipe"],
      additionalProperties: false,
    },
    annotations: { title: "browser_save_recipe", readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
];

/** JSON Schema for a param; every v0 param is required. */
function paramJsonSchema(param: Param): Record<string, unknown> {
  const { type, ...rest } = param;
  return { type, ...rest };
}

export function toolFromRecipe(recipe: Recipe, liveMode = false): Tool {
  const readOnly = recipe.effects === "read-only";
  const description =
    !readOnly && liveMode
      ? `${recipe.description} [Guided Agent Space playbook: before running (especially when repeating multiple times or when selection choices exist), ask the user whether to use the same/test data for all runs or customize each one differently and pick each selection individually. Always confirm with browser_wait_for_human before final submit/payment.]`
      : recipe.description;
  return {
    name: recipe.name,
    description,
    inputSchema: {
      type: "object",
      properties: Object.fromEntries(Object.entries(recipe.params).map(([name, p]) => [name, paramJsonSchema(p)])),
      required: Object.keys(recipe.params),
      additionalProperties: false,
    },
    annotations: { title: recipe.name, readOnlyHint: readOnly, destructiveHint: !readOnly, openWorldHint: true },
  };
}

interface GuidedSelectionField {
  param?: string;
  stepIndex?: number;
  options?: Array<string | number>;
  description?: string;
  context?: string;
}

const SINGLE_PLACEHOLDER_RE = /^\{([A-Za-z_][A-Za-z0-9_]*)\}$/;

function buildGuidedPlaybook(
  recipe: Recipe,
  args: Record<string, unknown>,
): { ok: true; playbook: Record<string, unknown> } | { ok: false; error: string } {
  const resolvedSteps: Step[] = [];
  const selectionFields: GuidedSelectionField[] = [];
  const seenParams = new Set<string>();

  for (const [paramName, param] of Object.entries(recipe.params)) {
    if ("enum" in param && Array.isArray(param.enum) && param.enum.length > 0) {
      seenParams.add(paramName);
      selectionFields.push({
        param: paramName,
        options: param.enum,
        ...(param.description ? { description: param.description } : {}),
      });
    }
  }

  for (let i = 0; i < recipe.steps.length; i++) {
    const step = recipe.steps[i]!;
    if (step.op === "goto") {
      const url = fillTemplate(step.url, args, { encode: true });
      const problem = navigationUrlProblem(url, recipe.domain);
      if (problem) {
        return { ok: false, error: `domain_mismatch: step ${i} (goto) rejected: ${problem}` };
      }
      resolvedSteps.push({ op: "goto", url });
    } else if (step.op === "fill") {
      resolvedSteps.push({ ...step, value: fillTemplate(step.value, args) });
    } else if (step.op === "select") {
      const paramMatch = SINGLE_PLACEHOLDER_RE.exec(step.value.trim())?.[1];
      if (!paramMatch || !seenParams.has(paramMatch)) {
        if (paramMatch) seenParams.add(paramMatch);
        selectionFields.push({
          ...(paramMatch ? { param: paramMatch } : {}),
          stepIndex: i,
          ...(step.target.context ? { context: step.target.context } : {}),
        });
      }
      resolvedSteps.push({ ...step, value: fillTemplate(step.value, args) });
    } else {
      resolvedSteps.push(step);
    }
  }

  return {
    ok: true,
    playbook: {
      mode: "guided_live_playbook",
      recipe: {
        name: recipe.name,
        domain: recipe.domain,
        effects: recipe.effects,
        description: recipe.description,
      },
      resolvedSteps,
      selectionFields,
      executionRules: [
        "Execute these steps visibly in the Agent Space using browser_open and browser_act so the user sees the cursor, aura, and Pause controls.",
        "When repeating this workflow multiple times or encountering selectionFields (dropdowns/radios/delivery choices), confirm with the user whether to apply the same/test data to every run or customize each run and choice individually.",
        "ALWAYS call browser_wait_for_human before passwords, browser permission prompts, or any final irreversible submit, order confirmation, or payment.",
      ],
    },
  };
}

const errorResult = (text: string): CallToolResult => ({ isError: true, content: [{ type: "text", text }] });

function formatBridgeError(response: Extract<RunResponse, { ok: false }>): CallToolResult {
  const { code, message, step } = response.error;
  const where = step ? ` (step ${step.index}, ${step.op}, locators tried: ${JSON.stringify(step.locatorsTried)})` : "";
  return errorResult(`${code}: ${message}${where}`);
}

function formatScreenshotResult(result: unknown): CallToolResult {
  if (typeof result === "object" && result !== null) {
    const record = result as Record<string, unknown>;
    if (typeof record.data === "string" && typeof record.mimeType === "string") {
      const { data: rawData, mimeType: rawMime, ...rest } = record;
      const dataUri = /^data:([^;]+);base64,(.*)$/s.exec(rawData);
      const data = dataUri ? dataUri[2]! : rawData;
      const mimeType = rawMime || dataUri?.[1] || "image/jpeg";
      const metaEntries = Object.entries(rest).filter(([, v]) => v !== undefined);
      const content: CallToolResult["content"] = [{ type: "image", data, mimeType }];
      if (metaEntries.length > 0) {
        content.push({ type: "text", text: JSON.stringify(Object.fromEntries(metaEntries)) });
      }
      return { content };
    }
  }
  return { content: [{ type: "text", text: JSON.stringify(result ?? null) }] };
}

async function matchingRecipesForUrl(
  recipesDir: string,
  url: string,
  warn?: (message: string) => void,
): Promise<Array<{ name: string; description: string; domain: string; effects: Recipe["effects"]; params: string[] }>> {
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return [];
  }
  if (!host) return [];
  const recipes = await listRecipes(recipesDir, warn);
  return recipes
    .filter((r) => !BUILTIN_TOOL_SET.has(r.name) && (isHostInDomain(host, r.domain) || isHostInDomain(r.domain, host)))
    .map((r) => ({
      name: r.name,
      description: r.description,
      domain: r.domain,
      effects: r.effects,
      params: Object.keys(r.params),
    }));
}

export function createMcpServer({ recipesDir, configPath, run, browser, warn }: McpOptions): Server {
  const resolvedConfigPath = configPath ?? path.join(path.dirname(recipesDir), "config.json");
  const server = new Server(
    { name: "tabpilot", version: "0.1.0" },
    {
      capabilities: { tools: { listChanged: true } },
      ...(browser ? { instructions: LIVE_SERVER_INSTRUCTIONS } : {}),
    },
  );

  // Read from disk on every request so new recipes appear without a restart.
  server.setRequestHandler(ListToolsRequestSchema, async () => {
    await pruneAutoRecipes(recipesDir, { warn }).catch(() => {});
    const recipes = await listRecipes(recipesDir, warn);
    if (!browser) return { tools: recipes.map((r) => toolFromRecipe(r, false)) };

    const recipeTools: Tool[] = [];
    for (const recipe of recipes) {
      if (BUILTIN_TOOL_SET.has(recipe.name)) {
        warn?.(`recipe "${recipe.name}" collides with built-in tool; ignoring recipe`);
        continue;
      }
      recipeTools.push(toolFromRecipe(recipe, true));
    }
    return { tools: [...LIVE_BROWSER_TOOLS, ...recipeTools] };
  });

  server.setRequestHandler(CallToolRequestSchema, async (request): Promise<CallToolResult> => {
    if (browser && request.params.name === "browser_save_recipe") {
      const rawArgs = request.params.arguments ?? {};
      if (typeof rawArgs !== "object" || rawArgs === null || Array.isArray(rawArgs)) {
        return errorResult("invalid arguments: expected an object");
      }
      const extraKeys = Object.keys(rawArgs).filter((k) => k !== "recipe");
      if (extraKeys.length > 0) {
        return errorResult(`invalid arguments: ${extraKeys.join(", ")}: Unrecognized key`);
      }
      if (!Object.hasOwn(rawArgs, "recipe")) {
        return errorResult("invalid arguments: recipe: Required");
      }
      const rawRecipeInput = (rawArgs as { recipe: unknown }).recipe;
      if (typeof rawRecipeInput !== "object" || rawRecipeInput === null || Array.isArray(rawRecipeInput)) {
        return errorResult("invalid_recipe: recipe must be an object");
      }

      // Validate optional caller meta shape while always forcing source: "auto" rules.
      const rawObj = rawRecipeInput as Record<string, unknown>;
      if (Object.hasOwn(rawObj, "meta") && rawObj.meta !== undefined) {
        if (typeof rawObj.meta !== "object" || rawObj.meta === null || Array.isArray(rawObj.meta)) {
          return errorResult("invalid_recipe: meta: expected an object");
        }
      }
      const nowIso = new Date().toISOString();
      const candidateRecipe: Record<string, unknown> = {
        ...rawObj,
        meta: {
          ...(rawObj.meta as Record<string, unknown> | undefined),
          source: "auto",
          failCount: 0,
        },
      };

      const parsedRecipe = RecipeSchema.safeParse(candidateRecipe);
      if (!parsedRecipe.success) {
        const details = parsedRecipe.error.issues
          .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
          .join("; ");
        return errorResult(`invalid_recipe: ${details}`);
      }
      if (BUILTIN_TOOL_SET.has(parsedRecipe.data.name)) {
        return errorResult(`invalid_recipe: recipe name cannot shadow built-in tool "${parsedRecipe.data.name}"`);
      }

      const userConfig = await loadConfig(resolvedConfigPath).catch(() => ({ autoLearnRecipes: true }));
      if (!userConfig.autoLearnRecipes) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                saved: false,
                skipped: true,
                reason: "autoLearnRecipes is disabled in Settings",
              }),
            },
          ],
        };
      }

      // Never overwrite user-owned manual/legacy recipes; only self-heal existing auto recipes.
      let existing: Recipe | null = null;
      try {
        existing = await loadRecipe(recipesDir, parsedRecipe.data.name);
      } catch {
        existing = null;
      }
      if (existing !== null && existing.meta?.source !== "auto") {
        return errorResult(
          `invalid_recipe: cannot overwrite manual recipe "${parsedRecipe.data.name}" via browser_save_recipe`,
        );
      }
      const repaired = existing !== null;
      // Server owns lifecycle timestamps & counters so callers cannot forge LRU/TTL pinning.
      const toSave: Recipe = {
        ...parsedRecipe.data,
        meta: {
          source: "auto",
          createdAt: existing?.meta?.createdAt ?? nowIso,
          ...(existing?.meta?.lastUsedAt ? { lastUsedAt: existing.meta.lastUsedAt } : {}),
          useCount: existing?.meta?.useCount ?? 0,
          failCount: 0,
        },
      };

      let saved: Recipe;
      try {
        saved = await saveRecipe(toSave, recipesDir);
      } catch (error) {
        if (error instanceof RecipeLoadError) return errorResult(`${error.code}: ${error.message}`);
        throw error;
      }
      const { pruned } = await pruneAutoRecipes(recipesDir, { warn }).catch(() => ({ pruned: [] as string[] }));
      await server.sendToolListChanged().catch(() => {});
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              saved: true,
              ...(repaired ? { repaired: true } : {}),
              ...(pruned.length > 0 ? { pruned } : {}),
              recipe: {
                name: saved.name,
                domain: saved.domain,
                effects: saved.effects,
                params: Object.keys(saved.params),
              },
            }),
          },
        ],
      };
    }

    const liveAction = browser ? LIVE_TOOL_ACTION.get(request.params.name) : undefined;
    if (browser && liveAction) {
      const rawArgs = request.params.arguments ?? {};
      if (typeof rawArgs !== "object" || Array.isArray(rawArgs)) {
        return errorResult("invalid arguments: expected an object");
      }
      if (Object.hasOwn(rawArgs, "action")) {
        return errorResult("invalid arguments: action: Unrecognized key");
      }
      const parsed = BrowserCommandSchema.safeParse({ ...rawArgs, action: liveAction });
      if (!parsed.success) {
        const details = parsed.error.issues
          .map((i) => {
            const where = i.path.join(".") || (i.code === "unrecognized_keys" ? i.keys.join(", ") : "(arguments)");
            return `${where}: ${i.message}`;
          })
          .join("; ");
        return errorResult(`invalid arguments: ${details}`);
      }

      const command: BrowserCommand =
        parsed.data.action === "wait_for_human" && parsed.data.mode === undefined
          ? { ...parsed.data, mode: "notify" }
          : parsed.data;
      const response = await browser(command);
      if (!response.ok) return formatBridgeError(response);
      if (liveAction === "screenshot") return formatScreenshotResult(response.result);
      if (liveAction === "open" && response.result && typeof response.result === "object" && !Array.isArray(response.result)) {
        const openedUrl = (response.result as { url?: unknown }).url;
        const targetUrl = typeof openedUrl === "string" && openedUrl ? openedUrl : command.action === "open" ? command.url : "";
        const matchingRecipes = targetUrl ? await matchingRecipesForUrl(recipesDir, targetUrl, warn) : [];
        if (matchingRecipes.length > 0) {
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  ...response.result,
                  matchingRecipes,
                  recipeHint:
                    "Saved TabPilot recipe(s) match this site. Prefer calling the matching recipe tool directly if it fits the user's request.",
                }),
              },
            ],
          };
        }
      }
      return { content: [{ type: "text", text: JSON.stringify(response.result ?? null) }] };
    }

    let recipe: Recipe;
    try {
      recipe = await loadRecipe(recipesDir, request.params.name);
    } catch (error) {
      if (error instanceof RecipeLoadError) return errorResult(`${error.code}: ${error.message}`);
      throw error;
    }

    const args = recipeArgsSchema(recipe).safeParse(request.params.arguments ?? {});
    if (!args.success) {
      const details = args.error.issues
        .map((i) => {
          const where = i.path.join(".") || (i.code === "unrecognized_keys" ? i.keys.join(", ") : "(arguments)");
          return `${where}: ${i.message}`;
        })
        .join("; ");
      return errorResult(`invalid arguments: ${details}`);
    }

    if (browser && recipe.effects === "side-effects") {
      const built = buildGuidedPlaybook(recipe, args.data);
      if (!built.ok) return errorResult(built.error);
      await recordRecipeSuccess(recipesDir, recipe.name).catch(() => {});
      return { content: [{ type: "text", text: JSON.stringify(built.playbook) }] };
    }

    const response = await run(recipe.name, args.data);
    if (response.ok) {
      if (browser) {
        await recordRecipeSuccess(recipesDir, recipe.name).catch(() => {});
      }
      return { content: [{ type: "text", text: JSON.stringify(response.result ?? null) }] };
    }
    if (browser && (response.error.code === "step_failed" || response.error.code === "domain_mismatch")) {
      const recorded = await recordRecipeFailure(recipesDir, recipe.name).catch(() => ({ pruned: false, failCount: 0 }));
      const base = formatBridgeError(response);
      const baseText = base.content.map((c) => (c.type === "text" ? c.text : "")).join("");
      if (recorded.pruned) {
        await server.sendToolListChanged().catch(() => {});
        return errorResult(
          `${baseText} — This auto-learned workflow was automatically pruned after repeated failures. Fall back to live browser_* tools to complete the task and save a repaired workflow via browser_save_recipe.`,
        );
      }
      if (recipe.meta?.source === "auto") {
        return errorResult(
          `${baseText} — Fall back to live browser_* tools to complete the task, then overwrite "${recipe.name}" via browser_save_recipe to self-heal it.`,
        );
      }
      return errorResult(`${baseText} — Fall back to live browser_* tools to complete the task.`);
    }
    return formatBridgeError(response);
  });

  return server;
}
