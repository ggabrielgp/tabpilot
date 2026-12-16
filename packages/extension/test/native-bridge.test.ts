import { describe, expect, it } from "vitest";
import { BrowserInfoSchema, type Recipe } from "@tabpilot/shared";
import {
  NATIVE_HOST,
  createConnectionManager,
  createHostClient,
  detectBrowserIdentity,
  handleNativeMessage,
  nextReconnectDelay,
  pushPageClosed,
  pushPageState,
  type ConnectionState,
} from "../lib/native-bridge.js";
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

  it("identify() tells the host which browser this is and resolves with the host's answer", async () => {
    const posted: Array<Record<string, unknown>> = [];
    const client = createHostClient(() => ({ postMessage: (m) => posted.push(m as Record<string, unknown>) }));
    const pending = client.identify({ name: "edge", version: "125.0" });
    expect(posted[0]).toMatchObject({ type: "identify", browser: { name: "edge", version: "125.0" } });
    client.handleIncoming({ id: posted[0]!.id, type: "host_response", ok: true, data: { hostId: "0123456789abcdef" } });
    expect(await pending).toEqual({ hostId: "0123456789abcdef" });
  });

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

// ---------------------------------------------------------------------------------------------
// Browser identity (reported to the native host so the agent can tell the browsers apart)
// ---------------------------------------------------------------------------------------------
describe("detectBrowserIdentity", () => {
  const brands = (...list: Array<[string, string]>) => list.map(([brand, version]) => ({ brand, version }));
  const GREASE: [string, string] = ["Not.A/Brand", "99"];

  it("reads Firefox from runtime.getBrowserInfo, lowercasing the name", async () => {
    expect(await detectBrowserIdentity({ getBrowserInfo: async () => ({ name: "Firefox", version: "140.0.1" }) })).toEqual({
      name: "firefox",
      version: "140.0.1",
    });
  });

  it("falls back to the user agent when getBrowserInfo is unavailable or fails", async () => {
    const failing = async () => {
      throw new Error("nope");
    };
    expect(await detectBrowserIdentity({ getBrowserInfo: failing, userAgent: "Mozilla/5.0 (X11; Linux) Gecko/20100101 Firefox/141.0" })).toEqual({
      name: "firefox",
      version: "141.0",
    });
  });

  it.each([
    ["Microsoft Edge", brands(GREASE, ["Chromium", "125"], ["Microsoft Edge", "125"]), "edge", "125"],
    ["Google Chrome", brands(GREASE, ["Chromium", "126"], ["Google Chrome", "126"]), "chrome", "126"],
    ["Opera", brands(GREASE, ["Chromium", "124"], ["Opera", "110"]), "opera", "110"],
    ["Vivaldi", brands(GREASE, ["Chromium", "124"], ["Vivaldi", "6.7"]), "vivaldi", "6.7"],
    ["plain Chromium", brands(GREASE, ["Chromium", "127"]), "chromium", "127"],
  ])("tells %s apart from the other Chromium browsers by its brand", async (_label, list, name, version) => {
    expect(await detectBrowserIdentity({ userAgentData: { brands: list }, userAgent: "Mozilla/5.0 Chrome/127.0.0.0 Safari/537.36" })).toEqual({
      name,
      version,
    });
  });

  it("recognises Brave through navigator.brave, which reports itself as Chrome/Chromium", async () => {
    expect(
      await detectBrowserIdentity({
        userAgentData: { brands: brands(GREASE, ["Chromium", "125"], ["Google Chrome", "125"]) },
        isBrave: async () => true,
      }),
    ).toEqual({ name: "brave", version: "125" });
  });

  it.each([
    ["Mozilla/5.0 AppleWebKit/537.36 Chrome/125.0.0.0 Safari/537.36 Edg/125.0.2535.51", "edge", "125.0.2535.51"],
    ["Mozilla/5.0 AppleWebKit/537.36 Chrome/125.0.0.0 Safari/537.36 OPR/110.0.0.0", "opera", "110.0.0.0"],
    ["Mozilla/5.0 AppleWebKit/537.36 Chrome/124.0.0.0 Safari/537.36 Vivaldi/6.7.3329.31", "vivaldi", "6.7.3329.31"],
    ["Mozilla/5.0 AppleWebKit/537.36 Chrome/125.0.6422.60 Safari/537.36", "chrome", "125.0.6422.60"],
  ])("falls back to the user agent: %s", async (userAgent, name, version) => {
    expect(await detectBrowserIdentity({ userAgent })).toEqual({ name, version });
  });

  it("reports unknown rather than guessing", async () => {
    expect(await detectBrowserIdentity({})).toEqual({ name: "unknown", version: "" });
    expect(await detectBrowserIdentity({ userAgent: "curl/8.0" })).toEqual({ name: "unknown", version: "" });
  });

  it("always yields a name the host accepts", async () => {
    const identity = await detectBrowserIdentity({ getBrowserInfo: async () => ({ name: "Some Fork!/x", version: "1" }) });
    expect(BrowserInfoSchema.safeParse(identity).success).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------
// Connection manager: real state, Connect / Disconnect, causes
// ---------------------------------------------------------------------------------------------
class FakePort {
  messages: unknown[] = [];
  disconnected = false;
  error?: { message?: string };
  private messageListeners: Array<(message: unknown) => void> = [];
  private disconnectListeners: Array<(port: FakePort) => void> = [];
  onMessage = { addListener: (fn: (message: unknown) => void) => void this.messageListeners.push(fn) };
  onDisconnect = { addListener: (fn: (port: FakePort) => void) => void this.disconnectListeners.push(fn) };
  postMessage(message: unknown) {
    this.messages.push(message);
  }
  /** What the extension calls: the browser does NOT fire onDisconnect for this side's own disconnect(). */
  disconnect() {
    this.disconnected = true;
  }
  /** The host went away (or the browser refused to start it). */
  hostGone(message?: string) {
    if (message) this.error = { message };
    for (const fn of this.disconnectListeners) fn(this);
  }
  receive(message: unknown) {
    for (const fn of this.messageListeners) fn(message);
  }
}

function setupManager(options: { disconnectedByUser?: boolean } = {}) {
  const ports: FakePort[] = [];
  const timers: Array<{ fn: () => void; ms: number; cancelled: boolean }> = [];
  const store = { disconnectedByUser: options.disconnectedByUser ?? false, saves: [] as boolean[] };
  const incoming: Array<{ port: FakePort; message: unknown }> = [];
  const connected: FakePort[] = [];
  const states: ConnectionState[] = [];
  let clock = 1_000_000;
  const manager = createConnectionManager({
    connectNative: () => {
      const port = new FakePort();
      ports.push(port);
      return port;
    },
    loadDisconnectedByUser: async () => store.disconnectedByUser,
    saveDisconnectedByUser: async (value) => {
      store.disconnectedByUser = value;
      store.saves.push(value);
    },
    setTimer: (fn, ms) => {
      const timer = { fn, ms, cancelled: false };
      timers.push(timer);
      return timer;
    },
    clearTimer: (handle) => {
      (handle as { cancelled: boolean }).cancelled = true;
    },
    now: () => clock,
    onMessage: (port, message) => incoming.push({ port, message }),
    onConnected: (port) => connected.push(port),
  });
  manager.subscribe((state) => states.push(state));
  const pendingTimers = () => timers.filter((t) => !t.cancelled);
  const fireTimers = () => {
    for (const timer of pendingTimers()) {
      timer.cancelled = true;
      timer.fn();
    }
  };
  return { manager, ports, timers, store, incoming, connected, states, pendingTimers, fireTimers, advance: (ms: number) => (clock += ms) };
}

describe("createConnectionManager", () => {
  it("starts connected: opens the native port, reports it, and lets the owner introduce the browser", async () => {
    const t = setupManager();
    await t.manager.start();
    expect(t.ports).toHaveLength(1);
    expect(t.manager.getState()).toEqual({ status: "connected" });
    expect(t.manager.getPort()).toBe(t.ports[0]);
    expect(t.connected).toEqual([t.ports[0]]);
  });

  it("forwards native messages with the port they came on", async () => {
    const t = setupManager();
    await t.manager.start();
    t.ports[0]!.receive({ id: "1" });
    expect(t.incoming).toEqual([{ port: t.ports[0], message: { id: "1" } }]);
  });

  it("shows the real cause when the host goes away, then retries with backoff", async () => {
    const t = setupManager();
    await t.manager.start();
    t.advance(500);
    t.ports[0]!.hostGone("Specified native messaging host not found.");
    expect(t.manager.getState()).toEqual({ status: "unavailable", cause: "Specified native messaging host not found.", retryInMs: 1000 });
    expect(t.manager.getPort()).toBeUndefined();
    expect(t.pendingTimers().map((x) => x.ms)).toEqual([1000]);

    t.fireTimers();
    expect(t.ports).toHaveLength(2);
    expect(t.manager.getState()).toEqual({ status: "connected" });
    t.advance(500);
    t.ports[1]!.hostGone("Native host has exited.");
    expect(t.manager.getState()).toMatchObject({ status: "unavailable", cause: "Native host has exited.", retryInMs: 2000 });
  });

  it("explains a host that exits without saying why, instead of a bare disconnect", async () => {
    const t = setupManager();
    await t.manager.start();
    t.ports[0]!.hostGone();
    const state = t.manager.getState();
    expect(state.status).toBe("unavailable");
    expect((state as { cause: string }).cause).toMatch(/exited|closed/i);
  });

  it("notifies subscribers of every change, and stops after unsubscribe", async () => {
    const t = setupManager();
    const extra: ConnectionState[] = [];
    const off = t.manager.subscribe((state) => extra.push(state));
    await t.manager.start();
    t.ports[0]!.hostGone("boom");
    off();
    await t.manager.disconnect();
    expect(extra.map((s) => s.status)).toEqual(["connected", "unavailable"]);
    expect(t.states.map((s) => s.status)).toEqual(["connected", "unavailable", "disconnected"]);
  });

  it("disconnect() closes the native port, persists the choice and stops the automatic reconnection", async () => {
    const t = setupManager();
    await t.manager.start();
    await t.manager.disconnect();
    expect(t.ports[0]!.disconnected).toBe(true);
    expect(t.manager.getState()).toEqual({ status: "disconnected" });
    expect(t.manager.getPort()).toBeUndefined();
    expect(t.store.disconnectedByUser).toBe(true);
    // Neither a pending backoff timer nor the periodic alarm brings it back.
    t.fireTimers();
    await t.manager.ensure();
    await t.manager.ensure();
    expect(t.ports).toHaveLength(1);
    expect(t.manager.getState()).toEqual({ status: "disconnected" });
  });

  it("disconnect() cancels a reconnection that was already scheduled", async () => {
    const t = setupManager();
    await t.manager.start();
    t.ports[0]!.hostGone("boom");
    expect(t.pendingTimers()).toHaveLength(1);
    await t.manager.disconnect();
    expect(t.pendingTimers()).toHaveLength(0);
    t.fireTimers();
    expect(t.ports).toHaveLength(1);
  });

  it("does not let the closing port's own events overwrite the disconnected state", async () => {
    const t = setupManager();
    await t.manager.start();
    const closing = t.ports[0]!;
    await t.manager.disconnect();
    closing.hostGone("late event");
    expect(t.manager.getState()).toEqual({ status: "disconnected" });
    expect(t.pendingTimers()).toHaveLength(0);
  });

  it("stays disconnected after a restart because the choice is persisted", async () => {
    const t = setupManager({ disconnectedByUser: true });
    await t.manager.start();
    expect(t.ports).toHaveLength(0);
    expect(t.manager.getState()).toEqual({ status: "disconnected" });
    await t.manager.ensure();
    expect(t.ports).toHaveLength(0);
  });

  it("connect() resumes: clears the persisted choice and opens the port at once", async () => {
    const t = setupManager({ disconnectedByUser: true });
    await t.manager.start();
    await t.manager.connect();
    expect(t.store.disconnectedByUser).toBe(false);
    expect(t.ports).toHaveLength(1);
    expect(t.manager.getState()).toEqual({ status: "connected" });
    expect(t.connected).toEqual([t.ports[0]]);
    // ... and reconnection works again afterwards.
    t.ports[0]!.hostGone("boom");
    t.fireTimers();
    expect(t.ports).toHaveLength(2);
  });

  it("connect() while unavailable retries immediately with a fresh backoff", async () => {
    const t = setupManager();
    await t.manager.start();
    t.ports[0]!.hostGone("boom");
    expect(t.pendingTimers()).toHaveLength(1);
    await t.manager.connect();
    expect(t.pendingTimers()).toHaveLength(0);
    expect(t.ports).toHaveLength(2);
    expect(t.manager.getState()).toEqual({ status: "connected" });
  });

  it("connect() while already connected keeps the same port", async () => {
    const t = setupManager();
    await t.manager.start();
    await t.manager.connect();
    expect(t.ports).toHaveLength(1);
  });

  it("ensure() (the periodic alarm) reconnects an unavailable host, and does nothing when connected", async () => {
    const t = setupManager();
    await t.manager.start();
    await t.manager.ensure();
    expect(t.ports).toHaveLength(1);
    t.ports[0]!.hostGone("boom");
    await t.manager.ensure();
    expect(t.ports).toHaveLength(2);
  });

  it("is not connected before start() has read the persisted choice", () => {
    const t = setupManager();
    expect(t.manager.getState().status).toBe("unavailable");
    expect(t.ports).toHaveLength(0);
  });
});

describe("pushPageState and pushPageClosed", () => {
  it("posts a validated PageStatePushEvent when a port is connected", () => {
    const posted: unknown[] = [];
    const port = { postMessage: (msg: unknown) => posted.push(msg) };
    const snapshot = { url: "https://example.com/", title: "Example", elements: [] };

    const ok = pushPageState(port, 7, 3, snapshot, 1_700_000_000_000);
    expect(ok).toBe(true);
    expect(posted).toEqual([
      {
        type: "page_state",
        tabId: 7,
        seq: 3,
        timestamp: 1_700_000_000_000,
        snapshot,
      },
    ]);
  });

  it("posts a validated PageClosedPushEvent when a port is connected", () => {
    const posted: unknown[] = [];
    const port = { postMessage: (msg: unknown) => posted.push(msg) };

    const ok = pushPageClosed(port, 7, 1_700_000_000_500);
    expect(ok).toBe(true);
    expect(posted).toEqual([
      {
        type: "page_closed",
        tabId: 7,
        timestamp: 1_700_000_000_500,
      },
    ]);
  });

  it("returns false and does not throw when port is undefined, throws, or payload fails schema validation", () => {
    const posted: unknown[] = [];
    const port = { postMessage: (msg: unknown) => posted.push(msg) };
    const throwingPort = {
      postMessage() {
        throw new Error("port disconnected");
      },
    };

    expect(pushPageState(undefined, 1, 1, { url: "https://example.com/" })).toBe(false);
    expect(pushPageClosed(undefined, 1)).toBe(false);
    expect(pushPageState(port, -1, 1, { url: "https://example.com/" })).toBe(false);
    expect(pushPageState(port, 1, -2, { url: "https://example.com/" })).toBe(false);
    expect(pushPageClosed(port, -1)).toBe(false);
    expect(posted).toEqual([]);

    expect(pushPageState(throwingPort, 1, 1, { url: "https://example.com/" })).toBe(false);
    expect(pushPageClosed(throwingPort, 1)).toBe(false);
  });
});
