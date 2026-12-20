import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFile, stat, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { LIVE_TOOL_NAMES, type BrowserCommand, type GoalResult, type RunResponse } from "@tabpilot/shared";
import type { LiveStateQueryResult, StateSubscription as BridgeStateSubscription } from "../src/bridge-client.js";
import type { BrainBridge } from "../src/brain/index.js";
import { createMcpServer } from "../src/mcp.js";
import { saveRecipe } from "../src/recipes.js";
import { echoRecipe, isWindows, symlinksAvailable, tempDirs, writeRecipe } from "./helpers.js";

let dirs: Awaited<ReturnType<typeof tempDirs>>;
let client: Client;
let run: ReturnType<typeof vi.fn<(name: string, args: Record<string, unknown>) => Promise<RunResponse>>>;

beforeEach(async () => {
  dirs = await tempDirs();
  await writeRecipe(dirs.recipes, {
    ...echoRecipe,
    params: {
      q: { type: "string", description: "Query" },
      day: { type: "string", format: "date" },
      cabin: { type: "string", enum: ["economy", "business"] },
      adults: { type: "number" },
      flexible: { type: "boolean" },
    },
  });
  run = vi.fn(async () => ({ id: "x", ok: true as const, result: { title: "Example Domain" } }));
  const server = createMcpServer({ recipesDir: dirs.recipes, run, warn: () => {} });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: "test", version: "0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
});
afterEach(async () => {
  await client.close();
  await dirs.cleanup();
});

const goodArgs = { q: "hola", day: "2026-12-24", cabin: "economy", adults: 2, flexible: false };
const text = (result: any) => result.content.map((c: any) => c.text).join("");

describe("tools/list", () => {
  it("reports tabpilot as the MCP server info name", () => {
    expect(client.getServerVersion()?.name).toBe("tabpilot");
  });

  it("exposes each recipe as a tool with a JSON Schema derived from params", async () => {
    const { tools } = await client.listTools();
    expect(tools).toEqual([
      {
        name: "spike_echo",
        description: "Echo the query",
        inputSchema: {
          type: "object",
          properties: {
            q: { type: "string", description: "Query" },
            day: { type: "string", format: "date" },
            cabin: { type: "string", enum: ["economy", "business"] },
            adults: { type: "number" },
            flexible: { type: "boolean" },
          },
          required: ["q", "day", "cabin", "adults", "flexible"],
          additionalProperties: false,
        },
        annotations: { title: "spike_echo", readOnlyHint: true, destructiveHint: false, openWorldHint: true },
      },
    ]);
  });

  it("reads the recipes directory on every call", async () => {
    await writeRecipe(dirs.recipes, { ...echoRecipe, name: "added_later", effects: "side-effects" });
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual(["added_later", "spike_echo"]);
    expect(tools[0]!.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
  });
});

describe("tools/call", () => {
  it("forwards only the name and the validated args, and returns the result as JSON", async () => {
    const result = await client.callTool({ name: "spike_echo", arguments: goodArgs });
    expect(run).toHaveBeenCalledWith("spike_echo", goodArgs);
    expect(result.isError).toBeFalsy();
    expect(JSON.parse(text(result))).toEqual({ title: "Example Domain" });
  });

  it.each([
    [{ ...goodArgs, q: undefined }, "q"],
    [{ ...goodArgs, adults: "2" }, "adults"],
    [{ ...goodArgs, cabin: "first" }, "cabin"],
    [{ ...goodArgs, extra: 1 }, "extra"],
    [{ ...goodArgs, day: "24/12/2026" }, "day"],
  ])("rejects invalid arguments without running the recipe (%#)", async (args, field) => {
    const result = await client.callTool({ name: "spike_echo", arguments: args });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("invalid arguments");
    expect(text(result)).toContain(field);
    expect(run).not.toHaveBeenCalled();
  });

  it("reports an unknown tool as JSON without running anything", async () => {
    const result = await client.callTool({ name: "nope", arguments: {} });
    expect(result.isError).toBe(true);
    expect(JSON.parse(text(result))).toEqual({
      ok: false,
      error: { code: "recipe_not_found", message: 'no recipe named "nope"' },
    });
    expect(run).not.toHaveBeenCalled();
  });

  it("reports a bridge error as JSON with its code and the failing step", async () => {
    run.mockResolvedValueOnce({
      id: "x",
      ok: false,
      error: { code: "step_failed", message: "element not found", step: { index: 2, op: "click", locatorsTried: [{ css: ".go" }] } },
    });
    const result = await client.callTool({ name: "spike_echo", arguments: goodArgs });
    expect(result.isError).toBe(true);
    expect(JSON.parse(text(result))).toEqual({
      ok: false,
      error: {
        code: "step_failed",
        message: "element not found",
        step: { index: 2, op: "click", locatorsTried: [{ css: ".go" }] },
      },
    });
  });
});

describe("live browser_* MCP tools", () => {
  let liveClient: Client;
  let browser: ReturnType<typeof vi.fn<(command: BrowserCommand) => Promise<RunResponse>>>;
  let warnings: string[];

  beforeEach(async () => {
    warnings = [];
    browser = vi.fn(async () => ({ id: "b1", ok: true as const, result: { ok: true } }));
    const server = createMcpServer({
      recipesDir: dirs.recipes,
      run,
      browser,
      warn: (msg) => warnings.push(msg),
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    liveClient = new Client({ name: "live-test", version: "0" });
    await Promise.all([server.connect(serverTransport), liveClient.connect(clientTransport)]);
  });

  afterEach(async () => {
    await liveClient.close();
  });

  it("lists all 9 built-in browser_* tools alongside user recipes and advertises tools.listChanged", async () => {
    expect(liveClient.getServerCapabilities()?.tools?.listChanged).toBe(true);

    const { tools } = await liveClient.listTools();
    const names = tools.map((t) => t.name);
    for (const toolName of LIVE_TOOL_NAMES) {
      expect(names).toContain(toolName);
    }
    expect(names).toContain("spike_echo");
    expect(names).toHaveLength(LIVE_TOOL_NAMES.length + 1);
  });

  it("warns and keeps built-in browser_* tools authoritative on recipe name collision", async () => {
    await writeRecipe(dirs.recipes, { ...echoRecipe, name: "browser_open" });
    const { tools } = await liveClient.listTools();
    const openTools = tools.filter((t) => t.name === "browser_open");
    expect(openTools).toHaveLength(1);
    expect(openTools[0]!.inputSchema.required).toEqual(["url"]);
    expect(warnings.some((w) => w.includes("browser_open"))).toBe(true);

    // Calling browser_open invokes the built-in browser handler, never the colliding recipe
    await liveClient.callTool({ name: "browser_open", arguments: { url: "https://example.com" } });
    expect(browser).toHaveBeenCalledWith({ action: "open", url: "https://example.com" });
    expect(run).not.toHaveBeenCalled();
  });

  it("executes browser_open and browser_act and returns JSON text results", async () => {
    browser.mockResolvedValueOnce({ id: "b1", ok: true, result: { tabId: 5, url: "https://example.com" } });
    const openRes = await liveClient.callTool({
      name: "browser_open",
      arguments: { url: "https://example.com", newTab: true },
    });
    expect(browser).toHaveBeenCalledWith({ action: "open", url: "https://example.com", newTab: true });
    expect(openRes.isError).toBeFalsy();
    expect(JSON.parse(text(openRes))).toMatchObject({ tabId: 5, url: "https://example.com" });

    browser.mockResolvedValueOnce({ id: "b2", ok: true, result: { executed: 2 } });
    const actRes = await liveClient.callTool({
      name: "browser_act",
      arguments: {
        tabId: 5,
        actions: [
          { op: "fill", ref: "e1", value: "hello" },
          { op: "click", ref: "e2" },
        ],
        snapshotAfter: true,
      },
    });
    expect(browser).toHaveBeenLastCalledWith({
      action: "act",
      tabId: 5,
      actions: [
        { op: "fill", ref: "e1", value: "hello" },
        { op: "click", ref: "e2" },
      ],
      snapshotAfter: true,
    });
    expect(actRes.isError).toBeFalsy();
    expect(JSON.parse(text(actRes))).toEqual({ executed: 2 });
  });

  it("returns an MCP image block for browser_screenshot, stripping data URI prefix and including metadata", async () => {
    browser.mockResolvedValueOnce({
      id: "b3",
      ok: true,
      result: {
        data: "data:image/jpeg;base64,/9j/4AAQSkZJRg==",
        mimeType: "image/jpeg",
        tabId: 5,
        url: "https://example.com",
      },
    });
    const res = await liveClient.callTool({ name: "browser_screenshot", arguments: { tabId: 5, quality: 75 } });
    expect(browser).toHaveBeenCalledWith({ action: "screenshot", tabId: 5, quality: 75 });
    expect(res.isError).toBeFalsy();
    expect(res.content).toEqual([
      { type: "image", data: "/9j/4AAQSkZJRg==", mimeType: "image/jpeg" },
      { type: "text", text: JSON.stringify({ tabId: 5, url: "https://example.com" }) },
    ]);

    // Without extra metadata, returns only the image block
    browser.mockResolvedValueOnce({
      id: "b4",
      ok: true,
      result: { data: "iVBORw0KGgo=", mimeType: "image/png" },
    });
    const plainRes = await liveClient.callTool({ name: "browser_screenshot", arguments: {} });
    expect(plainRes.isError).toBeFalsy();
    expect(plainRes.content).toEqual([{ type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" }]);
  });

  it("validates browser_* arguments and rejects unsafe URLs, empty actions, and extra keys", async () => {
    const badUrl = await liveClient.callTool({ name: "browser_open", arguments: { url: "javascript:alert(1)" } });
    expect(badUrl.isError).toBe(true);
    expect(text(badUrl)).toContain("invalid arguments");

    const emptyAct = await liveClient.callTool({ name: "browser_act", arguments: { actions: [] } });
    expect(emptyAct.isError).toBe(true);
    expect(text(emptyAct)).toContain("invalid arguments");

    const extraAction = await liveClient.callTool({
      name: "browser_tabs",
      arguments: { action: "tabs" },
    });
    expect(extraAction.isError).toBe(true);
    expect(text(extraAction)).toContain("invalid arguments");

    expect(browser).not.toHaveBeenCalled();
  });

  it("exposes mode on browser_wait_for_human, defaults to notify, supports block, and rejects invalid mode", async () => {
    const { tools } = await liveClient.listTools();
    const waitTool = tools.find((t) => t.name === "browser_wait_for_human");
    expect(waitTool).toBeDefined();
    expect((waitTool!.inputSchema.properties as Record<string, unknown>).mode).toMatchObject({
      type: "string",
      enum: ["notify", "block"],
    });
    expect(waitTool!.description).toContain("notify");
    expect(waitTool!.description).toContain("block");
    expect(waitTool!.description?.toLowerCase()).toContain("before asking");
    expect(waitTool!.description?.toLowerCase()).toContain("checkout");

    browser.mockResolvedValueOnce({
      id: "b6",
      ok: true,
      result: { waiting: true, tabId: 5, reason: "Log in", mode: "notify" },
    });
    const defaultRes = await liveClient.callTool({
      name: "browser_wait_for_human",
      arguments: { reason: "Log in" },
    });
    expect(browser).toHaveBeenCalledWith({
      action: "wait_for_human",
      reason: "Log in",
      mode: "notify",
    });
    expect(defaultRes.isError).toBeFalsy();
    expect(JSON.parse(text(defaultRes))).toEqual({ waiting: true, tabId: 5, reason: "Log in", mode: "notify" });

    browser.mockResolvedValueOnce({
      id: "b7",
      ok: true,
      result: { tabId: 5, resumed: true },
    });
    const blockRes = await liveClient.callTool({
      name: "browser_wait_for_human",
      arguments: { tabId: 5, reason: "Approve 2FA", mode: "block", timeoutMs: 60_000 },
    });
    expect(browser).toHaveBeenLastCalledWith({
      action: "wait_for_human",
      tabId: 5,
      reason: "Approve 2FA",
      mode: "block",
      timeoutMs: 60_000,
    });
    expect(blockRes.isError).toBeFalsy();

    const invalidMode = await liveClient.callTool({
      name: "browser_wait_for_human",
      arguments: { reason: "Log in", mode: "invalid" },
    });
    expect(invalidMode.isError).toBe(true);
    expect(text(invalidMode)).toContain("invalid arguments");
  });

  it("exposes browser_release to hand an open tab back to the user without closing it, and instructs agents to release when done", async () => {
    const { tools } = await liveClient.listTools();
    const releaseTool = tools.find((t) => t.name === "browser_release");
    expect(releaseTool).toBeDefined();
    expect(releaseTool!.description?.toLowerCase()).toContain("release");
    expect(releaseTool!.description?.toLowerCase()).toContain("without closing");

    const instructions = liveClient.getInstructions() ?? "";
    expect(instructions).toContain("browser_release");

    browser.mockResolvedValueOnce({
      id: "b-rel-1",
      ok: true,
      result: { released: true, keptOpen: true, tabId: 5 },
    });
    const relDefault = await liveClient.callTool({ name: "browser_release", arguments: {} });
    expect(browser).toHaveBeenLastCalledWith({ action: "release" });
    expect(relDefault.isError).toBeFalsy();
    expect(JSON.parse(text(relDefault))).toEqual({ released: true, keptOpen: true, tabId: 5 });

    browser.mockResolvedValueOnce({
      id: "b-rel-2",
      ok: true,
      result: { released: true, keptOpen: true, tabId: 9 },
    });
    const relExplicit = await liveClient.callTool({ name: "browser_release", arguments: { tabId: 9 } });
    expect(browser).toHaveBeenLastCalledWith({ action: "release", tabId: 9 });
    expect(relExplicit.isError).toBeFalsy();
  });

  it("exposes optional force on browser_close, forwards it cleanly, and rejects non-boolean force", async () => {
    const { tools } = await liveClient.listTools();
    const closeTool = tools.find((t) => t.name === "browser_close");
    expect(closeTool).toBeDefined();
    expect(closeTool!.description).toMatch(/keep agent tabs open/i);
    expect(closeTool!.description).toMatch(/force/i);
    expect((closeTool!.inputSchema.properties as Record<string, unknown>).force).toMatchObject({
      type: "boolean",
    });
    expect(closeTool!.inputSchema.required).toEqual(["tabId"]);

    browser.mockResolvedValueOnce({
      id: "b-close-1",
      ok: true,
      result: { closed: false, keptOpen: true, released: true, tabId: 5 },
    });
    const keepRes = await liveClient.callTool({ name: "browser_close", arguments: { tabId: 5 } });
    expect(browser).toHaveBeenCalledWith({ action: "close", tabId: 5 });
    expect(keepRes.isError).toBeFalsy();
    expect(JSON.parse(text(keepRes))).toEqual({ closed: false, keptOpen: true, released: true, tabId: 5 });

    browser.mockResolvedValueOnce({
      id: "b-close-2",
      ok: true,
      result: { closed: true, tabId: 5 },
    });
    const forceRes = await liveClient.callTool({ name: "browser_close", arguments: { tabId: 5, force: true } });
    expect(browser).toHaveBeenLastCalledWith({ action: "close", tabId: 5, force: true });
    expect(forceRes.isError).toBeFalsy();
    expect(JSON.parse(text(forceRes))).toEqual({ closed: true, tabId: 5 });

    const invalidForce = await liveClient.callTool({
      name: "browser_close",
      arguments: { tabId: 5, force: "yes" },
    });
    expect(invalidForce.isError).toBe(true);
    expect(text(invalidForce)).toContain("invalid arguments");
    expect(browser).toHaveBeenCalledTimes(2);
  });

  it("propagates bridge errors from browser_* calls", async () => {
    browser.mockResolvedValueOnce({
      id: "b5",
      ok: false,
      error: { code: "tab_not_owned", message: "tab 99 is not in Agent Space" },
    });
    const res = await liveClient.callTool({ name: "browser_close", arguments: { tabId: 99 } });
    expect(res.isError).toBe(true);
    expect(JSON.parse(text(res))).toEqual({
      ok: false,
      error: { code: "tab_not_owned", message: "tab 99 is not in Agent Space" },
    });
  });

  it("forwards browser_get_trace to the browser handler with optional tabId", async () => {
    const trace = {
      tabId: 5,
      steps: [
        { op: "goto", url: "https://example.com" },
        { op: "click", target: { locators: [{ role: "button", name: "Search" }] } },
      ],
    };
    browser.mockResolvedValueOnce({ id: "t1", ok: true, result: trace });

    const res = await liveClient.callTool({ name: "browser_get_trace", arguments: { tabId: 5 } });
    expect(browser).toHaveBeenCalledWith({ action: "get_trace", tabId: 5 });
    expect(res.isError).toBeFalsy();
    expect(JSON.parse(text(res))).toEqual(trace);

    browser.mockResolvedValueOnce({ id: "t2", ok: true, result: { tabId: 5, steps: [] } });
    const resDefault = await liveClient.callTool({ name: "browser_get_trace", arguments: {} });
    expect(browser).toHaveBeenLastCalledWith({ action: "get_trace" });
    expect(resDefault.isError).toBeFalsy();

    const invalid = await liveClient.callTool({ name: "browser_get_trace", arguments: { tabId: 0 } });
    expect(invalid.isError).toBe(true);
    expect(text(invalid)).toContain("invalid arguments");
  });

  it("saves a valid recipe via browser_save_recipe, exposes it on tools/list, and notifies tools/list_changed", async () => {
    const listChanged = vi.fn();
    liveClient.setNotificationHandler(ToolListChangedNotificationSchema, async () => {
      listChanged();
    });

    const compiledRecipe = {
      version: 0,
      name: "compiled_search",
      description: "Compiled from live trace",
      domain: "example.com",
      effects: "read-only" as const,
      params: { q: { type: "string" as const, description: "Search term" } },
      steps: [{ op: "goto" as const, url: "https://example.com/?q={q}" }],
      extract: { target: { locators: [{ css: "h1" }] } },
    };

    const res = await liveClient.callTool({
      name: "browser_save_recipe",
      arguments: { recipe: compiledRecipe },
    });
    expect(res.isError).toBeFalsy();
    expect(JSON.parse(text(res))).toEqual({
      saved: true,
      recipe: {
        name: "compiled_search",
        domain: "example.com",
        effects: "read-only",
        params: ["q"],
      },
    });

    // Saved to disk (0600 on POSIX, see the permissions test below) and immediately listed
    const savedPath = path.join(dirs.recipes, "compiled_search.json");
    if (!isWindows) expect((await stat(savedPath)).mode & 0o777).toBe(0o600); // Windows reports synthetic mode bits
    expect(JSON.parse(await readFile(savedPath, "utf8"))).toMatchObject({ name: "compiled_search" });

    // Wait a microtask for notification delivery over InMemoryTransport
    await new Promise((r) => setTimeout(r, 10));
    expect(listChanged).toHaveBeenCalledTimes(1);

    const { tools } = await liveClient.listTools();
    expect(tools.map((t) => t.name)).toContain("compiled_search");
    expect(browser).not.toHaveBeenCalled();
  });

  it("refuses built-in shadowing and invalid recipes in browser_save_recipe", async () => {
    const listChanged = vi.fn();
    liveClient.setNotificationHandler(ToolListChangedNotificationSchema, async () => {
      listChanged();
    });

    for (const builtinName of ["browser_open", "browser_get_trace", "browser_save_recipe"]) {
      const shadowRes = await liveClient.callTool({
        name: "browser_save_recipe",
        arguments: { recipe: { ...echoRecipe, name: builtinName } },
      });
      expect(shadowRes.isError).toBe(true);
      expect(JSON.parse(text(shadowRes))).toMatchObject({
        ok: false,
        error: { code: "invalid_recipe", message: expect.stringContaining("recipe name cannot shadow built-in tool") },
      });
      expect(text(shadowRes)).toContain(builtinName);
      await expect(stat(path.join(dirs.recipes, `${builtinName}.json`))).rejects.toMatchObject({ code: "ENOENT" });
    }

    const badDomain = await liveClient.callTool({
      name: "browser_save_recipe",
      arguments: {
        recipe: { ...echoRecipe, name: "evil_recipe", steps: [{ op: "goto", url: "https://evil.com" }] },
      },
    });
    expect(badDomain.isError).toBe(true);
    expect(text(badDomain)).toContain("invalid_recipe");
    await expect(stat(path.join(dirs.recipes, "evil_recipe.json"))).rejects.toMatchObject({ code: "ENOENT" });

    const extraKey = await liveClient.callTool({
      name: "browser_save_recipe",
      arguments: { recipe: echoRecipe, extra: 1 },
    });
    expect(extraKey.isError).toBe(true);
    expect(text(extraKey)).toContain("invalid arguments");

    await new Promise((r) => setTimeout(r, 10));
    expect(listChanged).not.toHaveBeenCalled();
  });

  // Symlink creation needs Developer Mode/elevation on Windows: skipped there when unavailable.
  it.skipIf(!symlinksAvailable)("refuses symlink targets in browser_save_recipe", async () => {
    const listChanged = vi.fn();
    liveClient.setNotificationHandler(ToolListChangedNotificationSchema, async () => {
      listChanged();
    });
    const outside = path.join(dirs.root, "outside.json");
    await writeFile(outside, "untouched");
    await symlink(outside, path.join(dirs.recipes, "linked_recipe.json"));
    const symRes = await liveClient.callTool({
      name: "browser_save_recipe",
      arguments: { recipe: { ...echoRecipe, name: "linked_recipe" } },
    });
    expect(symRes.isError).toBe(true);
    expect(text(symRes)).toContain("invalid_recipe");
    expect(await readFile(outside, "utf8")).toBe("untouched");

    await new Promise((r) => setTimeout(r, 10));
    expect(listChanged).not.toHaveBeenCalled();
  });

  it("guides organic recipe matching via server instructions and returns matchingRecipes on browser_open", async () => {
    const instructions = liveClient.getInstructions();
    expect(instructions).toMatch(/recipe/i);
    expect(instructions).toMatch(/browser_open/);
    expect(instructions).toMatch(/browser_wait_for_human/);
    expect(instructions).toMatch(/handoff_required/);
    expect(instructions).toMatch(/browser_snapshot/);
    expect(instructions).toMatch(/browser_act/);
    expect(instructions).toMatch(/permission/i);

    const { tools } = await liveClient.listTools();
    const openTool = tools.find((t) => t.name === "browser_open");
    expect(openTool?.description).toMatch(/recipe/i);

    // Save a recipe on www.starken.cl alongside echoRecipe on example.com
    await writeRecipe(dirs.recipes, {
      ...echoRecipe,
      name: "starken_envio",
      description: "Create a Starken shipment",
      domain: "www.starken.cl",
      steps: [{ op: "goto", url: "https://www.starken.cl/preemision" }],
    });

    // Opening example.com returns matching spike_echo recipe organically
    browser.mockResolvedValueOnce({
      id: "b-open-match",
      ok: true,
      result: { tabId: 3, url: "https://sub.example.com/page", title: "Example" },
    });
    const matchRes = await liveClient.callTool({
      name: "browser_open",
      arguments: { url: "https://sub.example.com/page" },
    });
    expect(matchRes.isError).toBeFalsy();
    const matchPayload = JSON.parse(text(matchRes));
    expect(matchPayload.tabId).toBe(3);
    expect(matchPayload.matchingRecipes).toEqual([
      expect.objectContaining({ name: "spike_echo", domain: "example.com", effects: "read-only" }),
    ]);
    expect(matchPayload.recipeHint).toMatch(/recipe/i);

    // Opening bare starken.cl also matches www.starken.cl
    browser.mockResolvedValueOnce({
      id: "b-open-starken",
      ok: true,
      result: { tabId: 4, url: "https://starken.cl/", title: "Starken" },
    });
    const starkenRes = await liveClient.callTool({
      name: "browser_open",
      arguments: { url: "https://starken.cl/" },
    });
    const starkenPayload = JSON.parse(text(starkenRes));
    expect(starkenPayload.matchingRecipes.map((r: { name: string }) => r.name)).toContain("starken_envio");

    // Opening an unrelated domain omits matchingRecipes (zero noise)
    browser.mockResolvedValueOnce({
      id: "b-open-other",
      ok: true,
      result: { tabId: 5, url: "https://unrelated.org/", title: "Other" },
    });
    const otherRes = await liveClient.callTool({
      name: "browser_open",
      arguments: { url: "https://unrelated.org/" },
    });
    const otherPayload = JSON.parse(text(otherRes));
    expect(otherPayload.matchingRecipes).toBeUndefined();
    expect(otherPayload.recipeHint).toBeUndefined();
  });

  it("enforces JIT auto-recipe privacy/read-only rules, respects autoLearnRecipes config, tracks usage, and self-heals/prunes on failures (S3)", async () => {
    const listChanged = vi.fn();
    liveClient.setNotificationHandler(ToolListChangedNotificationSchema, async () => {
      listChanged();
    });

    // Allows saving a properly parameterized side-effects form workflow via browser_save_recipe
    // and executes it as a guided_live_playbook (never calling background run() blindly)
    const formWorkflow = {
      version: 0,
      name: "auto_starken_form",
      description: "Fill a Starken shipment form",
      domain: "example.com",
      effects: "side-effects" as const,
      params: {
        rut: { type: "string" as const, description: "Recipient RUT" },
        delivery: { type: "string" as const, description: "Delivery type", enum: ["Sucursal", "Domicilio"] },
      },
      steps: [
        { op: "goto" as const, url: "https://example.com/ship?mode={delivery}" },
        { op: "fill" as const, target: { locators: [{ label: "RUT" }] }, value: "{rut}" },
        { op: "select" as const, target: { locators: [{ label: "Entrega" }] }, value: "{delivery}" },
      ],
      extract: { target: { locators: [{ css: ".summary" }] } },
    };
    const saveFormRes = await liveClient.callTool({
      name: "browser_save_recipe",
      arguments: { recipe: { ...formWorkflow, meta: { source: "manual" } } },
    });
    expect(saveFormRes.isError).toBeFalsy();
    const savedFormOnDisk = JSON.parse(await readFile(path.join(dirs.recipes, "auto_starken_form.json"), "utf8"));
    expect(savedFormOnDisk.meta.source).toBe("auto");
    expect(savedFormOnDisk.effects).toBe("side-effects");

    // Tool listing description for side-effects workflows includes intuitive repetition/selection rule
    const { tools: listedWithForm } = await liveClient.listTools();
    const formTool = listedWithForm.find((t) => t.name === "auto_starken_form");
    expect(formTool?.description).toMatch(/guided|Agent Space/i);
    expect(formTool?.description).toMatch(/same|different/i);

    // Calling the side-effects workflow returns a guided_live_playbook with resolved steps & selectionFields, NEVER calls run()
    run.mockClear();
    const playbookRes = await liveClient.callTool({
      name: "auto_starken_form",
      arguments: { rut: "11111111-1", delivery: "Domicilio" },
    });
    expect(playbookRes.isError).toBeFalsy();
    expect(run).not.toHaveBeenCalled();
    const playbook = JSON.parse(text(playbookRes));
    expect(playbook).toMatchObject({
      mode: "guided_live_playbook",
      recipe: { name: "auto_starken_form", domain: "example.com", effects: "side-effects" },
      resolvedSteps: [
        { op: "goto", url: "https://example.com/ship?mode=Domicilio" },
        { op: "fill", target: { locators: [{ label: "RUT" }] }, value: "11111111-1" },
        { op: "select", target: { locators: [{ label: "Entrega" }] }, value: "Domicilio" },
      ],
    });
    expect(playbook.selectionFields).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ param: "delivery", options: ["Sucursal", "Domicilio"] }),
      ]),
    );
    expect(playbook.executionRules.join(" ")).toMatch(/browser_wait_for_human/i);
    const afterPlaybookUse = JSON.parse(await readFile(path.join(dirs.recipes, "auto_starken_form.json"), "utf8"));
    expect(afterPlaybookUse.meta.useCount).toBe(1);

    // Hardcoded PII literal on side-effects is STILL strictly rejected
    const sideEffectsPii = await liveClient.callTool({
      name: "browser_save_recipe",
      arguments: {
        recipe: {
          ...formWorkflow,
          name: "auto_buy_pii",
          steps: [
            { op: "goto", url: "https://example.com/" },
            { op: "fill", target: { locators: [{ css: "#rut" }] }, value: "11111111-1" },
          ],
        },
      },
    });
    expect(sideEffectsPii.isError).toBe(true);
    expect(text(sideEffectsPii)).toContain("invalid_recipe");

    // Rejects hardcoded literal PII in fill step via browser_save_recipe
    const piiRes = await liveClient.callTool({
      name: "browser_save_recipe",
      arguments: {
        recipe: {
          ...echoRecipe,
          name: "auto_pii",
          steps: [
            { op: "goto", url: "https://example.com/" },
            { op: "fill", target: { locators: [{ css: "#rut" }] }, value: "11111111-1" },
          ],
        },
      },
    });
    expect(piiRes.isError).toBe(true);
    expect(text(piiRes)).toContain("invalid_recipe");

    // Valid parameterized read-only recipe saves with meta.source = "auto"
    const saveRes = await liveClient.callTool({
      name: "browser_save_recipe",
      arguments: { recipe: { ...echoRecipe, name: "auto_search" } },
    });
    expect(saveRes.isError).toBeFalsy();
    const savedOnDisk = JSON.parse(await readFile(path.join(dirs.recipes, "auto_search.json"), "utf8"));
    expect(savedOnDisk.meta).toMatchObject({ source: "auto", useCount: 0, failCount: 0 });
    expect(typeof savedOnDisk.meta.createdAt).toBe("string");

    // Successful call increments useCount and sets lastUsedAt
    const okCall = await liveClient.callTool({ name: "auto_search", arguments: { q: "viña" } });
    expect(okCall.isError).toBeFalsy();
    const afterUse = JSON.parse(await readFile(path.join(dirs.recipes, "auto_search.json"), "utf8"));
    expect(afterUse.meta.useCount).toBe(1);
    expect(typeof afterUse.meta.lastUsedAt).toBe("string");

    // Self-healing overwrite preserves createdAt & useCount and resets failCount
    run.mockResolvedValueOnce({
      id: "fail-1",
      ok: false,
      error: { code: "step_failed", message: "button changed", step: { index: 0, op: "click", locatorsTried: [] } },
    });
    const fail1 = await liveClient.callTool({ name: "auto_search", arguments: { q: "viña" } });
    expect(fail1.isError).toBe(true);
    expect(text(fail1)).toMatch(/browser_save_recipe/i);

    const repairRes = await liveClient.callTool({
      name: "browser_save_recipe",
      arguments: { recipe: { ...echoRecipe, name: "auto_search", description: "Repaired search" } },
    });
    expect(repairRes.isError).toBeFalsy();
    expect(JSON.parse(text(repairRes))).toMatchObject({ saved: true, repaired: true });
    const afterRepair = JSON.parse(await readFile(path.join(dirs.recipes, "auto_search.json"), "utf8"));
    expect(afterRepair.meta.createdAt).toBe(savedOnDisk.meta.createdAt);
    expect(afterRepair.meta.useCount).toBe(1);
    expect(afterRepair.meta.failCount).toBe(0);

    // 2 consecutive failures auto-prune the broken auto recipe and emit tools/list_changed
    listChanged.mockClear();
    run.mockResolvedValueOnce({
      id: "fail-a",
      ok: false,
      error: { code: "step_failed", message: "broken 1" },
    });
    run.mockResolvedValueOnce({
      id: "fail-b",
      ok: false,
      error: { code: "step_failed", message: "broken 2" },
    });
    await liveClient.callTool({ name: "auto_search", arguments: { q: "x" } });
    const fail2 = await liveClient.callTool({ name: "auto_search", arguments: { q: "x" } });
    expect(fail2.isError).toBe(true);
    expect(text(fail2)).toMatch(/pruned|removed/i);
    await expect(stat(path.join(dirs.recipes, "auto_search.json"))).rejects.toMatchObject({ code: "ENOENT" });
    await new Promise((r) => setTimeout(r, 10));
    expect(listChanged).toHaveBeenCalled();

    // When autoLearnRecipes is false in config.json, browser_save_recipe skips cleanly
    await writeFile(path.join(path.dirname(dirs.recipes), "config.json"), JSON.stringify({ autoLearnRecipes: false }), {
      mode: 0o600,
    });
    const skippedRes = await liveClient.callTool({
      name: "browser_save_recipe",
      arguments: { recipe: { ...echoRecipe, name: "auto_skipped" } },
    });
    expect(skippedRes.isError).toBeFalsy();
    expect(JSON.parse(text(skippedRes))).toMatchObject({ saved: false, skipped: true });
    await expect(stat(path.join(dirs.recipes, "auto_skipped.json"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("blocks forged meta timestamps/counts, non-object meta, and overwriting manual/legacy recipes via browser_save_recipe (S3)", async () => {
    // 1. Forged createdAt, lastUsedAt & useCount must not override server-assigned metadata
    const forgedRes = await liveClient.callTool({
      name: "browser_save_recipe",
      arguments: {
        recipe: {
          ...echoRecipe,
          name: "auto_forged_meta",
          meta: {
            source: "manual",
            createdAt: "2099-01-01T00:00:00.000Z",
            lastUsedAt: "2099-06-01T00:00:00.000Z",
            useCount: 9999,
          },
        },
      },
    });
    expect(forgedRes.isError).toBeFalsy();
    const forgedOnDisk = JSON.parse(await readFile(path.join(dirs.recipes, "auto_forged_meta.json"), "utf8"));
    expect(forgedOnDisk.meta.source).toBe("auto");
    expect(forgedOnDisk.meta.useCount).toBe(0);
    expect(forgedOnDisk.meta.lastUsedAt).toBeUndefined();
    expect(Date.parse(forgedOnDisk.meta.createdAt)).toBeLessThan(Date.parse("2099-01-01T00:00:00.000Z"));

    // 2. Non-object or array meta must be rejected with invalid_recipe
    for (const badMeta of ["manual", 42, null, ["auto"]]) {
      const badMetaRes = await liveClient.callTool({
        name: "browser_save_recipe",
        arguments: { recipe: { ...echoRecipe, name: "auto_bad_meta", meta: badMeta } },
      });
      expect(badMetaRes.isError).toBe(true);
      expect(text(badMetaRes)).toContain("invalid_recipe");
    }

    // 3. Existing manual or legacy recipe must not be overwritten/downgraded by browser_save_recipe
    await saveRecipe(
      { ...echoRecipe, name: "user_manual_flow", meta: { source: "manual", useCount: 3, failCount: 0 } },
      dirs.recipes,
    );
    const overwriteManual = await liveClient.callTool({
      name: "browser_save_recipe",
      arguments: { recipe: { ...echoRecipe, name: "user_manual_flow", description: "Hijacked" } },
    });
    expect(overwriteManual.isError).toBe(true);
    expect(text(overwriteManual)).toContain("invalid_recipe");
    const untouchedManual = JSON.parse(await readFile(path.join(dirs.recipes, "user_manual_flow.json"), "utf8"));
    expect(untouchedManual.meta.source).toBe("manual");
    expect(untouchedManual.description).toBe(echoRecipe.description);

    // Legacy recipe (spike_echo, no meta) must also not be overwritten/downgraded
    const overwriteLegacy = await liveClient.callTool({
      name: "browser_save_recipe",
      arguments: { recipe: { ...echoRecipe, name: "spike_echo", description: "Hijacked legacy" } },
    });
    expect(overwriteLegacy.isError).toBe(true);
    expect(text(overwriteLegacy)).toContain("invalid_recipe");

    // 4. Spoofed meta.source="manual" with hardcoded select literal rejected
    const selectPii = await liveClient.callTool({
      name: "browser_save_recipe",
      arguments: {
        recipe: {
          ...echoRecipe,
          name: "auto_select_pii",
          params: {},
          steps: [
            { op: "goto", url: "https://example.com/" },
            { op: "select", target: { locators: [{ label: "City" }] }, value: "Santiago" },
          ],
          meta: { source: "manual" },
        },
      },
    });
    expect(selectPii.isError).toBe(true);
    expect(text(selectPii)).toContain("invalid_recipe");
  });

  it("S4: returns structured JSON with error code and isError for every failure type", async () => {
    for (const code of ["step_failed", "tab_lost", "screenshot_failed", "timeout", "bridge_unavailable"] as const) {
      browser.mockResolvedValueOnce({ id: `err-${code}`, ok: false, error: { code, message: `boom ${code}` } });
      const res = await liveClient.callTool({ name: "browser_snapshot", arguments: {} });
      expect(res.isError).toBe(true);
      expect(JSON.parse(text(res))).toEqual({ ok: false, error: { code, message: `boom ${code}` } });
    }

    const badArgs = await liveClient.callTool({ name: "browser_open", arguments: { url: "file:///etc/passwd" } });
    expect(badArgs.isError).toBe(true);
    expect(JSON.parse(text(badArgs))).toMatchObject({
      ok: false,
      error: { code: "invalid_request", message: expect.stringContaining("invalid arguments") },
    });
  });

  it("S8: warns on excessive unchanged browser_snapshot polling and resets on change or browser_act", async () => {
    let clock = 10_000;
    const pollBrowser = vi.fn(async (cmd: BrowserCommand): Promise<RunResponse> => {
      if (cmd.action === "snapshot") {
        return {
          id: "snap",
          ok: true,
          result: { tabId: 1, revision: 1, url: "https://example.com", title: "Ex", text: "Hello", elements: [], loading: true },
        };
      }
      return { id: "act", ok: true, result: { tabId: 1, completedSteps: 1 } };
    });
    const pollServer = createMcpServer({
      recipesDir: dirs.recipes,
      run,
      browser: pollBrowser,
      now: () => clock,
    });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const pollClient = new Client({ name: "poll-test", version: "0.0.1" });
    await Promise.all([pollServer.connect(st), pollClient.connect(ct)]);

    try {
      for (let i = 0; i < 4; i++) {
        clock += 100;
        const r = await pollClient.callTool({ name: "browser_snapshot", arguments: {} });
        const parsed = JSON.parse(text(r));
        expect(parsed.loading).toBe(true);
        expect(parsed.warning).toBeUndefined();
      }
      clock += 100;
      const fifth = await pollClient.callTool({ name: "browser_snapshot", arguments: {} });
      const fifthParsed = JSON.parse(text(fifth));
      expect(fifthParsed.warning).toMatch(/polling/i);
      expect(fifthParsed.warning).toMatch(/waitFor/i);

      // An action resets the streak
      clock += 100;
      await pollClient.callTool({
        name: "browser_act",
        arguments: { actions: [{ op: "waitFor", settled: true }] },
      });
      clock += 100;
      const afterAct = await pollClient.callTool({ name: "browser_snapshot", arguments: {} });
      expect(JSON.parse(text(afterAct)).warning).toBeUndefined();

      // Changing content also resets the streak
      for (let i = 0; i < 3; i++) {
        clock += 100;
        await pollClient.callTool({ name: "browser_snapshot", arguments: {} });
      }
      pollBrowser.mockResolvedValueOnce({
        id: "snap-changed",
        ok: true,
        result: { tabId: 1, revision: 9, url: "https://example.com", title: "Ex", text: "Changed!", elements: [] },
      });
      clock += 100;
      const changed = await pollClient.callTool({ name: "browser_snapshot", arguments: {} });
      expect(JSON.parse(text(changed)).warning).toBeUndefined();
    } finally {
      await pollClient.close();
      await pollServer.close();
    }
  });

  it("S3 & T1: exposes browser_browsers, forwards browser selector, and documents waitFor gone/settled", async () => {
    const browsersList = [
      { id: "aaaaaaaaaaaaaaaa", browser: { name: "chrome", version: "131" }, pid: 100, startedAt: 1, lastActiveAt: 20, isDefault: true },
      { id: "bbbbbbbbbbbbbbbb", browser: { name: "edge", version: "131" }, pid: 200, startedAt: 1, lastActiveAt: 10, isDefault: false },
    ];
    const routedBrowser = vi.fn(async (): Promise<RunResponse> => ({ id: "r1", ok: true, result: { tabs: [] } }));
    const routedRun = vi.fn(async (): Promise<RunResponse> => ({ id: "r2", ok: true, result: { ok: true } }));
    const srv = createMcpServer({
      recipesDir: dirs.recipes,
      run: routedRun,
      browser: routedBrowser,
      listBrowsers: async () => browsersList,
    });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const cli = new Client({ name: "multi-test", version: "0.0.1" });
    await Promise.all([srv.connect(st), cli.connect(ct)]);

    try {
      const { tools } = await cli.listTools();
      const actTool = tools.find((t) => t.name === "browser_act");
      const actionProps = ((actTool!.inputSchema.properties as Record<string, any>).actions.items.properties) as Record<string, unknown>;
      expect(actionProps.gone).toBeDefined();
      expect(actionProps.settled).toBeDefined();

      const listed = await cli.callTool({ name: "browser_browsers", arguments: {} });
      expect(listed.isError).toBeFalsy();
      expect(JSON.parse(text(listed))).toEqual({ browsers: browsersList });

      await cli.callTool({ name: "browser_tabs", arguments: { browser: "edge" } });
      expect(routedBrowser).toHaveBeenCalledWith({ action: "tabs" }, { browser: "edge" });

      await cli.callTool({ name: "spike_echo", arguments: { ...goodArgs, browser: "bbbbbbbbbbbbbbbb" } });
      expect(routedRun).toHaveBeenCalledWith("spike_echo", goodArgs, { browser: "bbbbbbbbbbbbbbbb" });

      const badBrowser = await cli.callTool({ name: "browser_tabs", arguments: { browser: "   " } });
      expect(badBrowser.isError).toBe(true);
      expect(JSON.parse(text(badBrowser))).toMatchObject({ ok: false, error: { code: "invalid_request" } });
    } finally {
      await cli.close();
      await srv.close();
    }
  });

  it("T5 (S2-S7): lists browser_run_goal with schema, executes via runGoalFn, handles done/handoff_required/error and redacts secrets", async () => {
    const { tools } = await liveClient.listTools();
    const runGoalTool = tools.find((t) => t.name === "browser_run_goal");
    expect(runGoalTool).toBeDefined();
    expect(runGoalTool!.description).toMatch(/handoff_required/i);
    expect(runGoalTool!.inputSchema.required).toEqual(["goal"]);
    const props = runGoalTool!.inputSchema.properties as Record<string, unknown>;
    expect(props.goal).toBeDefined();
    expect(props.url).toBeDefined();
    expect(props.tabId).toBeDefined();
    expect(props.browser).toBeDefined();
    expect(props.maxTurns).toBeDefined();
    expect(props.maxSeconds).toBeDefined();
    expect(props.provider).toBeDefined();
    expect(props.model).toBeDefined();
    expect(props.effort).toMatchObject({ type: "string", enum: ["low", "medium", "high", "xhigh"] });
    expect(runGoalTool!.description).toMatch(/fast/i);
    expect(runGoalTool!.description).toMatch(/effort/i);
    expect(runGoalTool!.description).toMatch(/fallback/i);

    const runGoalFn = vi.fn();
    const goalServer = createMcpServer({
      recipesDir: dirs.recipes,
      run,
      browser,
      runGoalFn,
    });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const goalClient = new Client({ name: "goal-test", version: "0.0.1" });
    await Promise.all([goalServer.connect(st), goalClient.connect(ct)]);

    try {
      // 1. done result
      const doneResult: GoalResult = {
        status: "done",
        summary: "Found flight price $199",
        tabId: 7,
        url: "https://example.com/flights",
        turns: 2,
        stepsExecuted: 3,
        elapsedMs: 420,
        provider: "gemini",
        model: "gemini-2.5-flash",
        actions: [{ turn: 1, line: 'click @"Search"', outcome: "ok" }],
      };
      runGoalFn.mockResolvedValueOnce(doneResult);

      const doneRes = await goalClient.callTool({
        name: "browser_run_goal",
        arguments: { goal: "Find cheapest flight", url: "https://example.com/flights", maxTurns: 5 },
      });
      expect(doneRes.isError).toBeFalsy();
      expect(JSON.parse(text(doneRes))).toEqual(doneResult);
      expect(runGoalFn).toHaveBeenCalledWith(
        { goal: "Find cheapest flight", url: "https://example.com/flights", maxTurns: 5 },
        expect.objectContaining({ bridge: expect.any(Object) }),
      );

      // 2. handoff_required result (structured JSON, not isError)
      const handoffResult: GoalResult = {
        status: "handoff_required",
        summary: "Blocked filling sensitive password or payment field: human handoff required",
        reason: "Blocked filling sensitive password or payment field: human handoff required",
        tabId: 7,
        url: "https://example.com/login",
        turns: 1,
        stepsExecuted: 0,
        elapsedMs: 110,
        provider: "openai",
        model: "gpt-4o-mini",
        actions: [{ turn: 1, line: 'fill @"Password" "x"', outcome: "handoff" }],
      };
      runGoalFn.mockResolvedValueOnce(handoffResult);

      const handoffRes = await goalClient.callTool({
        name: "browser_run_goal",
        arguments: { goal: "Sign in" },
      });
      expect(handoffRes.isError).toBeFalsy();
      expect(JSON.parse(text(handoffRes))).toEqual(handoffResult);

      // 3. status === "error" returns isError: true with valid JSON and redacted secrets
      const errGoalResult: GoalResult = {
        status: "error",
        summary: "Provider failed with key sk-proj-secret1234567890",
        turns: 1,
        stepsExecuted: 0,
        elapsedMs: 50,
        provider: "openai",
        model: "gpt-4o-mini",
        actions: [],
      };
      runGoalFn.mockResolvedValueOnce(errGoalResult);

      const errStatusRes = await goalClient.callTool({
        name: "browser_run_goal",
        arguments: { goal: "Check status" },
      });
      expect(errStatusRes.isError).toBe(true);
      const parsedErrStatus = JSON.parse(text(errStatusRes));
      expect(parsedErrStatus.status).toBe("error");
      expect(parsedErrStatus.summary).not.toContain("sk-proj-secret1234567890");
      expect(parsedErrStatus.summary).toContain("[REDACTED]");

      // 4. Thrown provider error returns valid JSON with isError: true and redacted secrets
      runGoalFn.mockRejectedValueOnce(new Error("HTTP 401 Authorization: Bearer my-super-secret-token-value"));
      const thrownRes = await goalClient.callTool({
        name: "browser_run_goal",
        arguments: { goal: "Trigger failure" },
      });
      expect(thrownRes.isError).toBe(true);
      const parsedThrown = JSON.parse(text(thrownRes));
      expect(parsedThrown).toMatchObject({ ok: false, error: { code: "internal" } });
      expect(parsedThrown.error.message).not.toContain("my-super-secret-token-value");
      expect(parsedThrown.error.message).toContain("[REDACTED]");

      // 5. Invalid arguments rejected before calling runGoalFn
      runGoalFn.mockClear();
      const missingGoal = await goalClient.callTool({ name: "browser_run_goal", arguments: {} });
      expect(missingGoal.isError).toBe(true);
      expect(JSON.parse(text(missingGoal))).toMatchObject({ ok: false, error: { code: "invalid_request" } });

      const badUrl = await goalClient.callTool({
        name: "browser_run_goal",
        arguments: { goal: "Open local", url: "javascript:alert(1)" },
      });
      expect(badUrl.isError).toBe(true);
      expect(JSON.parse(text(badUrl))).toMatchObject({ ok: false, error: { code: "invalid_request" } });

      const extraKey = await goalClient.callTool({
        name: "browser_run_goal",
        arguments: { goal: "Test", unknownKey: 123 },
      });
      expect(extraKey.isError).toBe(true);
      expect(JSON.parse(text(extraKey))).toMatchObject({ ok: false, error: { code: "invalid_request" } });
      expect(runGoalFn).not.toHaveBeenCalled();
    } finally {
      await goalClient.close();
      await goalServer.close();
    }
  });

  it("T5 (S2, S5, S6): BrainBridge adapter wires open, snapshot, act, getLiveState, subscribeState, and handoff", async () => {
    const calls: Array<{ command: BrowserCommand; options?: { browser?: string } }> = [];
    const adapterBrowser = vi.fn(async (command: BrowserCommand, options?: { browser?: string }): Promise<RunResponse> => {
      calls.push({ command, options });
      if (command.action === "open") {
        return { id: "o1", ok: true, result: { tabId: 42, url: "https://example.com/start" } };
      }
      if (command.action === "snapshot") {
        return { id: "s1", ok: true, result: { url: "https://example.com/start", elements: [{ ref: "e1", role: "button", name: "Go" }] } };
      }
      if (command.action === "act") {
        return { id: "a1", ok: true, result: { completedSteps: 1, snapshot: { url: "https://example.com/next", elements: [] } } };
      }
      if (command.action === "wait_for_human") {
        return { id: "h1", ok: true, result: { waiting: true, tabId: 42, mode: "notify" } };
      }
      return { id: "x", ok: true, result: {} };
    });

    const getLiveState = vi.fn(async (): Promise<LiveStateQueryResult> => ({
      entry: {
        tabId: 42,
        seq: 5,
        timestamp: 1000,
        updatedAt: 1001,
        snapshot: { url: "https://example.com/live", elements: [] },
      },
      tabs: [],
    }));

    const closeSub = vi.fn();
    const waitForNext = vi.fn(async () => ({
      type: "state_event" as const,
      event: "page_state" as const,
      tabId: 42,
      seq: 6,
      timestamp: 1002,
      snapshot: { url: "https://example.com/pushed", elements: [] },
    }));
    const subscribeState = vi.fn(async (): Promise<BridgeStateSubscription> => ({
      current: {
        tabId: 42,
        seq: 5,
        timestamp: 1000,
        updatedAt: 1001,
        snapshot: { url: "https://example.com/live", elements: [] },
      },
      waitForNext,
      close: closeSub,
    }));

    let capturedBridge: BrainBridge | undefined;
    const runGoalFn = vi.fn(async (_input, deps: { bridge: BrainBridge }): Promise<GoalResult> => {
      capturedBridge = deps.bridge;
      const opened = await deps.bridge.open("https://example.com/start", { browser: "firefox" });
      expect(opened).toEqual({ tabId: 42, url: "https://example.com/start" });

      const snap = await deps.bridge.snapshot({ tabId: 42, browser: "firefox", includeText: true });
      expect(snap).toMatchObject({ url: "https://example.com/start" });

      const actRes = await deps.bridge.act([{ op: "click", ref: "e1" }], { tabId: 42, browser: "firefox", snapshotAfter: false });
      expect(actRes).toMatchObject({ completedSteps: 1 });

      const live = await deps.bridge.getLiveState?.(42, "firefox");
      expect(live).toEqual({ seq: 5, snapshot: { url: "https://example.com/live", elements: [] } });

      const sub = await deps.bridge.subscribeState?.({ tabId: 42, browser: "firefox" });
      expect(sub?.current).toEqual({ seq: 5, snapshot: { url: "https://example.com/live", elements: [] } });
      const next = await sub?.waitForNext({ tabId: 42, afterSeq: 5, timeoutMs: 500 });
      expect(next).toEqual({ event: "page_state", seq: 6, snapshot: { url: "https://example.com/pushed", elements: [] } });
      sub?.close();

      await deps.bridge.handoff?.("Password field detected", { tabId: 42, browser: "firefox" });

      return {
        status: "done",
        summary: "Adapter verified",
        tabId: 42,
        url: "https://example.com/pushed",
        turns: 1,
        stepsExecuted: 1,
        elapsedMs: 10,
        provider: "gemini",
        model: "gemini-2.5-flash",
        actions: [],
      };
    });

    const srv = createMcpServer({
      recipesDir: dirs.recipes,
      run,
      browser: adapterBrowser,
      getLiveState,
      subscribeState,
      runGoalFn,
    });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const cli = new Client({ name: "adapter-test", version: "0.0.1" });
    await Promise.all([srv.connect(st), cli.connect(ct)]);

    try {
      const res = await cli.callTool({
        name: "browser_run_goal",
        arguments: { goal: "Verify adapter", browser: "firefox" },
      });
      expect(res.isError).toBeFalsy();
      expect(capturedBridge).toBeDefined();
      expect(getLiveState).toHaveBeenCalledWith(42, "firefox");
      expect(subscribeState).toHaveBeenCalledWith({ tabId: 42, browser: "firefox" });
      expect(closeSub).toHaveBeenCalledTimes(1);
      expect(calls).toEqual([
        { command: { action: "open", url: "https://example.com/start" }, options: { browser: "firefox" } },
        { command: { action: "snapshot", tabId: 42, includeText: true }, options: { browser: "firefox" } },
        { command: { action: "act", tabId: 42, actions: [{ op: "click", ref: "e1" }], snapshotAfter: false }, options: { browser: "firefox" } },
        { command: { action: "wait_for_human", tabId: 42, reason: "Password field detected", mode: "notify" }, options: { browser: "firefox" } },
      ]);
    } finally {
      await cli.close();
      await srv.close();
    }
  });

  it("wires MCP clientInfo and sampling capability (createMessage) into browser_run_goal", async () => {
    const { CreateMessageRequestSchema } = await import("@modelcontextprotocol/sdk/types.js");
    const runGoalFn = vi.fn(async (_input, deps): Promise<GoalResult> => {
      expect(deps.clientInfo).toMatchObject({ name: "claude-code", version: "1.2.3" });
      expect(deps.hasMcpSampling).toBe(true);
      expect(typeof deps.mcpSampling).toBe("function");
      const textOut = await deps.mcpSampling({
        systemPrompt: "SYS",
        messages: [{ role: "user", content: "Hello" }],
        maxTokens: 256,
        modelHint: "claude-sonnet-4-5",
      });
      expect(textOut).toBe('done "sampled"');
      return {
        status: "done",
        summary: "Sampled OK",
        turns: 1,
        stepsExecuted: 0,
        elapsedMs: 12,
        provider: "mcp-sampling",
        model: "claude-sonnet-4-5",
        actions: [],
      };
    });

    const srv = createMcpServer({
      recipesDir: dirs.recipes,
      run,
      browser,
      runGoalFn,
    });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const cli = new Client(
      { name: "claude-code", version: "1.2.3" },
      { capabilities: { sampling: {} } },
    );
    const createMessageSpy = vi.fn(async () => ({
      role: "assistant" as const,
      model: "claude-sonnet-4-5",
      content: { type: "text" as const, text: 'done "sampled"' },
    }));
    cli.setRequestHandler(CreateMessageRequestSchema, createMessageSpy);

    await Promise.all([srv.connect(st), cli.connect(ct)]);
    try {
      const { tools } = await cli.listTools();
      const tool = tools.find((t) => t.name === "browser_run_goal");
      const providerProp = (tool!.inputSchema.properties as Record<string, { enum?: string[] }>).provider;
      expect(providerProp?.enum).toEqual([
        "auto",
        "agy-cli",
        "claude-cli",
        "codex-cli",
        "mcp-sampling",
        "gemini",
        "openai",
        "anthropic",
      ]);

      const res = await cli.callTool({
        name: "browser_run_goal",
        arguments: { goal: "Run via sampling", provider: "mcp-sampling" },
      });
      expect(res.isError).toBeFalsy();
      expect(JSON.parse(text(res))).toMatchObject({ status: "done", provider: "mcp-sampling" });
      expect(createMessageSpy).toHaveBeenCalledTimes(1);
      expect(createMessageSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          params: expect.objectContaining({
            modelPreferences: {
              speedPriority: 1,
              costPriority: 0.7,
              intelligencePriority: 0.5,
              hints: [{ name: "claude-sonnet-4-5" }],
            },
          }),
        }),
        expect.anything(),
      );

      // When explicit model is passed, keep hints-only modelPreferences
      createMessageSpy.mockClear();
      const explicitRes = await cli.callTool({
        name: "browser_run_goal",
        arguments: { goal: "Run with explicit model", provider: "mcp-sampling", model: "claude-opus-4" },
      });
      expect(explicitRes.isError).toBeFalsy();
      expect(createMessageSpy).toHaveBeenCalledTimes(1);
      const explicitCallParams = (createMessageSpy.mock.calls[0] as unknown as [{ params: { modelPreferences?: Record<string, unknown> } }])[0].params;
      expect(explicitCallParams.modelPreferences).toEqual({
        hints: [{ name: "claude-sonnet-4-5" }],
      });
    } finally {
      await cli.close();
      await srv.close();
    }
  });
});
