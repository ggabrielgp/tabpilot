import { describe, expect, it } from "vitest";
import {
  BrowserCommandSchema,
  BrowserPromptTypeSchema,
  HttpUrlSchema,
  LIVE_PROGRESS_MESSAGE_TYPE,
  LIVE_TOOL_NAMES,
  LiveActionSchema,
  LiveProgressMessageSchema,
  LiveRefSchema,
  LocaleSchema,
  UserConfigSchema,
  type BrowserPromptType,
  type UserConfig,
  type UserConfigInput,
} from "../src/index.js";

describe("HttpUrlSchema", () => {
  it.each([
    "https://example.com",
    "http://example.com/path?q=1#frag",
    "https://sub.example.com:8443/a/b",
    "http://localhost:3000/test",
    "http://[::1]:8080/",
    "HTTPS://EXAMPLE.COM/Path",
  ])("accepts valid http(s) URL %s", (url) => {
    expect(HttpUrlSchema.parse(url)).toBe(url);
  });

  it.each([
    ["empty string", ""],
    ["file scheme", "file:///etc/passwd"],
    ["javascript scheme", "javascript:alert(1)"],
    ["about scheme", "about:blank"],
    ["chrome scheme", "chrome://settings"],
    ["moz-extension scheme", "moz-extension://1234-5678/page.html"],
    ["data scheme", "data:text/html,<h1>hi</h1>"],
    ["ftp scheme", "ftp://example.com/file"],
    ["missing double slash", "https:example.com/path"],
    ["missing host", "https://"],
    ["empty authority", "https:///path"],
    ["leading whitespace", " https://example.com"],
    ["trailing whitespace", "https://example.com "],
    ["embedded space", "https://example.com/a b"],
    ["embedded newline", "https://example.com/\nfoo"],
    ["embedded tab", "https://example.com/\tfoo"],
    ["control char", "https://example.com/\u0007"],
    ["DEL char", "https://example.com/\u007f"],
    ["backslash", "https://example.com\\evil.com"],
    ["invalid authority", "http://user:pass@"],
  ])("rejects unsafe or malformed URL (%s)", (_label, url) => {
    expect(HttpUrlSchema.safeParse(url).success).toBe(false);
  });
});

describe("LiveRefSchema", () => {
  it.each(["e1", "e9", "e10", "e42", "e99999"])("accepts valid ref %s", (ref) => {
    expect(LiveRefSchema.parse(ref)).toBe(ref);
  });

  it.each(["", "e", "e0", "e01", "e100000", "E1", "x1", "1", "e1 "])("rejects invalid ref %j", (ref) => {
    expect(LiveRefSchema.safeParse(ref).success).toBe(false);
  });
});

describe("LiveActionSchema", () => {
  const sampleTarget = { locators: [{ role: "button", name: "Submit" }] };

  it("accepts all 7 valid action variants", () => {
    expect(LiveActionSchema.parse({ op: "goto", url: "https://example.com" })).toEqual({
      op: "goto",
      url: "https://example.com",
    });
    expect(LiveActionSchema.parse({ op: "click", ref: "e1" })).toEqual({ op: "click", ref: "e1" });
    expect(LiveActionSchema.parse({ op: "click", target: sampleTarget })).toEqual({
      op: "click",
      target: sampleTarget,
    });
    expect(LiveActionSchema.parse({ op: "fill", ref: "e2", value: "hello world" })).toEqual({
      op: "fill",
      ref: "e2",
      value: "hello world",
    });
    expect(LiveActionSchema.parse({ op: "fill", target: sampleTarget, value: "" })).toEqual({
      op: "fill",
      target: sampleTarget,
      value: "",
    });
    expect(LiveActionSchema.parse({ op: "select", ref: "e3", value: "opt1" })).toEqual({
      op: "select",
      ref: "e3",
      value: "opt1",
    });
    expect(LiveActionSchema.parse({ op: "press", key: "Enter" })).toEqual({ op: "press", key: "Enter" });
    expect(LiveActionSchema.parse({ op: "press", key: "Escape", ref: "e4" })).toEqual({
      op: "press",
      key: "Escape",
      ref: "e4",
    });
    expect(LiveActionSchema.parse({ op: "scroll", direction: "down", amount: 500, ref: "e5" })).toEqual({
      op: "scroll",
      direction: "down",
      amount: 500,
      ref: "e5",
    });
    expect(LiveActionSchema.parse({ op: "scroll", direction: "top" })).toEqual({
      op: "scroll",
      direction: "top",
    });
    expect(LiveActionSchema.parse({ op: "waitFor", text: "Loaded", timeoutMs: 5000 })).toEqual({
      op: "waitFor",
      text: "Loaded",
      timeoutMs: 5000,
    });
    expect(LiveActionSchema.parse({ op: "waitFor", ref: "e6" })).toEqual({ op: "waitFor", ref: "e6" });
    expect(LiveActionSchema.parse({ op: "waitFor", target: sampleTarget })).toEqual({
      op: "waitFor",
      target: sampleTarget,
    });
  });

  it("rejects click, fill, and select without ref or target", () => {
    expect(LiveActionSchema.safeParse({ op: "click" }).success).toBe(false);
    expect(LiveActionSchema.safeParse({ op: "fill", value: "abc" }).success).toBe(false);
    expect(LiveActionSchema.safeParse({ op: "select", value: "abc" }).success).toBe(false);
  });

  it("rejects waitFor without ref, target, or text", () => {
    expect(LiveActionSchema.safeParse({ op: "waitFor" }).success).toBe(false);
    expect(LiveActionSchema.safeParse({ op: "waitFor", timeoutMs: 1000 }).success).toBe(false);
  });

  it("rejects lone UTF-16 surrogates in fill value", () => {
    expect(LiveActionSchema.safeParse({ op: "fill", ref: "e1", value: "bad\uD800text" }).success).toBe(false);
    expect(LiveActionSchema.safeParse({ op: "fill", ref: "e1", value: "bad\uDC00text" }).success).toBe(false);
    // Valid surrogate pair (emoji) is accepted
    expect(LiveActionSchema.safeParse({ op: "fill", ref: "e1", value: "good \uD83D\uDE00" }).success).toBe(true);
  });

  it("enforces bounds and strict object keys across action variants", () => {
    expect(LiveActionSchema.safeParse({ op: "goto", url: "javascript:alert(1)" }).success).toBe(false);
    expect(LiveActionSchema.safeParse({ op: "press", key: "" }).success).toBe(false);
    expect(LiveActionSchema.safeParse({ op: "press", key: "a".repeat(33) }).success).toBe(false);
    expect(LiveActionSchema.safeParse({ op: "scroll", direction: "left" }).success).toBe(false);
    expect(LiveActionSchema.safeParse({ op: "scroll", direction: "down", amount: 0 }).success).toBe(false);
    expect(LiveActionSchema.safeParse({ op: "scroll", direction: "down", amount: 10001 }).success).toBe(false);
    expect(LiveActionSchema.safeParse({ op: "scroll", direction: "down", amount: 12.5 }).success).toBe(false);
    expect(LiveActionSchema.safeParse({ op: "waitFor", text: "" }).success).toBe(false);
    expect(LiveActionSchema.safeParse({ op: "waitFor", text: "x".repeat(201) }).success).toBe(false);
    expect(LiveActionSchema.safeParse({ op: "waitFor", ref: "e1", timeoutMs: 30001 }).success).toBe(false);
    expect(LiveActionSchema.safeParse({ op: "click", ref: "e1", extra: true }).success).toBe(false);
  });
});

describe("BrowserCommandSchema", () => {
  it("accepts all 8 browser command variants including get_trace", () => {
    expect(BrowserCommandSchema.parse({ action: "open", url: "https://example.com", newTab: true })).toEqual({
      action: "open",
      url: "https://example.com",
      newTab: true,
    });
    expect(BrowserCommandSchema.parse({ action: "tabs" })).toEqual({ action: "tabs" });
    expect(BrowserCommandSchema.parse({ action: "close", tabId: 42 })).toEqual({ action: "close", tabId: 42 });
    expect(BrowserCommandSchema.parse({ action: "close", tabId: 42, force: true })).toEqual({
      action: "close",
      tabId: 42,
      force: true,
    });
    expect(BrowserCommandSchema.parse({ action: "close", tabId: 42, force: false })).toEqual({
      action: "close",
      tabId: 42,
      force: false,
    });
    expect(BrowserCommandSchema.parse({ action: "release" })).toEqual({ action: "release" });
    expect(BrowserCommandSchema.parse({ action: "release", tabId: 42 })).toEqual({ action: "release", tabId: 42 });
    expect(BrowserCommandSchema.safeParse({ action: "release", tabId: 0 }).success).toBe(false);
    expect(LIVE_TOOL_NAMES).toContain("browser_release");
    expect(
      BrowserCommandSchema.parse({ action: "snapshot", tabId: 42, maxElements: 100, includeText: true }),
    ).toEqual({
      action: "snapshot",
      tabId: 42,
      maxElements: 100,
      includeText: true,
    });
    expect(
      BrowserCommandSchema.parse({
        action: "act",
        tabId: 42,
        actions: [{ op: "click", ref: "e1" }],
        visual: false,
        snapshotAfter: true,
      }),
    ).toEqual({
      action: "act",
      tabId: 42,
      actions: [{ op: "click", ref: "e1" }],
      visual: false,
      snapshotAfter: true,
    });
    expect(BrowserCommandSchema.parse({ action: "screenshot", tabId: 42, quality: 80 })).toEqual({
      action: "screenshot",
      tabId: 42,
      quality: 80,
    });
    expect(BrowserCommandSchema.parse({ action: "get_trace" })).toEqual({ action: "get_trace" });
    expect(BrowserCommandSchema.parse({ action: "get_trace", tabId: 42 })).toEqual({ action: "get_trace", tabId: 42 });
    expect(
      BrowserCommandSchema.parse({
        action: "wait_for_human",
        tabId: 42,
        reason: "Complete 2FA challenge",
        timeoutMs: 120000,
      }),
    ).toEqual({
      action: "wait_for_human",
      tabId: 42,
      reason: "Complete 2FA challenge",
      timeoutMs: 120000,
    });
    expect(
      BrowserCommandSchema.parse({
        action: "wait_for_human",
        reason: "Log in to your account",
        mode: "notify",
      }),
    ).toEqual({
      action: "wait_for_human",
      reason: "Log in to your account",
      mode: "notify",
    });
    expect(
      BrowserCommandSchema.parse({
        action: "wait_for_human",
        tabId: 42,
        reason: "Complete 2FA challenge",
        mode: "block",
        timeoutMs: 60000,
      }),
    ).toEqual({
      action: "wait_for_human",
      tabId: 42,
      reason: "Complete 2FA challenge",
      mode: "block",
      timeoutMs: 60000,
    });
  });

  it("rejects invalid bounds, empty actions, unsafe URLs, and extra keys", () => {
    expect(BrowserCommandSchema.safeParse({ action: "open", url: "file:///etc/passwd" }).success).toBe(false);
    expect(BrowserCommandSchema.safeParse({ action: "tabs", extra: 1 }).success).toBe(false);
    expect(BrowserCommandSchema.safeParse({ action: "close", tabId: 0 }).success).toBe(false);
    expect(BrowserCommandSchema.safeParse({ action: "close", tabId: -1 }).success).toBe(false);
    expect(BrowserCommandSchema.safeParse({ action: "close", tabId: 1.5 }).success).toBe(false);
    expect(BrowserCommandSchema.safeParse({ action: "close", tabId: 42, force: "yes" }).success).toBe(false);
    expect(BrowserCommandSchema.safeParse({ action: "close", tabId: 42, extra: true }).success).toBe(false);
    expect(BrowserCommandSchema.safeParse({ action: "snapshot", maxElements: 0 }).success).toBe(false);
    expect(BrowserCommandSchema.safeParse({ action: "snapshot", maxElements: 301 }).success).toBe(false);
    expect(BrowserCommandSchema.safeParse({ action: "act", actions: [] }).success).toBe(false);
    expect(
      BrowserCommandSchema.safeParse({
        action: "act",
        actions: Array.from({ length: 21 }, () => ({ op: "click", ref: "e1" })),
      }).success,
    ).toBe(false);
    expect(BrowserCommandSchema.safeParse({ action: "screenshot", quality: 19 }).success).toBe(false);
    expect(BrowserCommandSchema.safeParse({ action: "screenshot", quality: 96 }).success).toBe(false);
    expect(BrowserCommandSchema.safeParse({ action: "wait_for_human", reason: "" }).success).toBe(false);
    expect(BrowserCommandSchema.safeParse({ action: "wait_for_human", reason: "x".repeat(301) }).success).toBe(false);
    expect(
      BrowserCommandSchema.safeParse({ action: "wait_for_human", reason: "2FA", timeoutMs: 300001 }).success,
    ).toBe(false);
    expect(
      BrowserCommandSchema.safeParse({ action: "wait_for_human", reason: "2FA", mode: "async" }).success,
    ).toBe(false);
    expect(BrowserCommandSchema.safeParse({ action: "get_trace", tabId: 0 }).success).toBe(false);
    expect(BrowserCommandSchema.safeParse({ action: "get_trace", tabId: -5 }).success).toBe(false);
    expect(BrowserCommandSchema.safeParse({ action: "get_trace", tabId: 1.5 }).success).toBe(false);
    expect(BrowserCommandSchema.safeParse({ action: "get_trace", extra: true }).success).toBe(false);
  });

  it("exports LIVE_TOOL_NAMES with all 12 built-in tools", () => {
    expect(LIVE_TOOL_NAMES).toEqual([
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
    ]);
  });
});

describe("LocaleSchema and UserConfigSchema", () => {
  it("accepts en and es locales and rejects others", () => {
    expect(LocaleSchema.parse("en")).toBe("en");
    expect(LocaleSchema.parse("es")).toBe("es");
    expect(LocaleSchema.safeParse("fr").success).toBe(false);
    expect(LocaleSchema.safeParse("").success).toBe(false);
    expect(LocaleSchema.safeParse("EN").success).toBe(false);
  });

  it("defaults all UserConfigSchema fields, supports legacy partial input, and enforces strict keys", () => {
    const defaults: UserConfig = {
      locale: "en",
      keepTabsOpen: false,
      pauseOnBrowserPrompts: true,
      showVisualOverlay: true,
      autoLearnRecipes: true,
    };
    expect(UserConfigSchema.parse({})).toEqual(defaults);

    const legacyInput: UserConfigInput = { locale: "es" };
    expect(UserConfigSchema.parse(legacyInput)).toEqual({
      ...defaults,
      locale: "es",
    });

    const partialInput: UserConfigInput = { keepTabsOpen: true };
    expect(UserConfigSchema.parse(partialInput)).toEqual({
      ...defaults,
      keepTabsOpen: true,
    });

    const fullConfig: UserConfig = {
      locale: "es",
      keepTabsOpen: true,
      pauseOnBrowserPrompts: false,
      showVisualOverlay: false,
      autoLearnRecipes: false,
    };
    expect(UserConfigSchema.parse(fullConfig)).toEqual(fullConfig);

    expect(UserConfigSchema.safeParse({ locale: "pt" }).success).toBe(false);
    expect(UserConfigSchema.safeParse({ keepTabsOpen: "true" }).success).toBe(false);
    expect(UserConfigSchema.safeParse({ pauseOnBrowserPrompts: 1 }).success).toBe(false);
    expect(UserConfigSchema.safeParse({ showVisualOverlay: null }).success).toBe(false);
    expect(UserConfigSchema.safeParse({ autoLearnRecipes: "yes" }).success).toBe(false);
    expect(UserConfigSchema.safeParse({ locale: "en", extra: true }).success).toBe(false);
  });

  it("validates BrowserPromptTypeSchema for geolocation and notifications only", () => {
    const geo: BrowserPromptType = BrowserPromptTypeSchema.parse("geolocation");
    const notif: BrowserPromptType = BrowserPromptTypeSchema.parse("notifications");
    expect(geo).toBe("geolocation");
    expect(notif).toBe("notifications");
    expect(BrowserPromptTypeSchema.safeParse("camera").success).toBe(false);
    expect(BrowserPromptTypeSchema.safeParse("").success).toBe(false);
  });

  it("validates live progress messages reported before a navigation unloads the page (S4)", () => {
    const ok = { type: LIVE_PROGRESS_MESSAGE_TYPE, progressId: "abc", completedSteps: 1 };
    expect(LiveProgressMessageSchema.parse(ok)).toEqual(ok);
    expect(
      LiveProgressMessageSchema.safeParse({ ...ok, recordedSteps: [{ op: "goto", url: "https://example.com/" }] }).success,
    ).toBe(true);
    expect(LiveProgressMessageSchema.safeParse({ ...ok, completedSteps: -1 }).success).toBe(false);
    expect(LiveProgressMessageSchema.safeParse({ ...ok, completedSteps: 1.5 }).success).toBe(false);
    expect(LiveProgressMessageSchema.safeParse({ ...ok, progressId: "" }).success).toBe(false);
    expect(LiveProgressMessageSchema.safeParse({ ...ok, extra: true }).success).toBe(false);
    expect(LiveProgressMessageSchema.safeParse({ ...ok, type: "tabpilot:live-event" }).success).toBe(false);
  });
});

describe("snapshot options and snapshotAfter (S6, S7)", () => {
  const actions = [{ op: "click", ref: "e1" }];

  it("accepts true, false, 'diff' and 'full' for snapshotAfter and rejects anything else", () => {
    for (const snapshotAfter of [true, false, "diff", "full"]) {
      expect(BrowserCommandSchema.safeParse({ action: "act", actions, snapshotAfter }).success).toBe(true);
    }
    for (const snapshotAfter of ["none", "FULL", 1, null]) {
      expect(BrowserCommandSchema.safeParse({ action: "act", actions, snapshotAfter }).success).toBe(false);
    }
  });

  it("accepts the snapshot shaping options on snapshot and act", () => {
    const shape = { maxElements: 300, includeText: true, includeBbox: true, interactiveOnly: false, mode: "full" };
    expect(BrowserCommandSchema.parse({ action: "snapshot", ...shape })).toEqual({ action: "snapshot", ...shape });
    expect(BrowserCommandSchema.parse({ action: "act", actions, ...shape })).toEqual({ action: "act", actions, ...shape });
  });

  it("rejects an unknown mode, out-of-range maxElements on act and non-boolean flags", () => {
    expect(BrowserCommandSchema.safeParse({ action: "snapshot", mode: "verbose" }).success).toBe(false);
    expect(BrowserCommandSchema.safeParse({ action: "act", actions, maxElements: 301 }).success).toBe(false);
    expect(BrowserCommandSchema.safeParse({ action: "snapshot", includeBbox: "yes" }).success).toBe(false);
    expect(BrowserCommandSchema.safeParse({ action: "snapshot", interactiveOnly: 0 }).success).toBe(false);
  });
});

describe("waitFor forms (S2)", () => {
  const target = { locators: [{ role: "button", name: "Pagar" }] };

  it("accepts gone with ref, target or text, and settled alone", () => {
    expect(LiveActionSchema.safeParse({ op: "waitFor", ref: "e3", gone: true }).success).toBe(true);
    expect(LiveActionSchema.safeParse({ op: "waitFor", target, gone: true, timeoutMs: 2000 }).success).toBe(true);
    expect(LiveActionSchema.safeParse({ op: "waitFor", text: "Cargando", gone: true }).success).toBe(true);
    expect(LiveActionSchema.safeParse({ op: "waitFor", settled: true }).success).toBe(true);
    expect(LiveActionSchema.safeParse({ op: "waitFor", settled: true, timeoutMs: 30_000 }).success).toBe(true);
  });

  it("rejects gone without something to wait for, and settled mixed with other conditions", () => {
    expect(LiveActionSchema.safeParse({ op: "waitFor", gone: true }).success).toBe(false);
    expect(LiveActionSchema.safeParse({ op: "waitFor", settled: true, ref: "e1" }).success).toBe(false);
    expect(LiveActionSchema.safeParse({ op: "waitFor", settled: true, text: "x" }).success).toBe(false);
    expect(LiveActionSchema.safeParse({ op: "waitFor", settled: true, gone: true }).success).toBe(false);
    expect(LiveActionSchema.safeParse({ op: "waitFor", settled: false }).success).toBe(false);
  });
});
