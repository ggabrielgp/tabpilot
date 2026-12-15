import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAgentSpace, type AgentBrowserAdapter, type AgentTabInfo } from "../lib/agent-space.js";
import { createFirefoxAgentAdapter } from "../lib/firefox-agent-adapter.js";

type Listener = (...args: any[]) => unknown;

interface FakeTab {
  id: number;
  windowId: number;
  active: boolean;
  url: string;
  title: string;
  status: string;
}

const flush = () => vi.advanceTimersByTimeAsync(0);

/**
 * Minimal `browser` for screenshots: `captureVisibleTab` returns an "image" that names the tab that was
 * active in the window at that moment, so a capture of the wrong tab is visible in the data.
 */
function installBrowser(
  options: {
    /** Answer to a `wait_for_paint` message (default: the page paints at once). */
    paint?: (tabId: number) => Promise<unknown>;
    /** Runs between the capture and the second look at the tab. */
    afterCapture?: (tabs: Map<number, FakeTab>) => void;
    failCapture?: () => Error | undefined;
  } = {},
) {
  const tabs = new Map<number, FakeTab>();
  const log: string[] = [];
  const replaced = new Set<Listener>();
  const add = (tab: Partial<FakeTab> & { id: number }) => {
    const full: FakeTab = { windowId: 7, active: false, url: `https://site.example/${tab.id}`, title: `Tab ${tab.id}`, status: "complete", ...tab };
    tabs.set(full.id, full);
    return full;
  };
  const noopEvent = { addListener: () => {}, removeListener: () => {} };
  const fake = {
    permissions: { contains: async () => true },
    windows: { get: async () => ({ id: 7 }) },
    runtime: { onMessage: noopEvent },
    tabs: {
      get: async (id: number) => {
        const tab = tabs.get(id);
        if (!tab) throw new Error(`No tab with id: ${id}.`);
        return { ...tab };
      },
      update: async (id: number, props: { active?: boolean }) => {
        const tab = tabs.get(id);
        if (!tab) throw new Error(`No tab with id: ${id}.`);
        if (props.active) {
          log.push(`activate ${id}`);
          for (const other of tabs.values()) if (other.windowId === tab.windowId) other.active = false;
          tab.active = true;
        }
        return { ...tab };
      },
      captureVisibleTab: async (windowId: number) => {
        const failure = options.failCapture?.();
        if (failure) throw failure;
        const active = [...tabs.values()].find((t) => t.windowId === windowId && t.active);
        log.push(`capture window ${windowId} -> tab ${active?.id}`);
        options.afterCapture?.(tabs);
        return `data:image/jpeg;base64,${btoa(`tab${active?.id}`)}`;
      },
      sendMessage: async (id: number, msg: { action: string }) => {
        log.push(`${msg.action} ${id}`);
        if (msg.action === "wait_for_paint") return options.paint ? options.paint(id) : { ok: true, painted: true };
        return { ok: true };
      },
      onUpdated: noopEvent,
      onRemoved: noopEvent,
      onReplaced: { addListener: (l: Listener) => replaced.add(l), removeListener: (l: Listener) => replaced.delete(l) },
    },
    scripting: { executeScript: async () => [] },
  };
  vi.stubGlobal("browser", fake);
  return {
    tabs,
    log,
    add,
    /** Chrome swaps tab `from` for tab `to`. */
    replace: (from: number, to: number) => {
      const tab = tabs.get(from)!;
      tabs.delete(from);
      tabs.set(to, { ...tab, id: to });
      for (const l of [...replaced]) l(to, from);
    },
  };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("firefox adapter captureTab (S6)", () => {
  it("activates the owned tab, waits for the page to paint, and only then captures that tab", async () => {
    const env = installBrowser();
    env.add({ id: 101, active: false });
    env.add({ id: 102, active: true }); // another tab of the same window is showing
    const adapter = createFirefoxAgentAdapter();

    const shot = adapter.captureTab(101, 70);
    await vi.advanceTimersByTimeAsync(1_000);
    const result = await shot;

    expect(atob(result.data)).toBe("tab101");
    expect(result.mimeType).toBe("image/jpeg");
    expect(env.log).toEqual(["activate 101", "wait_for_paint 101", "capture window 7 -> tab 101"]);
  });

  it("does not capture before the page answers that it has painted", async () => {
    let answer!: (value: unknown) => void;
    const env = installBrowser({ paint: () => new Promise((resolve) => (answer = resolve)) });
    env.add({ id: 111, active: true });
    const adapter = createFirefoxAgentAdapter();

    const shot = adapter.captureTab(111);
    await vi.advanceTimersByTimeAsync(800);
    expect(env.log).toEqual(["wait_for_paint 111"]);

    answer({ ok: true, painted: true });
    await shot;
    expect(env.log).toEqual(["wait_for_paint 111", "capture window 7 -> tab 111"]);
  });

  it("falls back to a short settle delay when the page cannot answer the paint request", async () => {
    const env = installBrowser({ paint: async () => { throw new Error("Could not establish connection. Receiving end does not exist."); } });
    env.add({ id: 121, active: true });
    const adapter = createFirefoxAgentAdapter();

    const shot = adapter.captureTab(121);
    await vi.advanceTimersByTimeAsync(100);
    expect(env.log).not.toContain("capture window 7 -> tab 121");
    await vi.advanceTimersByTimeAsync(100);
    await shot;
    expect(env.log).toContain("capture window 7 -> tab 121");
  });

  it("never waits more than ~2 s for a page that does not answer", async () => {
    const env = installBrowser({ paint: () => new Promise(() => {}) });
    env.add({ id: 131, active: true });
    const adapter = createFirefoxAgentAdapter();

    const shot = adapter.captureTab(131);
    await vi.advanceTimersByTimeAsync(1_500 + 150 + 50);
    await shot;
    expect(env.log).toContain("capture window 7 -> tab 131");
  });

  it("rejects instead of returning an image when the tab stops being the active one during the capture", async () => {
    const env = installBrowser({
      afterCapture: (tabs) => {
        tabs.get(141)!.active = false;
        tabs.get(142)!.active = true;
      },
    });
    env.add({ id: 141, active: true });
    env.add({ id: 142, active: false });
    const adapter = createFirefoxAgentAdapter();

    const shot = adapter.captureTab(141).then(
      (value) => ({ value }),
      (error: Error) => ({ error }),
    );
    await vi.advanceTimersByTimeAsync(1_000);
    const outcome = await shot;
    expect(outcome).toHaveProperty("error");
    expect((outcome as { error: Error }).error.message).toMatch(/not the active tab/);
  });

  it("follows a Chrome tab swap: the old id reaches the new tab for getTab and captureTab", async () => {
    const env = installBrowser();
    env.add({ id: 151, active: true });
    const adapter = createFirefoxAgentAdapter();
    expect((await adapter.getTab(151))?.tabId).toBe(151); // starts tracking
    env.replace(151, 152);

    expect(await adapter.getTab(151)).toMatchObject({ tabId: 152 });
    const shot = adapter.captureTab(151);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(atob((await shot).data)).toBe("tab152");
  });

  it("reports a tab that is really gone as null after one second look", async () => {
    installBrowser();
    const adapter = createFirefoxAgentAdapter();
    const lookup = adapter.getTab(999);
    await vi.advanceTimersByTimeAsync(150);
    expect(await lookup).toBeNull();
  });
});

describe("agent space screenshot (S6)", () => {
  const tab = (id: number, url = "https://site.example/"): AgentTabInfo => ({ tabId: id, url, title: "T", windowId: 7 });

  function fakeAdapter(overrides: Partial<AgentBrowserAdapter> & { tabs?: Map<number, AgentTabInfo> } = {}) {
    const tabs = overrides.tabs ?? new Map<number, AgentTabInfo>([[10, tab(10)]]);
    const captures: number[] = [];
    const adapter: AgentBrowserAdapter = {
      hasHostAccess: async () => true,
      openTab: async (url) => ({ ...tab(10, url) }),
      navigate: async (id, url) => ({ ...tab(id, url) }),
      getTab: async (id) => (tabs.has(id) ? { ...tabs.get(id)! } : null),
      closeTab: async () => {},
      injectLiveScript: async () => {},
      sendLiveMessage: async () => ({ ok: true }),
      captureTab: async (id) => {
        captures.push(id);
        return { data: "data:image/jpeg;base64,SU1H", mimeType: "image/jpeg" };
      },
      focusTab: async () => {},
      ...overrides,
    };
    return { adapter, tabs, captures };
  }

  const opened = async (adapter: AgentBrowserAdapter) => {
    const space = createAgentSpace(adapter);
    const open = space.execute({ action: "open", url: "https://site.example/" });
    await flush();
    expect(await open).toMatchObject({ ok: true });
    return space;
  };

  it("returns the image of the owned tab only, with its current url", async () => {
    const env = fakeAdapter({ tabs: new Map([[10, tab(10)], [11, tab(11, "https://other.example/")]]) });
    const space = await opened(env.adapter);

    const outcome = await space.execute({ action: "screenshot" });
    expect(outcome).toMatchObject({ ok: true, result: { tabId: 10, url: "https://site.example/", data: "SU1H" } });
    expect(env.captures).toEqual([10]);

    // Tab 11 belongs to the user, not to the Agent Space: it is never captured.
    expect(await space.execute({ action: "screenshot", tabId: 11 })).toMatchObject({ ok: false, error: { code: "tab_not_owned" } });
    expect(env.captures).toEqual([10]);
  });

  it("retries a readback failure once and returns the second image", async () => {
    let calls = 0;
    const env = fakeAdapter({
      captureTab: async () => {
        if (++calls === 1) throw new Error("image readback failed");
        return { data: "SU1H2", mimeType: "image/jpeg" };
      },
    });
    const space = await opened(env.adapter);
    expect(await space.execute({ action: "screenshot" })).toMatchObject({ ok: true, result: { data: "SU1H2" } });
    expect(calls).toBe(2);
  });

  it("fails with screenshot_failed and the cause after the one retry, never with an old image", async () => {
    let calls = 0;
    const env = fakeAdapter({
      captureTab: async () => {
        calls++;
        throw new Error("image readback failed");
      },
    });
    const space = await opened(env.adapter);
    const outcome = await space.execute({ action: "screenshot" });
    expect(outcome).toMatchObject({ ok: false, error: { code: "screenshot_failed" } });
    expect((outcome as { error: { message: string } }).error.message).toContain("image readback failed");
    expect(calls).toBe(2);
    expect(outcome).not.toHaveProperty("result");
  });

  it("times out after about 5 s with code timeout and drops an image that arrives later", async () => {
    let release!: () => void;
    const env = fakeAdapter({
      captureTab: () =>
        new Promise((resolve) => {
          release = () => resolve({ data: "data:image/jpeg;base64,T0xE", mimeType: "image/jpeg" });
        }),
    });
    const space = await opened(env.adapter);

    let settled = false;
    const pending = space.execute({ action: "screenshot" }).then((o) => {
      settled = true;
      return o;
    });
    await vi.advanceTimersByTimeAsync(4_900);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(200);
    const outcome = await pending;
    expect(outcome).toMatchObject({ ok: false, error: { code: "timeout" } });

    release();
    await flush();
    expect(outcome).not.toHaveProperty("result");
  });

  it("reports tab_lost when the tab is closed while it is captured", async () => {
    const tabs = new Map<number, AgentTabInfo>([[10, tab(10)]]);
    const env = fakeAdapter({
      tabs,
      captureTab: async () => {
        tabs.delete(10);
        throw new Error("No tab with id: 10.");
      },
    });
    const space = await opened(env.adapter);
    expect(await space.execute({ action: "screenshot" })).toMatchObject({ ok: false, error: { code: "tab_lost" } });
    expect(space.getStatus().tabCount).toBe(0);
  });

  it("does not return an image taken while the page navigated: it retries, then fails with the cause", async () => {
    const tabs = new Map<number, AgentTabInfo>([[10, tab(10)]]);
    let n = 0;
    const env = fakeAdapter({
      tabs,
      captureTab: async () => {
        tabs.set(10, tab(10, `https://site.example/step${++n}`));
        return { data: "data:image/jpeg;base64,U1RBTEU=", mimeType: "image/jpeg" };
      },
    });
    const space = await opened(env.adapter);
    const outcome = await space.execute({ action: "screenshot" });
    expect(outcome).toMatchObject({ ok: false, error: { code: "screenshot_failed" } });
    expect((outcome as { error: { message: string } }).error.message).toContain("navigated while it was captured");
  });
});
