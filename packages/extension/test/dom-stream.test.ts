import { JSDOM } from "jsdom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { computeSnapshotFingerprint, createDomStream } from "../lib/dom-stream.js";

function makeSnapshot(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    untrustedPageData: true,
    revision: 1,
    documentId: "doc-1",
    url: "https://example.com/",
    title: "Example",
    elementCount: 1,
    elements: [{ ref: "e1", role: "button", name: "Submit" }],
    text: "Hello world",
    ...overrides,
  };
}

describe("computeSnapshotFingerprint", () => {
  it("ignores non-structural metadata like revision and documentId", () => {
    const a = makeSnapshot({ revision: 1, documentId: "doc-1" });
    const b = makeSnapshot({ revision: 99, documentId: "doc-2" });
    expect(computeSnapshotFingerprint(a)).toBe(computeSnapshotFingerprint(b));
  });

  it("changes when url, loading, elementCount, element fields, or text change", () => {
    const base = computeSnapshotFingerprint(makeSnapshot());
    expect(computeSnapshotFingerprint(makeSnapshot({ url: "https://example.com/next" }))).not.toBe(base);
    expect(computeSnapshotFingerprint(makeSnapshot({ loading: true }))).not.toBe(base);
    expect(computeSnapshotFingerprint(makeSnapshot({ elementCount: 2 }))).not.toBe(base);
    expect(
      computeSnapshotFingerprint(makeSnapshot({ elements: [{ ref: "e1", role: "button", name: "Save" }] })),
    ).not.toBe(base);
    expect(
      computeSnapshotFingerprint(
        makeSnapshot({ elements: [{ ref: "e1", role: "textbox", name: "Submit", value: "abc" }] }),
      ),
    ).not.toBe(base);
    expect(
      computeSnapshotFingerprint(
        makeSnapshot({ elements: [{ ref: "e1", role: "checkbox", name: "Submit", checked: true }] }),
      ),
    ).not.toBe(base);
    expect(
      computeSnapshotFingerprint(
        makeSnapshot({ elements: [{ ref: "e1", role: "button", name: "Submit", disabled: true }] }),
      ),
    ).not.toBe(base);
    expect(computeSnapshotFingerprint(makeSnapshot({ text: "Updated text" }))).not.toBe(base);
  });
});

describe("createDomStream", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("pushes an initial snapshot immediately on start() and drops unchanged pushes via ChangeGate (S5)", () => {
    const dom = new JSDOM("<!doctype html><html><body><button>Go</button></body></html>", {
      url: "https://example.com/",
    });
    const pushed: Array<Record<string, unknown>> = [];
    let rev = 0;
    const stream = createDomStream(
      dom.window.document,
      () => makeSnapshot({ revision: ++rev }),
      (snap) => pushed.push(snap),
    );

    stream.start();
    expect(pushed).toHaveLength(1);
    expect(pushed[0]).toMatchObject({ revision: 1 });

    // Calling pushNow() with identical structural state (only revision bumped) sends 0 pushes.
    stream.pushNow();
    expect(pushed).toHaveLength(1);

    stream.stop();
  });

  it("coalesces rapid DOM mutation bursts with debounce and flushes by maxWait ceiling", async () => {
    const dom = new JSDOM("<!doctype html><html><body><div id='app'>v0</div></body></html>", {
      url: "https://example.com/",
    });
    const doc = dom.window.document;
    const app = doc.getElementById("app")!;
    const pushed: Array<Record<string, unknown>> = [];

    const stream = createDomStream(
      doc,
      () => makeSnapshot({ text: app.textContent ?? "" }),
      (snap) => pushed.push(snap),
      { debounceMs: 80, maxWaitMs: 250 },
    );

    stream.start();
    expect(pushed).toHaveLength(1);
    expect(pushed[0]!.text).toBe("v0");

    // Burst of mutations every 50ms: debounce (80ms) keeps resetting, so nothing flushes before maxWait (250ms).
    for (let i = 1; i <= 5; i++) {
      app.textContent = `v${i}`;
      await Promise.resolve(); // allow MutationObserver microtask delivery
      vi.advanceTimersByTime(50);
    }

    // By 250ms, maxWait ceiling must have flushed once with the latest state.
    expect(pushed).toHaveLength(2);
    expect(pushed[1]!.text).toBe("v5");

    // Quiet after last mutation: no duplicate push when debounce settles with same fingerprint.
    vi.advanceTimersByTime(200);
    expect(pushed).toHaveLength(2);

    stream.stop();
  });

  it("flushes after debounceMs when mutations stop", async () => {
    const dom = new JSDOM("<!doctype html><html><body><div id='app'>initial</div></body></html>", {
      url: "https://example.com/",
    });
    const doc = dom.window.document;
    const app = doc.getElementById("app")!;
    const pushed: Array<Record<string, unknown>> = [];

    const stream = createDomStream(
      doc,
      () => makeSnapshot({ text: app.textContent ?? "" }),
      (snap) => pushed.push(snap),
      { debounceMs: 80, maxWaitMs: 250 },
    );

    stream.start();
    expect(pushed).toHaveLength(1);

    app.textContent = "changed";
    await Promise.resolve();
    vi.advanceTimersByTime(79);
    expect(pushed).toHaveLength(1);

    vi.advanceTimersByTime(1);
    expect(pushed).toHaveLength(2);
    expect(pushed[1]!.text).toBe("changed");

    stream.stop();
  });

  it("ignores mutations inside TabPilot's own overlay (both ignoreRootId and data-tabpilot-ui) (S5)", async () => {
    const dom = new JSDOM(
      "<!doctype html><html><body><div id='app'>page</div><div id='tabpilot-live-overlay'><span>pill</span></div><div data-tabpilot-ui='true'><span id='ui-dot'>idle</span></div></body></html>",
      { url: "https://example.com/" },
    );
    const doc = dom.window.document;
    const capture = vi.fn(() => makeSnapshot({ text: `capture-${capture.mock.calls.length}` }));
    const pushed: Array<Record<string, unknown>> = [];

    const stream = createDomStream(doc, capture, (snap) => pushed.push(snap), {
      debounceMs: 80,
      maxWaitMs: 250,
    });

    stream.start();
    expect(capture).toHaveBeenCalledTimes(1);
    expect(pushed).toHaveLength(1);

    // Mutate inside #tabpilot-live-overlay
    const byId = doc.getElementById("tabpilot-live-overlay")!;
    byId.setAttribute("class", "active");
    byId.firstElementChild!.textContent = "working";

    // Mutate inside [data-tabpilot-ui="true"]
    const byAttr = doc.getElementById("ui-dot")!;
    byAttr.textContent = "active";
    byAttr.setAttribute("style", "opacity: 0.5");

    // Append a new [data-tabpilot-ui="true"] node directly to body
    const extraUi = doc.createElement("div");
    extraUi.setAttribute("data-tabpilot-ui", "true");
    doc.body.appendChild(extraUi);

    await Promise.resolve();
    vi.advanceTimersByTime(300);

    // Zero additional captures or pushes for overlay-only mutations.
    expect(capture).toHaveBeenCalledTimes(1);
    expect(pushed).toHaveLength(1);

    // Mutating real page content still triggers a push.
    doc.getElementById("app")!.textContent = "real change";
    await Promise.resolve();
    vi.advanceTimersByTime(80);
    expect(capture).toHaveBeenCalledTimes(2);
    expect(pushed).toHaveLength(2);

    stream.stop();
  });

  it("reacts to input, change, hashchange, popstate, and load events", () => {
    const dom = new JSDOM("<!doctype html><html><body><input id='q' value='' /></body></html>", {
      url: "https://example.com/",
    });
    const doc = dom.window.document;
    const win = dom.window;
    const input = doc.getElementById("q") as HTMLInputElement;
    const pushed: Array<Record<string, unknown>> = [];
    let currentUrl = "https://example.com/";

    const stream = createDomStream(
      doc,
      () =>
        makeSnapshot({
          url: currentUrl,
          elements: [{ ref: "e1", role: "textbox", name: "q", value: input.value }],
        }),
      (snap) => pushed.push(snap),
      { debounceMs: 50, maxWaitMs: 200 },
    );

    stream.start();
    expect(pushed).toHaveLength(1);

    input.value = "hello";
    input.dispatchEvent(new win.Event("input", { bubbles: true }));
    vi.advanceTimersByTime(50);
    expect(pushed).toHaveLength(2);

    input.value = "hello world";
    input.dispatchEvent(new win.Event("change", { bubbles: true }));
    vi.advanceTimersByTime(50);
    expect(pushed).toHaveLength(3);

    currentUrl = "https://example.com/#section";
    win.dispatchEvent(new win.Event("hashchange"));
    vi.advanceTimersByTime(50);
    expect(pushed).toHaveLength(4);

    currentUrl = "https://example.com/page2";
    win.dispatchEvent(new win.Event("popstate"));
    vi.advanceTimersByTime(50);
    expect(pushed).toHaveLength(5);

    currentUrl = "https://example.com/page3";
    win.dispatchEvent(new win.Event("load"));
    vi.advanceTimersByTime(50);
    expect(pushed).toHaveLength(6);

    stream.stop();
  });

  it("stop() disconnects observer, removes listeners, and clears pending timers", async () => {
    const dom = new JSDOM("<!doctype html><html><body><input id='q' value='' /><div id='app'>a</div></body></html>", {
      url: "https://example.com/",
    });
    const doc = dom.window.document;
    const win = dom.window;
    const input = doc.getElementById("q") as HTMLInputElement;
    const app = doc.getElementById("app")!;
    const pushed: Array<Record<string, unknown>> = [];

    const stream = createDomStream(
      doc,
      () => makeSnapshot({ text: `${app.textContent}:${input.value}` }),
      (snap) => pushed.push(snap),
      { debounceMs: 80, maxWaitMs: 250 },
    );

    stream.start();
    expect(pushed).toHaveLength(1);

    // Schedule a pending flush, then stop before it fires.
    app.textContent = "pending";
    await Promise.resolve();
    stream.stop();
    vi.advanceTimersByTime(500);
    expect(pushed).toHaveLength(1);

    // Further DOM mutations and window/document events after stop() do nothing.
    app.textContent = "after-stop";
    input.value = "typed";
    input.dispatchEvent(new win.Event("input", { bubbles: true }));
    win.dispatchEvent(new win.Event("hashchange"));
    await Promise.resolve();
    vi.advanceTimersByTime(500);
    expect(pushed).toHaveLength(1);
  });
});
