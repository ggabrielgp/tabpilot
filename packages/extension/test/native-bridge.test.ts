import { describe, expect, it } from "vitest";
import type { Recipe } from "@tabpilot/shared";
import { NATIVE_HOST, createHostClient, handleNativeMessage, nextReconnectDelay } from "../lib/native-bridge.js";
import { fakeDriver } from "./fake-driver.js";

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
const site = () => fakeDriver({ site: (url) => `<h1>Results for ${url.searchParams.get("q")}</h1>` });

describe("handleNativeMessage", () => {
  it("uses tabpilot as the native messaging host name", () => {
    expect(NATIVE_HOST).toBe("tabpilot");
  });

  it("runs a valid recipe and answers with the extracted value", async () => {
    expect(await handleNativeMessage({ id: "h1", type: "run", recipe, args: { q: "hola" } }, site().driver)).toEqual({
      id: "h1",
      ok: true,
      result: "Results for hola",
    });
  });

  it("re-validates the recipe and refuses an off-domain goto", async () => {
    const { driver, log } = site();
    const bad = { ...recipe, steps: [{ op: "goto", url: "https://evil.com" }] };
    expect(await handleNativeMessage({ id: "h2", type: "run", recipe: bad, args: {} }, driver)).toMatchObject({
      id: "h2",
      ok: false,
      error: { code: "invalid_request" },
    });
    expect(log).toEqual([]);
  });

  it("refuses side-effects recipes even if the host lets one through", async () => {
    const res = await handleNativeMessage({ id: "h3", type: "run", recipe: { ...recipe, effects: "side-effects" }, args: { q: "x" } }, site().driver);
    expect(res).toMatchObject({ id: "h3", ok: false, error: { code: "side_effects_refused" } });
  });

  it("ignores a message without an id", async () => {
    expect(await handleNativeMessage({ type: "run" }, site().driver)).toBeUndefined();
  });

  it("routes valid type: 'browser' messages to agentSpace.execute (S1)", async () => {
    const executed: unknown[] = [];
    const agentSpace = {
      async execute(command: unknown) {
        executed.push(command);
        return { ok: true as const, result: { tabId: 42, url: "https://example.com/", title: "Example" } };
      },
    };
    const res = await handleNativeMessage(
      { id: "b1", type: "browser", command: { action: "open", url: "https://example.com/" } },
      site().driver,
      agentSpace,
    );
    expect(executed).toEqual([{ action: "open", url: "https://example.com/" }]);
    expect(res).toEqual({
      id: "b1",
      ok: true,
      result: { tabId: 42, url: "https://example.com/", title: "Example" },
    });
  });

  it("rejects invalid type: 'browser' messages without calling agentSpace (S4)", async () => {
    let called = false;
    const agentSpace = {
      async execute() {
        called = true;
        return { ok: true as const, result: null };
      },
    };
    const res = await handleNativeMessage(
      { id: "b2", type: "browser", command: { action: "open", url: "file:///etc/passwd" } },
      site().driver,
      agentSpace,
    );
    expect(called).toBe(false);
    expect(res).toMatchObject({ id: "b2", ok: false, error: { code: "invalid_request" } });
  });

  it("returns an internal error for type: 'browser' when no agentSpace is wired", async () => {
    const res = await handleNativeMessage(
      { id: "b3", type: "browser", command: { action: "tabs" } },
      site().driver,
    );
    expect(res).toMatchObject({ id: "b3", ok: false, error: { code: "internal" } });
  });
});

describe("nextReconnectDelay", () => {
  it("doubles from 1 s up to 60 s while the port keeps failing quickly", () => {
    expect([0, 1000, 2000, 32000, 60000].map((d) => nextReconnectDelay(d, 500))).toEqual([1000, 2000, 4000, 60000, 60000]);
  });

  it("starts again at 1 s after a port that stayed up for 10 s or more", () => {
    expect(nextReconnectDelay(32000, 10_000)).toBe(1000);
    expect(nextReconnectDelay(32000, 9_999)).toBe(60000);
  });
});

describe("createHostClient", () => {
  const validRecipe: Recipe = {
    version: 0,
    name: "spike_echo",
    description: "Echo",
    domain: "example.com",
    effects: "read-only",
    params: { q: { type: "string" } },
    steps: [{ op: "goto", url: "https://example.com/?q={q}" }],
    extract: { target: { locators: [{ css: "h1" }] }, many: false },
  };

  it("sends save_recipe, list_recipes and delete_recipe and resolves matching host_response messages", async () => {
    const posted: Array<Record<string, unknown>> = [];
    let connected = true;
    const client = createHostClient(() => (connected ? { postMessage: (m) => posted.push(m as Record<string, unknown>) } : undefined));

    const savePromise = client.saveRecipe(validRecipe);
    expect(posted).toHaveLength(1);
    expect(posted[0]).toMatchObject({ type: "save_recipe", recipe: validRecipe });
    const saveId = posted[0]!.id as string;

    // Non-host_response messages are not consumed by the client.
    expect(client.handleIncoming({ id: saveId, type: "run", recipe: validRecipe, args: {} })).toBe(false);
    expect(client.handleIncoming({ id: saveId, type: "host_response", ok: true, data: validRecipe })).toBe(true);
    expect(await savePromise).toEqual(validRecipe);

    const listPromise = client.listRecipes();
    const listId = posted[1]!.id as string;
    expect(posted[1]).toMatchObject({ type: "list_recipes" });
    expect(client.handleIncoming({ id: listId, type: "host_response", ok: true, data: [validRecipe] })).toBe(true);
    expect(await listPromise).toEqual([validRecipe]);

    const delPromise = client.deleteRecipe("spike_echo");
    const delId = posted[2]!.id as string;
    expect(posted[2]).toMatchObject({ type: "delete_recipe", name: "spike_echo" });
    expect(client.handleIncoming({ id: delId, type: "host_response", ok: true, data: { deleted: true } })).toBe(true);
    expect(await delPromise).toBe(true);

    connected = false;
    await expect(client.listRecipes()).rejects.toThrow(/native host/i);
  });

  it("rejects pending requests on host error response or port disconnect", async () => {
    const posted: Array<Record<string, unknown>> = [];
    const client = createHostClient(() => ({ postMessage: (m) => posted.push(m as Record<string, unknown>) }));

    const p1 = client.deleteRecipe("bad");
    const id1 = posted[0]!.id as string;
    client.handleIncoming({
      id: id1,
      type: "host_response",
      ok: false,
      error: { code: "invalid_request", message: "invalid name" },
    });
    await expect(p1).rejects.toThrow(/invalid name/);

    const p2 = client.listRecipes();
    client.onDisconnect("host exited");
    await expect(p2).rejects.toThrow(/host exited/);
  });

  it("sends get_config and set_config and validates replies against UserConfigSchema (S4)", async () => {
    const posted: Array<Record<string, unknown>> = [];
    const client = createHostClient(() => ({ postMessage: (m) => posted.push(m as Record<string, unknown>) }));

    const getPromise = client.getConfig();
    expect(posted).toHaveLength(1);
    expect(posted[0]).toMatchObject({ type: "get_config" });
    client.handleIncoming({
      id: posted[0]!.id,
      type: "host_response",
      ok: true,
      data: { locale: "es" },
    });
    expect(await getPromise).toEqual({
      locale: "es",
      keepTabsOpen: false,
      pauseOnBrowserPrompts: true,
      showVisualOverlay: true,
      autoLearnRecipes: true,
    });

    const setPromise = client.setConfig({
      locale: "en",
      keepTabsOpen: true,
      showVisualOverlay: false,
      autoLearnRecipes: false,
    });
    expect(posted).toHaveLength(2);
    expect(posted[1]).toMatchObject({
      type: "set_config",
      config: {
        locale: "en",
        keepTabsOpen: true,
        pauseOnBrowserPrompts: true,
        showVisualOverlay: false,
        autoLearnRecipes: false,
      },
    });
    client.handleIncoming({
      id: posted[1]!.id,
      type: "host_response",
      ok: true,
      data: {
        locale: "en",
        keepTabsOpen: true,
        pauseOnBrowserPrompts: true,
        showVisualOverlay: false,
        autoLearnRecipes: false,
      },
    });
    expect(await setPromise).toEqual({
      locale: "en",
      keepTabsOpen: true,
      pauseOnBrowserPrompts: true,
      showVisualOverlay: false,
      autoLearnRecipes: false,
    });

    // Invalid config reply is rejected by UserConfigSchema
    const badPromise = client.getConfig();
    client.handleIncoming({
      id: posted[2]!.id,
      type: "host_response",
      ok: true,
      data: { locale: "fr" },
    });
    await expect(badPromise).rejects.toThrow();
  });
});
