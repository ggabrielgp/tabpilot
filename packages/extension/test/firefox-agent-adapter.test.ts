import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LiveAction } from "@tabpilot/shared";
import { createAgentSpace } from "../lib/agent-space.js";
import { createFirefoxAgentAdapter } from "../lib/firefox-agent-adapter.js";

type Listener = (...args: any[]) => unknown;

interface Executed {
  op: string;
  url: string;
}

interface FakeBrowserOptions {
  /** When false the fake content script never reports navigation progress. */
  reportProgress?: boolean;
  /** When true a navigation started by a click never finishes loading. */
  hangNavigation?: boolean;
}

const DISCONNECT = "Could not establish connection. Receiving end does not exist.";
const START_URL = "https://shop.example/";
const NEXT_URL = "https://shop.example/next";

/**
 * Minimal `browser` namespace simulating one Firefox tab and its live content script:
 * a click on ref "go" starts a full navigation that unloads the page (and the script)
 * mid-batch, exactly like a real link click; every other click only mutates the page.
 */
function installFakeBrowser(options: FakeBrowserOptions = {}) {
  const tab = { id: 1, windowId: 7, url: START_URL, title: "Shop", status: "complete" as string };
  const updated = new Set<Listener>();
  const messages = new Set<Listener>();
  const executed: Executed[] = [];
  const actMessages: LiveAction[][] = [];
  const snapshotMessages: Array<Record<string, unknown>> = [];
  let docId = 0;
  let scriptDocId = -1;

  const fireUpdated = (info: { status?: string; url?: string }) => {
    for (const listener of [...updated]) listener(tab.id, info, tab);
  };
  const startNavigation = (url: string) => {
    docId++;
    tab.status = "loading";
    fireUpdated({ status: "loading" });
    if (options.hangNavigation) return;
    setTimeout(() => {
      tab.url = url;
      tab.status = "complete";
      fireUpdated({ status: "complete" });
    }, 20);
  };

  const sendMessage = async (_tabId: number, msg: any) => {
    if (msg.action === "ping") {
      if (scriptDocId !== docId) throw new Error(DISCONNECT);
      return { ok: true };
    }
    if (msg.action === "snapshot") {
      if (scriptDocId !== docId) throw new Error(DISCONNECT);
      snapshotMessages.push(msg);
      return { untrustedPageData: true, url: tab.url, title: tab.title, elements: [], elementCount: 0, truncated: false };
    }
    if (msg.action !== "act") return { ok: true };

    if (scriptDocId !== docId) throw new Error(DISCONNECT);
    const actions = msg.actions as LiveAction[];
    actMessages.push(actions);
    for (let i = 0; i < actions.length; i++) {
      const action = actions[i]!;
      if (action.op === "goto") {
        return { ok: true, completedSteps: i, navigateTo: action.url, nextIndex: i + 1, remainingActions: actions.slice(i + 1) };
      }
      executed.push({ op: action.op, url: tab.url });
      if (action.op === "click" && action.ref === "go") {
        if (options.reportProgress !== false) {
          for (const listener of [...messages]) {
            listener(
              { type: "tabpilot:live-progress", progressId: msg.progressId, completedSteps: i + 1 },
              { tab: { id: tab.id } },
            );
          }
        }
        startNavigation(NEXT_URL);
        throw new Error(DISCONNECT);
      }
    }
    return {
      ok: true,
      completedSteps: actions.length,
      ...(msg.snapshotAfter !== false
        ? { snapshot: { untrustedPageData: true, url: tab.url, title: tab.title, elements: [], elementCount: 0, truncated: false } }
        : {}),
    };
  };

  const fake = {
    permissions: { contains: async () => true },
    windows: {
      create: async () => ({ id: 7, tabs: [{ id: tab.id }] }),
      get: async () => ({ id: 7 }),
      update: async () => ({}),
    },
    runtime: { onMessage: { addListener: (l: Listener) => messages.add(l), removeListener: (l: Listener) => messages.delete(l) } },
    tabs: {
      get: async () => ({ ...tab }),
      query: async () => [{ ...tab }],
      remove: async () => {},
      update: async (_id: number, props: { url?: string }) => {
        if (props.url) startNavigation(props.url);
        return { ...tab };
      },
      sendMessage,
      onUpdated: { addListener: (l: Listener) => updated.add(l), removeListener: (l: Listener) => updated.delete(l) },
    },
    scripting: {
      executeScript: async (details: { files?: string[]; func?: unknown }) => {
        if (details.files) {
          scriptDocId = docId;
          return [];
        }
        return [{ result: tab.status === "complete" ? "complete" : "loading" }];
      },
    },
  };
  vi.stubGlobal("browser", fake);
  return { tab, executed, actMessages, snapshotMessages, listenerCount: () => messages.size + updated.size };
}

async function openShop() {
  const space = createAgentSpace(createFirefoxAgentAdapter());
  const opened = await space.execute({ action: "open", url: START_URL });
  expect(opened.ok).toBe(true);
  return space;
}

describe("firefox adapter + agent space: navigation inside a browser_act batch (S4)", () => {
  beforeEach(() => {
    vi.unstubAllGlobals();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("resumes the actions after a navigating click on the new page and reports completedSteps honestly", async () => {
    const fake = installFakeBrowser();
    const space = await openShop();

    const res = await space.execute({
      action: "act",
      actions: [
        { op: "click", ref: "go" },
        { op: "fill", ref: "e2", value: "hello" },
      ],
      snapshotAfter: false,
    });

    expect(fake.executed).toEqual([
      { op: "click", url: START_URL },
      { op: "fill", url: NEXT_URL },
    ]);
    expect(res).toMatchObject({ ok: true, result: { url: NEXT_URL, completedSteps: 2 } });
    expect(fake.actMessages).toHaveLength(2);
    expect(fake.listenerCount()).toBe(0);
  });

  it("returns a fresh snapshot of the new page when the navigating click is the last action", async () => {
    const fake = installFakeBrowser();
    const space = await openShop();

    const res = await space.execute({ action: "act", actions: [{ op: "click", ref: "go" }] });

    expect(fake.executed).toEqual([{ op: "click", url: START_URL }]);
    expect(res).toMatchObject({ ok: true, result: { url: NEXT_URL, completedSteps: 1, snapshot: { url: NEXT_URL } } });
  });

  it("snapshots the new page in full with the requested snapshot options after a navigating click (S6, S7)", async () => {
    const fake = installFakeBrowser();
    const space = await openShop();

    await space.execute({
      action: "act",
      actions: [{ op: "click", ref: "go" }],
      includeBbox: true,
      interactiveOnly: false,
    });

    expect(fake.snapshotMessages).toEqual([
      { type: "tabpilot:live", action: "snapshot", includeBbox: true, interactiveOnly: false },
    ]);
  });

  it("does not claim the trailing actions ran when the new page never finishes loading", async () => {
    vi.useFakeTimers();
    const fake = installFakeBrowser({ hangNavigation: true });
    const space = createAgentSpace(createFirefoxAgentAdapter());
    const opening = space.execute({ action: "open", url: START_URL });
    await vi.advanceTimersByTimeAsync(100);
    expect((await opening).ok).toBe(true);

    const acting = space.execute({
      action: "act",
      actions: [
        { op: "click", ref: "go" },
        { op: "fill", ref: "e2", value: "hello" },
      ],
      snapshotAfter: false,
    });
    await vi.advanceTimersByTimeAsync(31_000);
    const res = await acting;

    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.message).toMatch(/Confirmed completed: 1 of 2 actions/);
    expect(fake.executed).toEqual([{ op: "click", url: START_URL }]);
  });

  it("fails honestly instead of reporting every step done when the page unloads without progress info", async () => {
    const fake = installFakeBrowser({ reportProgress: false });
    const space = await openShop();

    const res = await space.execute({
      action: "act",
      actions: [
        { op: "click", ref: "go" },
        { op: "fill", ref: "e2", value: "hello" },
      ],
      snapshotAfter: false,
    });

    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.message).toMatch(/Confirmed completed: 0 of 2 actions/);
    expect(fake.executed).toEqual([{ op: "click", url: START_URL }]);
  });

  it("keeps non-navigating clicks in a single message with every step completed", async () => {
    const fake = installFakeBrowser();
    const space = await openShop();

    const res = await space.execute({
      action: "act",
      actions: [
        { op: "click", ref: "e1" },
        { op: "fill", ref: "e2", value: "hello" },
      ],
      snapshotAfter: false,
    });

    expect(fake.actMessages).toHaveLength(1);
    expect(fake.executed).toEqual([
      { op: "click", url: START_URL },
      { op: "fill", url: START_URL },
    ]);
    expect(res).toMatchObject({ ok: true, result: { url: START_URL, completedSteps: 2 } });
  });

  it("keeps goto behavior: navigates and runs the actions after it on the new page", async () => {
    const fake = installFakeBrowser();
    const space = await openShop();

    const res = await space.execute({
      action: "act",
      actions: [
        { op: "goto", url: NEXT_URL },
        { op: "fill", ref: "e2", value: "hello" },
      ],
      snapshotAfter: false,
    });

    expect(fake.executed).toEqual([{ op: "fill", url: NEXT_URL }]);
    expect(res).toMatchObject({ ok: true, result: { url: NEXT_URL, completedSteps: 2 } });
  });
});
