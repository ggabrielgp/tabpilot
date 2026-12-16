import { describe, expect, it } from "vitest";
import {
  BrowserRequestSchema,
  BrowserInfoSchema,
  DeleteRecipeRequestSchema,
  ExtensionPushEventSchema,
  GetConfigRequestSchema,
  HostEntrySchema,
  HostRequestSchema,
  HostResponseSchema,
  ListRecipesRequestSchema,
  LiveStateRequestSchema,
  NativeBrowserSchema,
  NativeRunSchema,
  PageClosedPushEventSchema,
  PageStatePushEventSchema,
  RunRequestSchema,
  RunResponseSchema,
  SaveRecipeRequestSchema,
  SetConfigRequestSchema,
  StateStreamEventSchema,
  SubscribeStateRequestSchema,
} from "../src/index.js";

const recipe = {
  version: 0,
  name: "spike_echo",
  description: "Echo",
  domain: "example.com",
  effects: "read-only",
  params: { q: { type: "string" } },
  steps: [{ op: "goto", url: "https://example.com/?q={q}" }],
  extract: { target: { locators: [{ css: "h1" }] } },
};

describe("bridge protocol", () => {
  it("accepts a run request carrying only name and args", () => {
    const req = { id: "1", type: "run", name: "spike_echo", args: { q: "hi" } };
    expect(RunRequestSchema.parse(req)).toEqual(req);
  });

  it("rejects a run request that smuggles a recipe or extra keys", () => {
    expect(RunRequestSchema.safeParse({ id: "1", type: "run", name: "x", args: {}, recipe }).success).toBe(false);
  });

  it("rejects a run request without an id", () => {
    expect(RunRequestSchema.safeParse({ type: "run", name: "x", args: {} }).success).toBe(false);
  });

  it("validates the recipe inside a native run message", () => {
    expect(NativeRunSchema.safeParse({ id: "h1", type: "run", recipe, args: {} }).success).toBe(true);
    const bad = { ...recipe, steps: [{ op: "goto", url: "https://evil.com" }] };
    expect(NativeRunSchema.safeParse({ id: "h1", type: "run", recipe: bad, args: {} }).success).toBe(false);
  });

  it("accepts success and error responses", () => {
    expect(RunResponseSchema.parse({ id: "1", ok: true, result: { title: "x" } }).ok).toBe(true);
    const failed = {
      id: "1",
      ok: false,
      error: {
        code: "step_failed",
        message: "no element",
        step: { index: 2, op: "click", locatorsTried: [{ css: ".go" }] },
      },
    };
    expect(RunResponseSchema.parse(failed)).toEqual(failed);
  });

  it("rejects an error response with an unknown code", () => {
    const res = { id: "1", ok: false, error: { code: "oops", message: "x" } };
    expect(RunResponseSchema.safeParse(res).success).toBe(false);
  });

  it("accepts save_recipe, list_recipes, and delete_recipe host requests", () => {
    const save = HostRequestSchema.parse({ id: "r1", type: "save_recipe", recipe });
    expect(save.type).toBe("save_recipe");
    if (save.type === "save_recipe") {
      expect(save.recipe.extract.many).toBe(false);
    }
    expect(SaveRecipeRequestSchema.safeParse({ id: "r1", type: "save_recipe", recipe }).success).toBe(true);

    const list = HostRequestSchema.parse({ id: "r2", type: "list_recipes" });
    expect(list).toEqual({ id: "r2", type: "list_recipes" });
    expect(ListRecipesRequestSchema.safeParse({ id: "r2", type: "list_recipes" }).success).toBe(true);

    const del = HostRequestSchema.parse({ id: "r3", type: "delete_recipe", name: "spike_echo" });
    expect(del).toEqual({ id: "r3", type: "delete_recipe", name: "spike_echo" });
    expect(DeleteRecipeRequestSchema.safeParse({ id: "r3", type: "delete_recipe", name: "spike_echo" }).success).toBe(true);
  });

  it("rejects invalid host requests, extra keys, and non-host request types", () => {
    const badRecipe = { ...recipe, steps: [{ op: "goto", url: "https://evil.com" }] };
    expect(SaveRecipeRequestSchema.safeParse({ id: "r1", type: "save_recipe", recipe: badRecipe }).success).toBe(false);
    expect(SaveRecipeRequestSchema.safeParse({ id: "r1", type: "save_recipe", recipe, extra: 1 }).success).toBe(false);
    expect(ListRecipesRequestSchema.safeParse({ id: "r2", type: "list_recipes", extra: true }).success).toBe(false);
    expect(DeleteRecipeRequestSchema.safeParse({ id: "r3", type: "delete_recipe" }).success).toBe(false);
    expect(DeleteRecipeRequestSchema.safeParse({ id: "r3", type: "delete_recipe", name: "x", extra: 1 }).success).toBe(false);
    expect(HostRequestSchema.safeParse({ id: "", type: "list_recipes" }).success).toBe(false);
    expect(HostRequestSchema.safeParse({ id: "r4", type: "run", name: "x", args: {} }).success).toBe(false);
  });

  it("validates host responses and distinguishes them from native runs and run responses", () => {
    const okRes = { id: "r1", type: "host_response", ok: true, data: [recipe] };
    expect(HostResponseSchema.parse(okRes)).toEqual(okRes);

    const errRes = {
      id: "r2",
      type: "host_response",
      ok: false,
      error: { code: "invalid_recipe", message: "bad recipe" },
    };
    expect(HostResponseSchema.parse(errRes)).toEqual(errRes);

    // Distinct from NativeRun (type: "run") and RunResponse (no type field)
    expect(HostResponseSchema.safeParse({ id: "h1", type: "run", recipe, args: {} }).success).toBe(false);
    expect(HostResponseSchema.safeParse({ id: "h1", ok: true, result: {} }).success).toBe(false);
    expect(HostResponseSchema.safeParse({ id: "r3", type: "host_response", ok: false, error: { code: "nope", message: "x" } }).success).toBe(false);
    expect(HostResponseSchema.safeParse({ id: "r4", type: "host_response", ok: true, data: null, extra: 1 }).success).toBe(false);
  });

  it("accepts browser requests and live-agent error codes", () => {
    const req = {
      id: "b1",
      type: "browser",
      command: { action: "open", url: "https://example.com" },
    };
    expect(BrowserRequestSchema.parse(req)).toEqual(req);
    expect(NativeBrowserSchema.parse(req)).toEqual(req);

    expect(
      BrowserRequestSchema.safeParse({
        id: "b2",
        type: "browser",
        command: { action: "open", url: "javascript:alert(1)" },
      }).success,
    ).toBe(false);
    expect(BrowserRequestSchema.safeParse({ ...req, extra: true }).success).toBe(false);
    expect(BrowserRequestSchema.safeParse({ id: "", type: "browser", command: { action: "tabs" } }).success).toBe(false);

    const closeForced = {
      id: "b-close-force",
      type: "browser",
      command: { action: "close", tabId: 7, force: true },
    };
    expect(BrowserRequestSchema.parse(closeForced)).toEqual(closeForced);
    expect(
      BrowserRequestSchema.safeParse({
        id: "b-close-bad",
        type: "browser",
        command: { action: "close", tabId: 7, force: "yes" },
      }).success,
    ).toBe(false);

    for (const code of ["handoff_required", "paused_by_user", "tab_not_owned", "tab_lost", "screenshot_failed"] as const) {
      expect(RunResponseSchema.parse({ id: "b1", ok: false, error: { code, message: "msg" } })).toEqual({
        id: "b1",
        ok: false,
        error: { code, message: "msg" },
      });
    }
  });

  it("accepts get_config and set_config host requests and rejects invalid payloads", () => {
    const getCfg = HostRequestSchema.parse({ id: "cfg-1", type: "get_config" });
    expect(getCfg).toEqual({ id: "cfg-1", type: "get_config" });
    expect(GetConfigRequestSchema.parse({ id: "cfg-1", type: "get_config" })).toEqual({
      id: "cfg-1",
      type: "get_config",
    });

    const setCfg = HostRequestSchema.parse({ id: "cfg-2", type: "set_config", config: { locale: "es" } });
    expect(setCfg).toEqual({
      id: "cfg-2",
      type: "set_config",
      config: {
        locale: "es",
        keepTabsOpen: false,
        pauseOnBrowserPrompts: true,
        showVisualOverlay: true,
        autoLearnRecipes: true,
      },
    });
    expect(SetConfigRequestSchema.parse({ id: "cfg-3", type: "set_config", config: {} })).toEqual({
      id: "cfg-3",
      type: "set_config",
      config: {
        locale: "en",
        keepTabsOpen: false,
        pauseOnBrowserPrompts: true,
        showVisualOverlay: true,
        autoLearnRecipes: true,
      },
    });
    expect(
      SetConfigRequestSchema.parse({
        id: "cfg-4",
        type: "set_config",
        config: {
          locale: "es",
          keepTabsOpen: true,
          pauseOnBrowserPrompts: false,
          showVisualOverlay: false,
          autoLearnRecipes: false,
        },
      }),
    ).toEqual({
      id: "cfg-4",
      type: "set_config",
      config: {
        locale: "es",
        keepTabsOpen: true,
        pauseOnBrowserPrompts: false,
        showVisualOverlay: false,
        autoLearnRecipes: false,
      },
    });

    expect(GetConfigRequestSchema.safeParse({ id: "cfg-1", type: "get_config", extra: 1 }).success).toBe(false);
    expect(SetConfigRequestSchema.safeParse({ id: "cfg-2", type: "set_config" }).success).toBe(false);
    expect(
      SetConfigRequestSchema.safeParse({ id: "cfg-2", type: "set_config", config: { locale: "fr" } }).success,
    ).toBe(false);
    expect(
      SetConfigRequestSchema.safeParse({ id: "cfg-2", type: "set_config", config: { keepTabsOpen: "yes" } }).success,
    ).toBe(false);
    expect(
      SetConfigRequestSchema.safeParse({
        id: "cfg-2",
        type: "set_config",
        config: { locale: "en", extra: true },
      }).success,
    ).toBe(false);
    expect(
      SetConfigRequestSchema.safeParse({
        id: "cfg-2",
        type: "set_config",
        config: { locale: "en" },
        extra: true,
      }).success,
    ).toBe(false);
  });

  it("accepts an identify request carrying the browser name and version, and nothing else", () => {
    const req = { id: "i1", type: "identify", browser: { name: "edge", version: "125.0.1" } };
    expect(HostRequestSchema.parse(req)).toEqual(req);
    expect(HostRequestSchema.safeParse({ ...req, extra: 1 }).success).toBe(false);
    expect(HostRequestSchema.safeParse({ id: "i1", type: "identify" }).success).toBe(false);
  });

  it.each(["Chrome", "", "a b", "chrome/../x", "x".repeat(33), "1chrome", "bad/name"])(
    "refuses the browser name %j",
    (name) => {
      expect(BrowserInfoSchema.safeParse({ name, version: "1" }).success).toBe(false);
    },
  );

  it("validates host registry entries strictly", () => {
    const entry = {
      hostId: "0123456789abcdef",
      endpoint: String.raw`\\.\pipe\tabpilot-0123456789abcdef0123456789abcdef`,
      browser: { name: "firefox", version: "140.0" },
      pid: 42,
      startedAt: 1_700_000_000_000,
      lastActiveAt: 1_700_000_000_500,
    };
    expect(HostEntrySchema.parse(entry)).toEqual(entry);
    const { browser: _browser, ...withoutBrowser } = entry;
    expect(HostEntrySchema.parse(withoutBrowser)).toEqual(withoutBrowser);
    expect(HostEntrySchema.safeParse({ ...entry, hostId: "../../evil" }).success).toBe(false);
    expect(HostEntrySchema.safeParse({ ...entry, hostId: "0123456789ABCDEF" }).success).toBe(false);
    expect(HostEntrySchema.safeParse({ ...entry, pid: 0 }).success).toBe(false);
    expect(HostEntrySchema.safeParse({ ...entry, extra: true }).success).toBe(false);
  });

  it("validates extension push events (page_state and page_closed) strictly", () => {
    const pageState = {
      type: "page_state" as const,
      tabId: 0,
      seq: 0,
      timestamp: 0,
      snapshot: { url: "https://example.com", elements: [] },
    };
    expect(PageStatePushEventSchema.parse(pageState)).toEqual(pageState);
    expect(ExtensionPushEventSchema.parse(pageState)).toEqual(pageState);

    const pageClosed = {
      type: "page_closed" as const,
      tabId: 12,
      timestamp: 1_700_000_000_000,
    };
    expect(PageClosedPushEventSchema.parse(pageClosed)).toEqual(pageClosed);
    expect(ExtensionPushEventSchema.parse(pageClosed)).toEqual(pageClosed);

    // Bounds & types
    expect(PageStatePushEventSchema.safeParse({ ...pageState, tabId: -1 }).success).toBe(false);
    expect(PageStatePushEventSchema.safeParse({ ...pageState, tabId: 1.5 }).success).toBe(false);
    expect(PageStatePushEventSchema.safeParse({ ...pageState, seq: -1 }).success).toBe(false);
    expect(PageStatePushEventSchema.safeParse({ ...pageState, seq: 0.5 }).success).toBe(false);
    expect(PageStatePushEventSchema.safeParse({ ...pageState, timestamp: -1 }).success).toBe(false);
    expect(PageStatePushEventSchema.safeParse({ ...pageState, snapshot: "bad" }).success).toBe(false);
    expect(PageStatePushEventSchema.safeParse({ ...pageState, extra: true }).success).toBe(false);

    expect(PageClosedPushEventSchema.safeParse({ ...pageClosed, tabId: -1 }).success).toBe(false);
    expect(PageClosedPushEventSchema.safeParse({ ...pageClosed, timestamp: -1 }).success).toBe(false);
    expect(PageClosedPushEventSchema.safeParse({ ...pageClosed, extra: 1 }).success).toBe(false);

    expect(ExtensionPushEventSchema.safeParse({ type: "other", tabId: 1, timestamp: 1 }).success).toBe(false);
  });

  it("validates get_live_state and subscribe_state requests strictly", () => {
    expect(LiveStateRequestSchema.parse({ id: "ls1", type: "get_live_state" })).toEqual({
      id: "ls1",
      type: "get_live_state",
    });
    expect(LiveStateRequestSchema.parse({ id: "ls2", type: "get_live_state", tabId: 0 })).toEqual({
      id: "ls2",
      type: "get_live_state",
      tabId: 0,
    });
    expect(LiveStateRequestSchema.safeParse({ id: "", type: "get_live_state" }).success).toBe(false);
    expect(LiveStateRequestSchema.safeParse({ id: "ls1", type: "get_live_state", tabId: -1 }).success).toBe(false);
    expect(LiveStateRequestSchema.safeParse({ id: "ls1", type: "get_live_state", tabId: 2.5 }).success).toBe(false);
    expect(LiveStateRequestSchema.safeParse({ id: "ls1", type: "get_live_state", extra: true }).success).toBe(false);

    expect(SubscribeStateRequestSchema.parse({ id: "sub1", type: "subscribe_state" })).toEqual({
      id: "sub1",
      type: "subscribe_state",
    });
    expect(SubscribeStateRequestSchema.parse({ id: "sub2", type: "subscribe_state", tabId: 7 })).toEqual({
      id: "sub2",
      type: "subscribe_state",
      tabId: 7,
    });
    expect(SubscribeStateRequestSchema.safeParse({ id: "", type: "subscribe_state" }).success).toBe(false);
    expect(SubscribeStateRequestSchema.safeParse({ id: "sub1", type: "subscribe_state", tabId: -1 }).success).toBe(
      false,
    );
    expect(SubscribeStateRequestSchema.safeParse({ id: "sub1", type: "subscribe_state", extra: 1 }).success).toBe(
      false,
    );
  });

  it("validates state_event stream payloads discriminated by event strictly", () => {
    const stateEv = {
      type: "state_event" as const,
      event: "page_state" as const,
      tabId: 5,
      seq: 3,
      timestamp: 1_700_000_001_000,
      snapshot: { title: "Demo" },
    };
    expect(StateStreamEventSchema.parse(stateEv)).toEqual(stateEv);

    const closedEv = {
      type: "state_event" as const,
      event: "page_closed" as const,
      tabId: 5,
      timestamp: 1_700_000_002_000,
    };
    expect(StateStreamEventSchema.parse(closedEv)).toEqual(closedEv);

    expect(StateStreamEventSchema.safeParse({ ...stateEv, type: "other" }).success).toBe(false);
    expect(StateStreamEventSchema.safeParse({ ...stateEv, event: "unknown" }).success).toBe(false);
    expect(StateStreamEventSchema.safeParse({ ...stateEv, seq: -1 }).success).toBe(false);
    expect(StateStreamEventSchema.safeParse({ ...stateEv, extra: true }).success).toBe(false);
    expect(StateStreamEventSchema.safeParse({ ...closedEv, tabId: -1 }).success).toBe(false);
    expect(StateStreamEventSchema.safeParse({ ...closedEv, seq: 1 }).success).toBe(false);
    expect(StateStreamEventSchema.safeParse({ ...closedEv, extra: true }).success).toBe(false);
  });
});
