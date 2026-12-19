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
  /** When true the content script runs the batch but the reply is lost (page went away): post-delivery error. */
  dropReplyAfterDelivery?: boolean;
  /** When true `scripting.executeScript({ files })` never actually loads the content script. */
  neverLoadScript?: boolean;
  /** Ms between a click on "go-late" and the moment the new document replaces the old one. */
  commitDelayMs?: number;
  /** Ms between a click on "submit" and the `loading` event of the navigation it starts (never when negative). */
  submitNavigationDelayMs?: number;
  /** The first N snapshot messages answered after a navigation describe the previous document (a stale answer). */
  staleSnapshots?: number;
}

/** No listener in the tab at send time: the message was never delivered. */
const DISCONNECT = "Could not establish connection. Receiving end does not exist.";
/** The page went away after the message was delivered: it may have run (even partly). */
const POST_DELIVERY = "Message manager disconnected";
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
  const sent: string[] = [];
  let injections = 0;
  let docId = 0;
  let scriptDocId = -1;
  /** `document.readyState` of the document that is current right now. */
  let docState = "complete";
  /** Id of the batch a document's live script is running (or ran), like the real script's `__tabpilotBatch`. */
  const batches = new Map<number, string>();
  let staleLeft = options.staleSnapshots ?? 0;

  const fireUpdated = (info: { status?: string; url?: string }) => {
    for (const listener of [...updated]) listener(tab.id, info, tab);
  };
  const startNavigation = (url: string) => {
    docId++;
    docState = "loading";
    tab.status = "loading";
    fireUpdated({ status: "loading" });
    if (options.hangNavigation) return;
    setTimeout(() => {
      tab.url = url;
      docState = "complete";
      tab.status = "complete";
      fireUpdated({ status: "complete" });
    }, 20);
  };
  const startLateNavigation = (url: string) => {
    tab.status = "loading";
    fireUpdated({ status: "loading" });
    setTimeout(() => {
      docId++;
      docState = "loading";
      tab.url = url;
      fireUpdated({ url });
      setTimeout(() => {
        docState = "complete";
        tab.status = "complete";
        fireUpdated({ status: "complete" });
      }, 20);
    }, options.commitDelayMs ?? 60);
  };

  const removed = new Set<Listener>();

  const sendMessage = async (_tabId: number, msg: any) => {
    sent.push(msg.action);
    if (msg.action === "ping") {
      if (scriptDocId !== docId) throw new Error(DISCONNECT);
      return { ok: true };
    }
    if (msg.action === "snapshot") {
      if (scriptDocId !== docId) throw new Error(DISCONNECT);
      snapshotMessages.push(msg);
      if (staleLeft > 0 && tab.url !== START_URL) {
        staleLeft--;
        return { untrustedPageData: true, url: START_URL, title: "Shop", elements: [], elementCount: 0, truncated: false };
      }
      return { untrustedPageData: true, url: tab.url, title: tab.title, elements: [], elementCount: 0, truncated: false };
    }
    if (msg.action !== "act") return { ok: true };

    if (scriptDocId !== docId) throw new Error(DISCONNECT);
    // The live script stamps the batch it runs on its own document, before running any action.
    if (typeof msg.progressId === "string") batches.set(docId, msg.progressId);
    const actions = msg.actions as LiveAction[];
    actMessages.push(actions);
    let navigationLikely = false;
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
        throw new Error(POST_DELIVERY);
      }
      if (action.op === "click" && action.ref === "go-late") {
        // The navigation was announced (`loading`) but the old document stays current, answering pings
        // and probes, until the new one commits; its reply never reaches the extension.
        for (const listener of [...messages]) {
          listener({ type: "tabpilot:live-progress", progressId: msg.progressId, completedSteps: i + 1 }, { tab: { id: tab.id } });
        }
        tab.status = "loading";
        fireUpdated({ status: "loading" });
        setTimeout(() => {
          docId++;
          docState = "loading";
          tab.url = NEXT_URL;
          fireUpdated({ url: NEXT_URL });
          setTimeout(() => {
            docState = "complete";
            tab.status = "complete";
            fireUpdated({ status: "complete" });
          }, 20);
        }, options.commitDelayMs ?? 60);
        return new Promise(() => {});
      }
      if (action.op === "click" && action.ref === "quiet-go") {
        // The browser is navigating (tab status) but no `loading` event has reached the background yet; the
        // old document stays current and answers until the new one commits.
        tab.status = "loading";
        setTimeout(() => {
          docId++;
          docState = "loading";
          tab.url = NEXT_URL;
          setTimeout(() => {
            docState = "complete";
            tab.status = "complete";
            fireUpdated({ status: "complete" });
          }, 20);
        }, options.commitDelayMs ?? 60);
      }
      if (action.op === "click" && action.ref === "abort-go") {
        // A navigation starts and is cancelled (e.g. a download): the document is never replaced.
        tab.status = "loading";
        fireUpdated({ status: "loading" });
        setTimeout(() => {
          tab.status = "complete";
          fireUpdated({ status: "complete" });
        }, 30);
      }
      if (action.op === "click" && action.ref === "submit") {
        // A link or submit button: the page does not unload yet, the browser starts the navigation later.
        const delay = options.submitNavigationDelayMs ?? 250;
        if (delay >= 0) setTimeout(() => startNavigation(NEXT_URL), delay);
        if (i < actions.length - 1) {
          return { ok: true, completedSteps: i + 1, navigationLikely: true, remainingActions: actions.slice(i + 1) };
        }
        navigationLikely = true;
      }
      if (action.op === "click" && action.ref === "slow-go") {
        // The navigation is already under way when the reply is sent, but its event has not reached the
        // background yet: only the tab status says so.
        docId++;
        docState = "loading";
        tab.status = "loading";
        setTimeout(() => {
          tab.url = NEXT_URL;
          docState = "complete";
          tab.status = "complete";
          fireUpdated({ status: "complete" });
        }, 20);
      }
    }
    if (options.dropReplyAfterDelivery) throw new Error(POST_DELIVERY);
    return {
      ok: true,
      completedSteps: actions.length,
      ...(navigationLikely ? { navigationLikely: true } : {}),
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
      onRemoved: { addListener: (l: Listener) => removed.add(l), removeListener: (l: Listener) => removed.delete(l) },
      onUpdated: { addListener: (l: Listener) => updated.add(l), removeListener: (l: Listener) => updated.delete(l) },
    },
    scripting: {
      executeScript: async (details: { files?: string[]; func?: unknown; world?: string }) => {
        if (details.files) {
          injections++;
          if (!options.neverLoadScript) scriptDocId = docId;
          return [];
        }
        // The page-world permission hook has no result; the readiness probe reports the document it ran in.
        if ((details as { world?: string }).world === "MAIN") return [{ result: undefined }];
        // The readiness probe reads `document.readyState` of the current document; a probe that also looks for
        // the live script (it names the flag) reports whether this document runs it.
        if (String(details.func).includes("__tabpilotLive")) {
          const live = scriptDocId === docId;
          return [{ result: { state: docState, live, batch: live ? (batches.get(docId) ?? null) : null } }];
        }
        return [{ result: docState }];
      },
    },
  };
  vi.stubGlobal("browser", fake);
  return {
    tab,
    executed,
    actMessages,
    snapshotMessages,
    sent,
    injections: () => injections,
    pings: () => sent.filter((a) => a === "ping").length,
    /** Full reload of the same URL: new document, content script gone, `loading` event fired. */
    reload: () => startNavigation(tab.url),
    /** Starts a navigation where the old document stays current until `commitDelayMs` elapses. */
    startLateNavigation,
    /** The document is replaced without any event reaching the extension (e.g. a missed or late event). */
    dropScriptSilently: () => {
      docId++;
    },
    /** The tab is closed. */
    closeTab: () => {
      docId++;
      for (const listener of [...removed]) listener(tab.id, { windowId: tab.windowId, isWindowClosing: false });
    },
    listenerCount: () => messages.size + updated.size + removed.size,
  };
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
    // The adapter keeps one tab-tracking listener for its lifetime; per-action listeners must not leak.
    const baselineListeners = fake.listenerCount();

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
    expect(fake.listenerCount()).toBe(baselineListeners);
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

describe("firefox adapter: content script is injected once per document (S5)", () => {
  beforeEach(() => {
    vi.unstubAllGlobals();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  const fillBatch = { action: "act" as const, actions: [{ op: "fill" as const, ref: "e2", value: "x" }], snapshotAfter: false as const };

  it("sends consecutive actions on the same tab without a ping or a new injection", async () => {
    const fake = installFakeBrowser();
    const space = await openShop();
    const injectionsAfterOpen = fake.injections();
    const pingsAfterOpen = fake.pings();

    for (let i = 0; i < 3; i++) expect((await space.execute(fillBatch)).ok).toBe(true);
    expect((await space.execute({ action: "snapshot" })).ok).toBe(true);

    expect(fake.pings()).toBe(pingsAfterOpen);
    expect(fake.injections()).toBe(injectionsAfterOpen);
    // One message per action: nothing else travels to the tab between actions.
    expect(fake.sent.slice(-4)).toEqual(["act", "act", "act", "snapshot"]);
  });

  it("re-injects without probing after a reload, then goes back to direct sends", async () => {
    vi.useFakeTimers();
    const fake = installFakeBrowser();
    const space = createAgentSpace(createFirefoxAgentAdapter());
    const opening = space.execute({ action: "open", url: START_URL });
    await vi.advanceTimersByTimeAsync(100);
    expect((await opening).ok).toBe(true);
    expect((await space.execute(fillBatch)).ok).toBe(true);
    const injectionsBefore = fake.injections();
    const pingsBefore = fake.pings();

    fake.reload();
    await vi.advanceTimersByTimeAsync(100);
    const acting = space.execute(fillBatch);
    await vi.advanceTimersByTimeAsync(100);
    expect((await acting).ok).toBe(true);
    expect(fake.injections()).toBe(injectionsBefore + 1);
    expect(fake.pings()).toBe(pingsBefore);
    expect(fake.executed.at(-1)).toEqual({ op: "fill", url: START_URL });

    expect((await space.execute(fillBatch)).ok).toBe(true);
    expect(fake.injections()).toBe(injectionsBefore + 1);
  });

  it("re-injects on the next action after the tab was removed and its id reused", async () => {
    const fake = installFakeBrowser();
    const space = await openShop();
    const injectionsBefore = fake.injections();

    fake.closeTab();
    expect((await space.execute(fillBatch)).ok).toBe(true);

    expect(fake.injections()).toBe(injectionsBefore + 1);
  });

  it("injects and retries exactly once when the receiver is missing (the message was not delivered)", async () => {
    const fake = installFakeBrowser();
    const space = await openShop();
    const injectionsBefore = fake.injections();
    fake.dropScriptSilently();

    const res = await space.execute(fillBatch);

    expect(res).toMatchObject({ ok: true, result: { completedSteps: 1 } });
    expect(fake.injections()).toBe(injectionsBefore + 1);
    expect(fake.actMessages).toHaveLength(1);
    expect(fake.executed.filter((e) => e.op === "fill")).toHaveLength(1);
  });

  it("injects and retries a missing-receiver batch with a click once, without running the click twice", async () => {
    const fake = installFakeBrowser();
    const space = await openShop();
    const injectionsBefore = fake.injections();
    fake.dropScriptSilently();

    const res = await space.execute({ action: "act", actions: [{ op: "click", ref: "e1" }], snapshotAfter: false });

    expect(res).toMatchObject({ ok: true, result: { completedSteps: 1 } });
    expect(fake.injections()).toBe(injectionsBefore + 1);
    expect(fake.executed.filter((e) => e.op === "click")).toHaveLength(1);
  });

  it("injects and retries a missing-receiver snapshot once", async () => {
    const fake = installFakeBrowser();
    const space = await openShop();
    fake.dropScriptSilently();

    const res = await space.execute({ action: "snapshot" });

    expect(res.ok).toBe(true);
    expect(fake.snapshotMessages).toHaveLength(1);
  });

  it("does not retry more than once when the receiver is still missing after the injection", async () => {
    const fake = installFakeBrowser({ neverLoadScript: true });
    const space = createAgentSpace(createFirefoxAgentAdapter());
    await space.execute({ action: "open", url: START_URL });

    const res = await space.execute(fillBatch);

    expect(res.ok).toBe(false);
    expect(fake.sent.filter((a) => a === "act")).toHaveLength(2);
    expect(fake.executed).toEqual([]);
  });

  it("never re-runs a batch that was delivered and then lost its reply", async () => {
    const fake = installFakeBrowser({ dropReplyAfterDelivery: true });
    const space = await openShop();
    const injectionsBefore = fake.injections();

    const res = await space.execute(fillBatch);

    expect(res.ok).toBe(false);
    expect(fake.executed.filter((e) => e.op === "fill")).toHaveLength(1);
    expect(fake.actMessages).toHaveLength(1);
    expect(fake.injections()).toBe(injectionsBefore);
  });

  it("does not wait a fixed settle window after a click that did not navigate", async () => {
    vi.useFakeTimers();
    installFakeBrowser();
    const space = createAgentSpace(createFirefoxAgentAdapter());
    const opening = space.execute({ action: "open", url: START_URL });
    await vi.advanceTimersByTimeAsync(100);
    expect((await opening).ok).toBe(true);

    let settled = false;
    const acting = space.execute({ action: "act", actions: [{ op: "click", ref: "e1" }] }).then((res) => {
      settled = true;
      return res;
    });
    await vi.advanceTimersByTimeAsync(10);

    expect(settled).toBe(true);
    expect((await acting).ok).toBe(true);
  });

  it("still detects a navigation that is under way when the reply arrives and snapshots the new page", async () => {
    vi.useFakeTimers();
    installFakeBrowser();
    const space = createAgentSpace(createFirefoxAgentAdapter());
    const opening = space.execute({ action: "open", url: START_URL });
    await vi.advanceTimersByTimeAsync(100);
    expect((await opening).ok).toBe(true);

    const acting = space.execute({ action: "act", actions: [{ op: "click", ref: "slow-go" }] });
    await vi.advanceTimersByTimeAsync(500);
    const res = await acting;

    expect(res).toMatchObject({ ok: true, result: { url: NEXT_URL, snapshot: { url: NEXT_URL } } });
  });
});

/** Resolves to "hung" when `promise` has not settled within `ms`, so a hang fails fast instead of timing out. */
const within = <T>(promise: Promise<T>, ms: number): Promise<T | "hung"> =>
  Promise.race([promise, new Promise<"hung">((resolve) => setTimeout(() => resolve("hung"), ms))]);

describe("firefox adapter: a navigation the old document still answers during (B1)", () => {
  beforeEach(() => {
    vi.unstubAllGlobals();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("resumes [click, scroll] on the new document instead of waiting for a reply the old one never sends", async () => {
    const fake = installFakeBrowser({ commitDelayMs: 80 });
    const space = await openShop();

    const res = await within(
      space.execute({ action: "act", actions: [{ op: "click", ref: "go-late" }, { op: "scroll", direction: "down" }], snapshotAfter: false }),
      4_000,
    );

    expect(res).not.toBe("hung");
    // The click ran once on the old page; the scroll ran on the page the click led to, not before.
    expect(fake.executed).toEqual([
      { op: "click", url: START_URL },
      { op: "scroll", url: NEXT_URL },
    ]);
    expect(res).toMatchObject({ ok: true, result: { url: NEXT_URL, completedSteps: 2 } });
    expect(fake.actMessages).toHaveLength(2);
  });

  it("returns a snapshot of the new page when the navigating click is the last action", async () => {
    const fake = installFakeBrowser({ commitDelayMs: 80 });
    const space = await openShop();

    const res = await within(space.execute({ action: "act", actions: [{ op: "click", ref: "go-late" }] }), 4_000);

    expect(res).not.toBe("hung");
    expect(fake.executed).toEqual([{ op: "click", url: START_URL }]);
    expect(res).toMatchObject({ ok: true, result: { url: NEXT_URL, completedSteps: 1, snapshot: { url: NEXT_URL } } });
  });

  it("keeps the batch honest when the old document dies without ever committing the new one", async () => {
    vi.useFakeTimers();
    installFakeBrowser({ commitDelayMs: 1_000_000 });
    const space = createAgentSpace(createFirefoxAgentAdapter());
    const opening = space.execute({ action: "open", url: START_URL });
    await vi.advanceTimersByTimeAsync(100);
    expect((await opening).ok).toBe(true);

    const acting = space.execute({
      action: "act",
      actions: [{ op: "click", ref: "go-late" }, { op: "fill", ref: "e2", value: "x" }],
      snapshotAfter: false,
    });
    await vi.advanceTimersByTimeAsync(31_000);
    const res = await acting;

    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.message).toMatch(/Confirmed completed: 1 of 2 actions/);
  });

  it("does not re-run actions when the navigation is cancelled and the same document replies", async () => {
    const fake = installFakeBrowser();
    const space = await openShop();

    const res = await within(
      space.execute({ action: "act", actions: [{ op: "click", ref: "abort-go" }, { op: "scroll", direction: "down" }], snapshotAfter: false }),
      4_000,
    );

    expect(res).not.toBe("hung");
    expect(fake.executed).toEqual([
      { op: "click", url: START_URL },
      { op: "scroll", url: START_URL },
    ]);
    expect(res).toMatchObject({ ok: true, result: { url: START_URL, completedSteps: 2 } });
    expect(fake.actMessages).toHaveLength(1);
  });
});

describe("firefox adapter: a click or Enter whose navigation starts after the reply (S1)", () => {
  beforeEach(() => {
    vi.unstubAllGlobals();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("waits for a navigation that starts 250 ms after a link/submit click and runs the trailing actions on the new page", async () => {
    const fake = installFakeBrowser({ submitNavigationDelayMs: 250 });
    const space = await openShop();

    const res = await within(
      space.execute({
        action: "act",
        actions: [{ op: "fill", ref: "e2", value: "q" }, { op: "click", ref: "submit" }, { op: "scroll", direction: "down" }],
        snapshotAfter: false,
      }),
      4_000,
    );

    expect(res).not.toBe("hung");
    expect(fake.executed).toEqual([
      { op: "fill", url: START_URL },
      { op: "click", url: START_URL },
      { op: "scroll", url: NEXT_URL },
    ]);
    expect(res).toMatchObject({ ok: true, result: { url: NEXT_URL, completedSteps: 3 } });
  });

  it("answers with a snapshot of the new page when the submit click is the last action and the navigation comes 250 ms later", async () => {
    installFakeBrowser({ submitNavigationDelayMs: 250 });
    const space = await openShop();

    const res = await within(space.execute({ action: "act", actions: [{ op: "click", ref: "submit" }] }), 4_000);

    expect(res).not.toBe("hung");
    expect(res).toMatchObject({ ok: true, result: { url: NEXT_URL, completedSteps: 1, snapshot: { url: NEXT_URL } } });
  });

  it("stops waiting after a bounded window when the navigation never comes, then keeps going on the same page", async () => {
    const fake = installFakeBrowser({ submitNavigationDelayMs: -1 });
    const space = await openShop();

    const started = Date.now();
    const res = await within(
      space.execute({
        action: "act",
        actions: [{ op: "click", ref: "submit" }, { op: "fill", ref: "e2", value: "x" }],
        snapshotAfter: false,
      }),
      4_000,
    );
    const elapsed = Date.now() - started;

    expect(res).not.toBe("hung");
    expect(elapsed).toBeLessThan(1_500);
    expect(fake.executed).toEqual([
      { op: "click", url: START_URL },
      { op: "fill", url: START_URL },
    ]);
    expect(res).toMatchObject({ ok: true, result: { url: START_URL, completedSteps: 2 } });
  });

  it("replies within the window when the loading event comes later, and the next call lands on the new page", async () => {
    installFakeBrowser({ submitNavigationDelayMs: 1_200 });
    const space = await openShop();

    const started = Date.now();
    const res = await within(space.execute({ action: "act", actions: [{ op: "click", ref: "submit" }], snapshotAfter: false }), 4_000);
    const elapsed = Date.now() - started;
    expect(res).toMatchObject({ ok: true, result: { completedSteps: 1 } });
    expect(elapsed).toBeLessThan(1_000);

    await new Promise((r) => setTimeout(r, 1_300 - elapsed));
    const next = await within(space.execute({ action: "snapshot" }), 4_000);
    expect(next).toMatchObject({ ok: true, result: { url: NEXT_URL } });
  });

  it("does not wait for a click the content script did not flag", async () => {
    installFakeBrowser({ submitNavigationDelayMs: 250 });
    const space = await openShop();

    const started = Date.now();
    const res = await space.execute({ action: "act", actions: [{ op: "click", ref: "e1" }], snapshotAfter: false });

    expect(res).toMatchObject({ ok: true, result: { completedSteps: 1 } });
    expect(Date.now() - started).toBeLessThan(100);
  });

  it("waits past 400 ms for a flagged click with trailing actions whose navigation starts at 650 ms (B2)", async () => {
    const fake = installFakeBrowser({ submitNavigationDelayMs: 650 });
    const space = await openShop();

    const res = await within(
      space.execute({
        action: "act",
        actions: [{ op: "click", ref: "submit" }, { op: "scroll", direction: "down" }],
        snapshotAfter: false,
      }),
      4_000,
    );

    expect(res).not.toBe("hung");
    expect(fake.executed).toEqual([
      { op: "click", url: START_URL },
      { op: "scroll", url: NEXT_URL },
    ]);
    expect(res).toMatchObject({ ok: true, result: { url: NEXT_URL, completedSteps: 2 } });
  });

  it("runs trailing non-click actions on the new page when navigation starts right after the window expires during handoff (B2)", async () => {
    vi.useFakeTimers();
    const fake = installFakeBrowser({ submitNavigationDelayMs: -1, commitDelayMs: 80 });
    const space = createAgentSpace(createFirefoxAgentAdapter());
    const opening = space.execute({ action: "open", url: START_URL });
    await vi.advanceTimersByTimeAsync(100);
    expect((await opening).ok).toBe(true);

    // Trigger a late-committing navigation right during the round-0 -> round-1 handoff
    // (after the settle window expires, before injectLiveScript / sendLiveMessage for round 1).
    let triggered = false;
    const origContains = browser.permissions.contains;
    browser.permissions.contains = async (perms) => {
      if (!triggered && fake.actMessages.length === 1) {
        triggered = true;
        fake.startLateNavigation(NEXT_URL);
      }
      return origContains(perms);
    };

    const acting = space.execute({
      action: "act",
      actions: [{ op: "click", ref: "submit" }, { op: "scroll", direction: "down" }],
      snapshotAfter: false,
    });
    await vi.advanceTimersByTimeAsync(2_000);
    const res = await acting;

    expect(triggered).toBe(true);
    expect(fake.executed).toEqual([
      { op: "click", url: START_URL },
      { op: "scroll", url: NEXT_URL },
    ]);
    expect(res).toMatchObject({ ok: true, result: { url: NEXT_URL, completedSteps: 2 } });
  });

  it("resumes trailing non-click actions on the new page when delayed navigation arrives mid-round-1 (B2)", async () => {
    vi.useFakeTimers();
    const fake = installFakeBrowser({ submitNavigationDelayMs: -1, commitDelayMs: 80 });
    const space = createAgentSpace(createFirefoxAgentAdapter());
    const opening = space.execute({ action: "open", url: START_URL });
    await vi.advanceTimersByTimeAsync(100);
    expect((await opening).ok).toBe(true);

    // Trigger a late-committing navigation right as round-1's scroll message is being sent,
    // causing an undelivered disconnect while the old document is still current.
    let triggered = false;
    const origSend = browser.tabs.sendMessage;
    browser.tabs.sendMessage = async (tabId: number, msg: any) => {
      if (!triggered && msg?.action === "act" && fake.actMessages.length === 1) {
        triggered = true;
        fake.startLateNavigation(NEXT_URL);
        throw new Error(DISCONNECT);
      }
      return origSend(tabId, msg);
    };

    const acting = space.execute({
      action: "act",
      actions: [{ op: "click", ref: "submit" }, { op: "scroll", direction: "down" }],
      snapshotAfter: false,
    });
    await vi.advanceTimersByTimeAsync(2_000);
    const res = await acting;

    expect(triggered).toBe(true);
    expect(fake.executed).toEqual([
      { op: "click", url: START_URL },
      { op: "scroll", url: NEXT_URL },
    ]);
    expect(res).toMatchObject({ ok: true, result: { url: NEXT_URL, completedSteps: 2 } });
  });
});

/**
 * What the background page does in production: when a tab finishes loading, it puts the live script (and the
 * standby aura) into the new document. That can happen before the adapter looks at the page, so the new
 * document answers "the live script runs here" just like the document the batch ran on.
 */
function wireAura(space: ReturnType<typeof createAgentSpace>) {
  (browser as unknown as { tabs: { onUpdated: { addListener: (l: Listener) => void } } }).tabs.onUpdated.addListener(
    (tabId: number, info: { status?: string }, tab: { url?: string }) => {
      if (info.status === "complete" && tab.url) void space.onTabUpdated(tabId, tab.url);
    },
  );
}

describe("firefox adapter: a new document that already runs the live script (S4, second correction)", () => {
  beforeEach(() => {
    vi.unstubAllGlobals();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("answers a lone navigating click on the new page, not with step_failed, when the aura script is already in it", async () => {
    const fake = installFakeBrowser({ commitDelayMs: 80 });
    const space = await openShop();
    wireAura(space);

    const started = Date.now();
    const res = await within(space.execute({ action: "act", actions: [{ op: "click", ref: "go-late" }] }), 3_000);

    expect(res).not.toBe("hung");
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(res).toMatchObject({ ok: true, result: { url: NEXT_URL, completedSteps: 1, snapshot: { url: NEXT_URL } } });
    expect(fake.executed).toEqual([{ op: "click", url: START_URL }]);
    expect(fake.actMessages).toHaveLength(1);
  });

  it("runs the trailing action on the new page when the aura script is already in it", async () => {
    const fake = installFakeBrowser({ commitDelayMs: 80 });
    const space = await openShop();
    wireAura(space);

    const res = await within(
      space.execute({ action: "act", actions: [{ op: "click", ref: "go-late" }, { op: "scroll", direction: "down" }], snapshotAfter: false }),
      3_000,
    );

    expect(res).not.toBe("hung");
    expect(fake.executed).toEqual([
      { op: "click", url: START_URL },
      { op: "scroll", url: NEXT_URL },
    ]);
    expect(res).toMatchObject({ ok: true, result: { url: NEXT_URL, completedSteps: 2 } });
  });

  it("describes the new page, not the old one, when a submit click navigates after the reply and the aura script is in the new page", async () => {
    installFakeBrowser({ submitNavigationDelayMs: 150 });
    const space = await openShop();
    wireAura(space);

    const res = await within(space.execute({ action: "act", actions: [{ op: "click", ref: "submit" }] }), 3_000);

    expect(res).not.toBe("hung");
    expect(res).toMatchObject({ ok: true, result: { url: NEXT_URL, completedSteps: 1, snapshot: { url: NEXT_URL } } });
  });

  it("does not take a navigation announced only by the tab status for finished while the old document is still current (R3-001)", async () => {
    const fake = installFakeBrowser({ commitDelayMs: 80 });
    const space = await openShop();
    // An earlier load leaves a finished `loading`/`complete` pair behind, which must not count for this click.
    fake.reload();
    await new Promise((r) => setTimeout(r, 80));

    const res = await within(space.execute({ action: "act", actions: [{ op: "click", ref: "quiet-go" }] }), 3_000);

    expect(res).not.toBe("hung");
    expect(res).toMatchObject({ ok: true, result: { url: NEXT_URL, snapshot: { url: NEXT_URL } } });
  });

  it("never returns a snapshot of the previous document next to the new url", async () => {
    installFakeBrowser({ commitDelayMs: 80, staleSnapshots: 2 });
    const space = await openShop();
    wireAura(space);

    const res = await within(space.execute({ action: "act", actions: [{ op: "click", ref: "go-late" }] }), 3_000);

    expect(res).not.toBe("hung");
    expect(res).toMatchObject({ ok: true, result: { url: NEXT_URL, snapshot: { url: NEXT_URL } } });
  });

  it("still lets the same document that ran the batch answer after a navigation that is cancelled, with the aura script around", async () => {
    const fake = installFakeBrowser();
    const space = await openShop();
    wireAura(space);

    const res = await within(
      space.execute({ action: "act", actions: [{ op: "click", ref: "abort-go" }, { op: "scroll", direction: "down" }], snapshotAfter: false }),
      3_000,
    );

    expect(res).not.toBe("hung");
    expect(fake.executed).toEqual([
      { op: "click", url: START_URL },
      { op: "scroll", url: START_URL },
    ]);
    expect(res).toMatchObject({ ok: true, result: { url: START_URL, completedSteps: 2 } });
    expect(fake.actMessages).toHaveLength(1);
  });
});

describe("firefox adapter + agent space: Chrome swaps the tab id during goto (S5)", () => {
  /** One tab whose id changes when it navigates, announced by `tabs.onReplaced` after the old id is already gone. */
  function installSwappingBrowser() {
    let id = 31;
    let url = "https://shop.example/";
    const listeners = { updated: new Set<Listener>(), replaced: new Set<Listener>() };
    const current = () => ({ id, windowId: 7, url, title: "Shop", status: "complete", active: true });
    const fake = {
      permissions: { contains: async () => true },
      windows: { create: async () => ({ id: 7, tabs: [{ id }] }), get: async () => ({ id: 7 }), update: async () => ({}) },
      runtime: { onMessage: { addListener: () => {}, removeListener: () => {} } },
      tabs: {
        get: async (wanted: number) => {
          if (wanted !== id) throw new Error(`No tab with id: ${wanted}.`);
          return current();
        },
        query: async () => [current()],
        remove: async () => {},
        update: async (wanted: number, props: { url?: string }) => {
          if (wanted !== id) throw new Error(`No tab with id: ${wanted}.`);
          const old = id;
          id = old + 1;
          url = props.url ?? url;
          // The old id is gone first; the browser announces the swap a moment later.
          setTimeout(() => {
            for (const l of [...listeners.replaced]) l(id, old);
            for (const l of [...listeners.updated]) l(id, { status: "complete" }, current());
          }, 30);
          return current();
        },
        sendMessage: async (_id: number, msg: { action: string }) => {
          if (msg.action === "snapshot") return { untrustedPageData: true, url, title: "Shop", elements: [], elementCount: 0, truncated: false };
          return { ok: true };
        },
        onRemoved: { addListener: () => {}, removeListener: () => {} },
        onUpdated: { addListener: (l: Listener) => listeners.updated.add(l), removeListener: (l: Listener) => listeners.updated.delete(l) },
        onReplaced: { addListener: (l: Listener) => listeners.replaced.add(l), removeListener: (l: Listener) => listeners.replaced.delete(l) },
      },
      scripting: { executeScript: async (details: { files?: string[] }) => (details.files ? [] : [{ result: { state: "complete", live: true, batch: null } }]) },
    };
    vi.stubGlobal("browser", fake);
  }

  beforeEach(() => vi.unstubAllGlobals());
  afterEach(() => vi.unstubAllGlobals());

  it("keeps ownership: browser_tabs lists the tab under its new id and the next call works", async () => {
    installSwappingBrowser();
    const space = createAgentSpace(createFirefoxAgentAdapter());
    const opened = await space.execute({ action: "open", url: "https://shop.example/" });
    expect(opened).toMatchObject({ ok: true, result: { tabId: 31 } });

    const went = await space.execute({ action: "open", url: "https://shop.example/next", newTab: false });
    expect(went.ok).toBe(true);

    const listed = await space.execute({ action: "tabs" });
    expect(listed).toMatchObject({ ok: true, result: { tabs: [{ tabId: 32, url: "https://shop.example/next", active: true }] } });
    expect(await space.execute({ action: "snapshot" })).toMatchObject({ ok: true, result: { url: "https://shop.example/next" } });
    expect(await space.execute({ action: "snapshot", tabId: 31 })).toMatchObject({ ok: true });
  });
});

describe("firefox adapter: fast open and bounded setup waits (S5)", () => {
  function installSlowSubresourceBrowser(options: {
    url?: string;
    readyState?: string;
    status?: string;
    hangControlMessage?: boolean;
    hangExecuteScriptMain?: boolean;
    hangProbe?: boolean;
    removed?: number[];
  } = {}) {
    const tab = {
      id: 41,
      windowId: 9,
      url: options.url ?? "https://www.starken.cl/",
      title: "Starken",
      status: options.status ?? "loading",
      active: true,
    };
    const updated = new Set<Listener>();
    const removed = options.removed ?? [];
    const calls: string[] = [];
    let scriptInjected = false;
    let mainHookInjected = false;
    let standbySent = false;
    let probeCount = 0;

    const fake = {
      permissions: { contains: async () => true },
      windows: {
        create: async () => ({ id: tab.windowId, tabs: [{ id: tab.id }] }),
        get: async () => ({ id: tab.windowId }),
        update: async () => ({}),
      },
      runtime: { onMessage: { addListener: () => {}, removeListener: () => {} } },
      tabs: {
        get: async () => ({ ...tab }),
        query: async () => [{ ...tab }],
        remove: async (id: number) => {
          removed.push(id);
        },
        update: async () => ({ ...tab }),
        sendMessage: async (_id: number, msg: { action: string }) => {
          calls.push(`send:${msg.action}`);
          if (options.hangControlMessage) return new Promise(() => {});
          if (msg.action === "init_permission_bridge") return { ok: true, reused: false };
          if (msg.action === "set_standby") {
            standbySent = true;
            return { ok: true };
          }
          if (msg.action === "ping") return scriptInjected ? { ok: true } : Promise.reject(new Error(DISCONNECT));
          return { ok: true };
        },
        onRemoved: { addListener: () => {}, removeListener: () => {} },
        onUpdated: { addListener: (l: Listener) => updated.add(l), removeListener: (l: Listener) => updated.delete(l) },
        onReplaced: { addListener: () => {}, removeListener: () => {} },
      },
      scripting: {
        executeScript: async (details: { files?: string[]; world?: string; func?: unknown }) => {
          if (details.files) {
            calls.push("inject:live");
            scriptInjected = true;
            return [];
          }
          if (details.world === "MAIN") {
            calls.push("inject:main");
            if (options.hangExecuteScriptMain) return new Promise(() => {});
            mainHookInjected = true;
            return [{ result: undefined }];
          }
          probeCount++;
          calls.push("probe");
          if (options.hangProbe) return new Promise(() => {});
          return [{ result: { state: options.readyState ?? "interactive", live: scriptInjected, batch: null } }];
        },
      },
    };
    vi.stubGlobal("browser", fake);
    return {
      tab,
      calls,
      removed,
      probeCount: () => probeCount,
      scriptInjected: () => scriptInjected,
      mainHookInjected: () => mainHookInjected,
      standbySent: () => standbySent,
    };
  }

  beforeEach(() => vi.unstubAllGlobals());
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("opens, injects live script, arms permission hook, and shows standby promptly when tab.status stays loading while DOM is interactive", async () => {
    const fake = installSlowSubresourceBrowser({
      status: "loading",
      readyState: "interactive",
    });
    const space = createAgentSpace(createFirefoxAgentAdapter());

    const started = Date.now();
    const res = await within(space.execute({ action: "open", url: "https://www.starken.cl/" }), 2_000);
    const elapsed = Date.now() - started;

    expect(res).not.toBe("hung");
    expect(elapsed).toBeLessThan(1_000);
    expect(res).toEqual({
      ok: true,
      result: { tabId: 41, url: "https://www.starken.cl/", title: "Starken" },
    });
    expect(fake.scriptInjected()).toBe(true);
    expect(fake.mainHookInjected()).toBe(true);
    expect(fake.standbySent()).toBe(true);
  });

  it("does not stack 30s waits across openTab, injectLiveScript, and injectPermissionHook when a real HTTP page stays loading", async () => {
    vi.useFakeTimers();
    const fake = installSlowSubresourceBrowser({
      url: "https://www.starken.cl/",
      status: "loading",
      readyState: "loading",
    });
    const adapter = createFirefoxAgentAdapter();

    let openSettled = false;
    const openPromise = adapter.openTab("https://www.starken.cl/").then((tab) => {
      openSettled = true;
      return tab;
    });
    await vi.advanceTimersByTimeAsync(15_500);
    expect(openSettled).toBe(true);
    const tab = await openPromise;
    expect(tab).toMatchObject({ tabId: 41, url: "https://www.starken.cl/" });
    expect(fake.removed).toEqual([]);

    // injectLiveScript must fail fast instead of waiting another 30s
    let injectSettled = false;
    const injectPromise = adapter.injectLiveScript(tab.tabId).then(
      () => {
        injectSettled = true;
        return "ok";
      },
      () => {
        injectSettled = true;
        return "err";
      },
    );
    await vi.advanceTimersByTimeAsync(3_500);
    expect(injectSettled).toBe(true);
    await injectPromise;

    // injectPermissionHook attempts MAIN world injection directly without another 30s waitForReady
    const probesBeforeHook = fake.probeCount();
    let hookSettled = false;
    const hookPromise = adapter.injectPermissionHook!(tab.tabId, "tok-1234567890abcdef").then(() => {
      hookSettled = true;
    });
    await vi.advanceTimersByTimeAsync(500);
    expect(hookSettled).toBe(true);
    await hookPromise;
    expect(fake.mainHookInjected()).toBe(true);
    expect(fake.probeCount()).toBe(probesBeforeHook);
  });

  it("bounds openTab when the tab stays on about:blank and removes it on timeout", async () => {
    vi.useFakeTimers();
    const fake = installSlowSubresourceBrowser({
      url: "about:blank",
      status: "loading",
      readyState: "loading",
    });
    const adapter = createFirefoxAgentAdapter();

    let settled: { ok: boolean; err?: unknown } | null = null;
    const opening = adapter.openTab("https://www.starken.cl/").then(
      () => {
        settled = { ok: true };
      },
      (err) => {
        settled = { ok: false, err };
      },
    );
    await vi.advanceTimersByTimeAsync(15_500);
    await opening.catch(() => {});

    expect(settled).toMatchObject({ ok: false });
    expect(fake.removed).toEqual([41]);
  });

  it("times out stalled control/setup messages (init_permission_bridge, set_standby, ping) cleanly instead of hanging", async () => {
    vi.useFakeTimers();
    installSlowSubresourceBrowser({
      status: "complete",
      readyState: "complete",
      hangControlMessage: true,
    });
    const adapter = createFirefoxAgentAdapter();

    for (const msg of [
      { type: "tabpilot:live" as const, action: "init_permission_bridge" as const, channelToken: "tok" },
      { type: "tabpilot:live" as const, action: "set_standby" as const, locale: "en" as const },
      { type: "tabpilot:live" as const, action: "ping" as const },
    ]) {
      let settled: { ok: boolean; err?: unknown } | null = null;
      const p = adapter.sendLiveMessage(41, msg).then(
        () => {
          settled = { ok: true };
        },
        (err) => {
          settled = { ok: false, err };
        },
      );
      await vi.advanceTimersByTimeAsync(3_500);
      await p.catch(() => {});
      expect(settled).toMatchObject({ ok: false });
    }
  });
});
