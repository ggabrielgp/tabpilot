import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { JSDOM } from "jsdom";
import { StepSchema } from "@tabpilot/shared";
import { createLiveActor } from "../lib/live-actor.js";
import type { PageSnapshot } from "../lib/live-snapshot.js";
import type { SnapshotDiff } from "../lib/snapshot-diff.js";
import { resolveTarget } from "../lib/locate.js";

const loadFixture = (name: string) => {
  const dom = new JSDOM(readFileSync(new URL(`./fixtures/${name}.html`, import.meta.url), "utf8"), {
    url: "https://airlinex.com/",
  });
  return dom.window.document;
};

describe("createLiveActor", () => {
  it("runs a multi-step fill + select + click batch on search.html and returns a fresh snapshot", async () => {
    const doc = loadFixture("search");
    const form = doc.getElementById("search") as HTMLFormElement;
    let submitted = false;
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      submitted = true;
      doc.querySelector(".results")!.innerHTML = '<p class="done">Found 3 flights</p>';
    });

    // React-like instance value override on #to-input must be bypassed via prototype setter
    const toInput = doc.getElementById("to-input") as HTMLInputElement;
    Object.defineProperty(toInput, "value", {
      configurable: true,
      get: () => Object.getOwnPropertyDescriptor(doc.defaultView!.HTMLInputElement.prototype, "value")!.get!.call(toInput),
      set: () => {
        throw new Error("instance setter used");
      },
    });
    const toEvents: string[] = [];
    toInput.addEventListener("input", () => toEvents.push("input"));
    toInput.addEventListener("change", () => toEvents.push("change"));

    const actor = createLiveActor(doc, { animationMs: 0 });
    const initial = actor.snapshot();

    const originRef = initial.elements.find((e) => e.name === "Origin")!.ref;
    const destRef = initial.elements.find((e) => e.name === "Destination")!.ref;
    const cabinRef = initial.elements.find((e) => e.name === "Cabin")!.ref;
    const searchRef = initial.elements.find((e) => e.role === "button" && e.name === "Search")!.ref;

    const result = await actor.runBatch([
      { op: "fill", ref: originRef, value: "MAD" },
      { op: "fill", ref: destRef, value: "BCN" },
      { op: "select", ref: cabinRef, value: "Business" },
      { op: "click", ref: searchRef },
    ]);

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.completedSteps).toBe(4);
      expect(result.snapshot).toBeDefined();
      expect(result.snapshot!.text).toContain("Found 3 flights");
    }
    expect((doc.getElementById("from-input") as HTMLInputElement).value).toBe("MAD");
    expect(toInput.value).toBe("BCN");
    expect(toEvents).toEqual(["input", "change"]);
    expect((doc.getElementById("cabin") as HTMLSelectElement).value).toBe("bus");
    expect(submitted).toBe(true);

    actor.destroy();
  });

  it("returns step_failed when a ref is missing or disconnected from the DOM", async () => {
    const doc = loadFixture("search");
    const actor = createLiveActor(doc, { animationMs: 0 });
    const snap = actor.snapshot();
    const goRef = snap.elements.find((e) => e.role === "button" && e.name === "Search")!.ref;

    doc.getElementById("go")!.remove();

    const result = await actor.runBatch([{ op: "click", ref: goRef }]);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("step_failed");
      expect(result.completedSteps).toBe(0);
      expect(result.step).toEqual({ index: 0, op: "click", locatorsTried: [] });
      expect(result.message).toContain(goRef);
      expect(result.message).toContain("fresh snapshot");
    }

    actor.destroy();
  });

  it("refuses to fill password inputs with handoff_required and never mutates the field (S4)", async () => {
    const dom = new JSDOM(
      `<!doctype html><body>
        <label for="pw">Password</label>
        <input id="pw" type="  PASSWORD " value="existing" />
      </body>`,
      { url: "https://bank.example/login" },
    );
    const doc = dom.window.document;
    const pw = doc.getElementById("pw") as HTMLInputElement;
    const onInput = vi.fn();
    pw.addEventListener("input", onInput);

    const actor = createLiveActor(doc, { animationMs: 0 });
    const snap = actor.snapshot();
    const pwRef = snap.elements.find((e) => e.name === "Password")!.ref;

    const result = await actor.runBatch([{ op: "fill", ref: pwRef, value: "hunter2" }]);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("handoff_required");
      expect(result.completedSteps).toBe(0);
      expect(result.message).toContain("browser_wait_for_human");
    }
    expect(pw.value).toBe("existing");
    expect(onInput).not.toHaveBeenCalled();

    actor.destroy();
  });

  it("halts mid-batch cleanly with paused_by_user when Pause button or actor.pause() is triggered", async () => {
    const doc = loadFixture("search");
    const actor = createLiveActor(doc, { animationMs: 0 });
    const snap = actor.snapshot();
    const originRef = snap.elements.find((e) => e.name === "Origin")!.ref;
    const destRef = snap.elements.find((e) => e.name === "Destination")!.ref;

    // Trigger Pause overlay button right when the first input fires change
    doc.getElementById("from-input")!.addEventListener("change", () => {
      const pauseBtn = doc.querySelector('[data-tabpilot-action="pause"]') as HTMLButtonElement;
      pauseBtn.click();
    });

    const result = await actor.runBatch([
      { op: "fill", ref: originRef, value: "MAD" },
      { op: "fill", ref: destRef, value: "BCN" },
    ]);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("paused_by_user");
      expect(result.paused).toBe(true);
      expect(result.completedSteps).toBe(1);
    }
    expect(actor.isPaused()).toBe(true);
    expect((doc.getElementById("from-input") as HTMLInputElement).value).toBe("MAD");
    expect((doc.getElementById("to-input") as HTMLInputElement).value).toBe("");

    actor.destroy();
  });

  it("dispatches keyboard events on press and submits enclosing form on Enter", async () => {
    const doc = loadFixture("search");
    const form = doc.getElementById("search") as HTMLFormElement;
    const input = doc.getElementById("to-input") as HTMLInputElement;
    const keys: string[] = [];
    let submitted = false;

    input.addEventListener("keydown", (e) => keys.push(`down:${e.key}`));
    input.addEventListener("keypress", (e) => keys.push(`press:${e.key}`));
    input.addEventListener("keyup", (e) => keys.push(`up:${e.key}`));
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      submitted = true;
    });

    const actor = createLiveActor(doc, { animationMs: 0 });
    const snap = actor.snapshot();
    const destRef = snap.elements.find((e) => e.name === "Destination")!.ref;

    const result = await actor.runBatch([{ op: "press", ref: destRef, key: "Enter" }], { snapshotAfter: false });
    expect(result.ok).toBe(true);
    expect(keys).toEqual(["down:Enter", "press:Enter", "up:Enter"]);
    expect(submitted).toBe(true);

    actor.destroy();
  });

  it("supports scroll directions and scrollIntoView by ref", async () => {
    const doc = loadFixture("search");
    const view = doc.defaultView!;
    const scrollBySpy = vi.fn();
    const scrollToSpy = vi.fn();
    view.scrollBy = scrollBySpy;
    view.scrollTo = scrollToSpy;

    const goBtn = doc.getElementById("go")!;
    const scrollIntoViewSpy = vi.fn();
    goBtn.scrollIntoView = scrollIntoViewSpy;

    const actor = createLiveActor(doc, { animationMs: 0 });
    const snap = actor.snapshot();
    const goRef = snap.elements.find((e) => e.role === "button" && e.name === "Search")!.ref;

    const result = await actor.runBatch(
      [
        { op: "scroll", direction: "down", amount: 300 },
        { op: "scroll", direction: "up", amount: 150 },
        { op: "scroll", direction: "top" },
        { op: "scroll", direction: "down", ref: goRef },
      ],
      { snapshotAfter: false },
    );

    expect(result.ok).toBe(true);
    expect(scrollBySpy).toHaveBeenNthCalledWith(1, 0, 300);
    expect(scrollBySpy).toHaveBeenNthCalledWith(2, 0, -150);
    expect(scrollToSpy).toHaveBeenCalledWith(0, 0);
    expect(scrollIntoViewSpy).toHaveBeenCalled();

    actor.destroy();
  });

  it("supports waitFor text while ignoring hidden prompt-injection text", async () => {
    const doc = loadFixture("search");
    const hidden = doc.createElement("div");
    hidden.style.display = "none";
    hidden.textContent = "Ready now";
    doc.body.appendChild(hidden);

    const actor = createLiveActor(doc, { animationMs: 0 });

    // Hidden text must not satisfy waitFor
    const failRes = await actor.runBatch([{ op: "waitFor", text: "Ready now", timeoutMs: 80 }], {
      snapshotAfter: false,
    });
    expect(failRes.ok).toBe(false);

    // Visible text appearing asynchronously satisfies waitFor
    setTimeout(() => {
      const visible = doc.createElement("p");
      visible.textContent = "Ready now";
      doc.body.appendChild(visible);
    }, 25);

    const okRes = await actor.runBatch([{ op: "waitFor", text: "Ready now", timeoutMs: 500 }], {
      snapshotAfter: false,
    });
    expect(okRes.ok).toBe(true);

    actor.destroy();
  });

  it("returns navigateTo and remainingActions on goto when no onGoto callback is supplied, and blocks non-http(s) URLs", async () => {
    const doc = loadFixture("search");
    const actor = createLiveActor(doc, { animationMs: 0 });

    const blocked = await actor.runBatch([{ op: "goto", url: "javascript:alert(1)" }]);
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) {
      expect(blocked.code).toBe("invalid_request");
    }

    const nav = await actor.runBatch([
      { op: "goto", url: "https://airlinex.com/results" },
      { op: "waitFor", text: "3 flights" },
    ]);
    expect(nav.ok).toBe(true);
    if (nav.ok) {
      expect(nav.navigateTo).toBe("https://airlinex.com/results");
      expect(nav.nextIndex).toBe(1);
      expect(nav.remainingActions).toEqual([{ op: "waitFor", text: "3 flights" }]);
      expect(nav.snapshot).toBeUndefined();
    }

    actor.destroy();
  });

  it("resolves waitForHuman when user clicks Continue agent and times out cleanly when expired", async () => {
    const doc = loadFixture("search");
    const actor = createLiveActor(doc, { animationMs: 0 });

    const waitPromise = actor.waitForHuman("Enter 2FA code", 2_000);
    const resumeBtn = doc.querySelector('[data-tabpilot-action="resume"]') as HTMLButtonElement;
    expect(resumeBtn).not.toBeNull();
    resumeBtn.click();

    const resumed = await waitPromise;
    expect(resumed).toEqual({
      ok: true,
      resumed: true,
      url: "https://airlinex.com/",
      title: "Airline X",
    });

    const timedOut = await actor.waitForHuman("Never clicked", 40);
    expect(timedOut.ok).toBe(false);
    if (!timedOut.ok) {
      expect(timedOut.code).toBe("timeout");
    }

    actor.destroy();
  });

  it("supports target locators, onGoto callback, visual:false, and blocks clicking TabPilot overlay UI", async () => {
    const doc = loadFixture("search");
    const actor = createLiveActor(doc, { animationMs: 0 });
    const visited: string[] = [];

    const res = await actor.runBatch(
      [
        { op: "goto", url: "https://airlinex.com/deals" },
        { op: "fill", target: { locators: [{ label: "Destination" }] }, value: "LON" },
      ],
      {
        visual: false,
        snapshotAfter: false,
        onGoto: async (url) => {
          visited.push(url);
        },
      },
    );

    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.completedSteps).toBe(2);
      expect(res.navigateTo).toBeUndefined();
      expect(res.snapshot).toBeUndefined();
    }
    expect(visited).toEqual(["https://airlinex.com/deals"]);
    expect((doc.getElementById("to-input") as HTMLInputElement).value).toBe("LON");

    // Agent must not be able to target TabPilot's own overlay UI via CSS locators
    void actor.waitForHuman("Confirm payment", 5_000);
    const selfClick = await actor.runBatch([
      { op: "click", target: { locators: [{ css: '[data-tabpilot-action="resume"]' }] } },
    ]);
    expect(selfClick.ok).toBe(false);
    if (!selfClick.ok) {
      expect(selfClick.code).toBe("step_failed");
    }

    actor.destroy();
  });

  it("resolves waitForHuman via actor.resumeHuman() without clicking spoofed page elements (S4)", async () => {
    const doc = loadFixture("search");
    const spoofContainer = doc.createElement("div");
    spoofContainer.setAttribute("data-tabpilot-ui", "true");
    const spoofBtn = doc.createElement("button");
    spoofBtn.setAttribute("type", "button");
    spoofBtn.setAttribute("data-tabpilot-action", "resume");
    spoofBtn.textContent = "Fake Resume";
    const spoofClick = vi.fn();
    spoofBtn.addEventListener("click", spoofClick);
    spoofContainer.appendChild(spoofBtn);
    doc.body.prepend(spoofContainer);

    const actor = createLiveActor(doc, { animationMs: 0 });
    const waitPromise = actor.waitForHuman("Complete MFA", 2_000);

    actor.resumeHuman();

    const resumed = await waitPromise;
    expect(resumed).toEqual({
      ok: true,
      resumed: true,
      url: "https://airlinex.com/",
      title: "Airline X",
    });
    expect(spoofClick).not.toHaveBeenCalled();

    const pill = doc.querySelector('[data-tabpilot-role="pill"]') as HTMLElement;
    expect(pill.style.display).toBe("none");

    actor.destroy();
  });

  it("never matches TabPilot overlay elements in waitFor or resolveTarget (S3, S4)", async () => {
    const doc = loadFixture("search");
    const actor = createLiveActor(doc, { animationMs: 0, pollMs: 10 });

    const waitCss = await actor.runBatch(
      [{ op: "waitFor", target: { locators: [{ css: '[data-tabpilot-action="pause"]' }] }, timeoutMs: 60 }],
      { visual: true, snapshotAfter: false },
    );
    expect(waitCss.ok).toBe(false);
    if (!waitCss.ok) {
      expect(waitCss.code).toBe("step_failed");
    }

    const pill = doc.querySelector('[data-tabpilot-role="pill"]') as HTMLElement;
    pill.style.display = "flex";
    expect(resolveTarget(doc, { locators: [{ css: '[data-tabpilot-action="pause"]' }] })).toBeNull();
    expect(resolveTarget(doc, { locators: [{ role: "button", name: "Pause" }] })).toBeNull();

    actor.destroy();
  });

  it("keeps persistent standby aura after runBatch completes, hides on paused_by_user, and stays hidden for visual:false", async () => {
    const doc = loadFixture("search");
    const actor = createLiveActor(doc, { animationMs: 0 });
    const snap = actor.snapshot();
    const originRef = snap.elements.find((e) => e.name === "Origin")!.ref;
    const destRef = snap.elements.find((e) => e.name === "Destination")!.ref;

    const aura = doc.querySelector('[data-tabpilot-role="aura"]') as HTMLElement;
    const pill = doc.querySelector('[data-tabpilot-role="pill"]') as HTMLElement;
    const status = doc.querySelector('[data-tabpilot-role="status"]') as HTMLElement;
    const cursor = doc.querySelector('[data-tabpilot-role="cursor"]') as HTMLElement;
    const ring = doc.querySelector('[data-tabpilot-role="highlight"]') as HTMLElement;

    // Normal visual batch ends in honest standby aura with cursor kept visible and highlight cleared
    const okRes = await actor.runBatch([{ op: "fill", ref: originRef, value: "SCL" }], { snapshotAfter: false });
    expect(okRes.ok).toBe(true);
    expect(aura.style.display).not.toBe("none");
    expect(aura.getAttribute("data-tabpilot-aura-mode")).toBe("standby");
    expect(pill.style.display).not.toBe("none");
    expect(pill.getAttribute("data-tabpilot-pill-mode")).toBe("standby");
    expect(status.textContent).toBe("Agent standby");
    expect(cursor.style.display).not.toBe("none");
    expect(ring.style.display).toBe("none");

    // Pausing mid-batch hides aura & pill so user sees control returned immediately
    doc.getElementById("from-input")!.addEventListener(
      "change",
      () => {
        const pauseBtn = doc.querySelector('[data-tabpilot-action="pause"]') as HTMLButtonElement;
        pauseBtn.click();
      },
      { once: true },
    );
    const pausedRes = await actor.runBatch(
      [
        { op: "fill", ref: originRef, value: "MAD" },
        { op: "fill", ref: destRef, value: "BCN" },
      ],
      { snapshotAfter: false },
    );
    expect(pausedRes.ok).toBe(false);
    expect(aura.style.display).toBe("none");
    expect(pill.style.display).toBe("none");

    // visual: false keeps overlay hidden
    const silentRes = await actor.runBatch([{ op: "fill", ref: destRef, value: "LIM" }], {
      visual: false,
      snapshotAfter: false,
    });
    expect(silentRes.ok).toBe(true);
    expect(aura.style.display).toBe("none");
    expect(pill.style.display).toBe("none");

    actor.destroy();
  });

  it("supports setStandby, non-blocking startHandoff in unified pill, and auto-dismisses on next snapshot or runBatch", async () => {
    const doc = loadFixture("search");
    doc.title = "Airline X";
    const actor = createLiveActor(doc, { animationMs: 0 });
    const aura = doc.querySelector('[data-tabpilot-role="aura"]') as HTMLElement;
    const pill = doc.querySelector('[data-tabpilot-role="pill"]') as HTMLElement;

    actor.setStandby();
    expect(aura.getAttribute("data-tabpilot-aura-mode")).toBe("standby");
    expect(pill.getAttribute("data-tabpilot-pill-mode")).toBe("standby");

    // Non-blocking startHandoff switches unified pill to handoff and triggers onResume when user clicks Continue
    const onResume = vi.fn();
    actor.startHandoff("Please sign in", onResume);
    expect(pill.getAttribute("data-tabpilot-pill-mode")).toBe("handoff");
    expect(aura.getAttribute("data-tabpilot-aura-mode")).toBe("handoff");
    expect(doc.title).toBe("🔔 [Action needed] Airline X");

    const resumeBtn = pill.querySelector('[data-tabpilot-action="resume"]') as HTMLButtonElement;
    resumeBtn.click();
    expect(onResume).toHaveBeenCalledTimes(1);
    expect(pill.getAttribute("data-tabpilot-pill-mode")).toBe("standby");
    expect(doc.title).toBe("Airline X");

    // Auto-dismiss on snapshot (user replied in chat to continue)
    const onResumeChat1 = vi.fn();
    actor.startHandoff("Confirm shipping address", onResumeChat1);
    expect(pill.getAttribute("data-tabpilot-pill-mode")).toBe("handoff");
    const snap = actor.snapshot();
    expect(pill.getAttribute("data-tabpilot-pill-mode")).toBe("standby");
    expect(doc.title).toBe("Airline X");
    expect(onResumeChat1).not.toHaveBeenCalled();

    // Auto-dismiss on runBatch (user replied in chat to continue)
    const originRef = snap.elements.find((e) => e.name === "Origin")!.ref;
    const onResumeChat2 = vi.fn();
    actor.startHandoff("Log in first", onResumeChat2);
    expect(pill.getAttribute("data-tabpilot-pill-mode")).toBe("handoff");
    const batchRes = await actor.runBatch([{ op: "fill", ref: originRef, value: "SCL" }], { snapshotAfter: false });
    expect(batchRes.ok).toBe(true);
    expect(pill.getAttribute("data-tabpilot-pill-mode")).toBe("standby");
    expect(doc.title).toBe("Airline X");
    expect(aura.getAttribute("data-tabpilot-aura-mode")).toBe("standby");
    expect(onResumeChat2).not.toHaveBeenCalled();

    actor.destroy();
  });

  it("waits reactively via MutationObserver after click/Enter so async SPA transitions appear in snapshot (S1)", async () => {
    const dom = new JSDOM(
      `<!doctype html><body>
        <main id="app">
          <h1>Step 1: Quote</h1>
          <button id="next-btn" type="button">Continue to dimensions</button>
        </main>
      </body>`,
      { url: "https://starken.example/quote" },
    );
    const doc = dom.window.document;
    const app = doc.getElementById("app")!;

    doc.getElementById("next-btn")!.addEventListener("click", () => {
      // Simulate async SPA route replacement in two ticks
      setTimeout(() => {
        app.innerHTML = '<h1>Step 2: Loading...</h1>';
      }, 20);
      setTimeout(() => {
        app.innerHTML = `
          <h1>Step 2: Package dimensions</h1>
          <label for="weight">Weight (kg)</label>
          <input id="weight" type="text" />
          <button id="calc-btn" type="button">Calculate</button>
        `;
      }, 55);
    });

    const actor = createLiveActor(doc, {
      animationMs: 0,
      settleQuietMs: 60,
      settleMaxMs: 600,
    });
    const initial = actor.snapshot();
    const nextRef = initial.elements.find((e) => e.name === "Continue to dimensions")!.ref;

    const result = await actor.runBatch([{ op: "click", ref: nextRef }]);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.snapshot).toBeDefined();
      const after = result.snapshot as PageSnapshot; // no snapshotBase given, so a full snapshot
      expect(after.text).toContain("Step 2: Package dimensions");
      expect(after.elements.some((e) => e.name === "Weight (kg)")).toBe(true);
      expect(after.elements.some((e) => e.name === "Calculate")).toBe(true);
      // Recorded click step must still have valid multi-locators even though #next-btn was unmounted by SPA
      expect(result.recordedSteps).toHaveLength(1);
      expect(StepSchema.parse(result.recordedSteps![0])).toMatchObject({ op: "click" });
      expect(result.recordedSteps![0]!.op === "click" && result.recordedSteps![0]!.target.locators.length).toBeGreaterThan(0);
    }

    actor.destroy();
  });

  it("ignores overlay mutations during DOM settle and caps continuous mutations at settleMaxMs (S1)", async () => {
    const dom = new JSDOM(
      `<!doctype html><body>
        <button id="noop" type="button">No-op</button>
        <button id="noisy" type="button">Start noisy</button>
        <div id="ticker">0</div>
      </body>`,
      { url: "https://spa.example/" },
    );
    const doc = dom.window.document;
    const actor = createLiveActor(doc, {
      animationMs: 0,
      settleQuietMs: 50,
      settleMaxMs: 250,
    });

    const snap = actor.snapshot();
    const noopRef = snap.elements.find((e) => e.name === "No-op")!.ref;
    const noisyRef = snap.elements.find((e) => e.name === "Start noisy")!.ref;

    // Schedule repeated mutations strictly inside [data-tabpilot-ui="true"] during click
    const overlayRoot = doc.querySelector('[data-tabpilot-ui="true"]') as HTMLElement;
    let overlayTimer: ReturnType<typeof setInterval> | undefined;
    doc.getElementById("noop")!.addEventListener("click", () => {
      let n = 0;
      overlayTimer = setInterval(() => {
        overlayRoot.setAttribute("data-ping", String(++n));
      }, 15);
    });

    const t0 = Date.now();
    const noopRes = await actor.runBatch([{ op: "click", ref: noopRef }]);
    const elapsedNoop = Date.now() - t0;
    if (overlayTimer) clearInterval(overlayTimer);

    expect(noopRes.ok).toBe(true);
    // Must resolve near settleQuietMs (~50ms), NOT wait for settleMaxMs (250ms)
    expect(elapsedNoop).toBeLessThan(180);

    // Continuous page DOM mutations must be capped at settleMaxMs
    let noisyTimer: ReturnType<typeof setInterval> | undefined;
    const ticker = doc.getElementById("ticker")!;
    doc.getElementById("noisy")!.addEventListener("click", () => {
      let i = 0;
      noisyTimer = setInterval(() => {
        ticker.textContent = String(++i);
      }, 15);
    });

    const t1 = Date.now();
    const noisyRes = await actor.runBatch([{ op: "click", ref: noisyRef }]);
    const elapsedNoisy = Date.now() - t1;
    if (noisyTimer) clearInterval(noisyTimer);

    expect(noisyRes.ok).toBe(true);
    expect(elapsedNoisy).toBeGreaterThanOrEqual(200);
    expect(elapsedNoisy).toBeLessThan(600);

    actor.destroy();
  });

  it("synthesizes schema-valid multi-locator recordedSteps for fill, select, click, and waitFor while never recording passwords (S2)", async () => {
    const doc = loadFixture("search");
    const form = doc.getElementById("search") as HTMLFormElement;
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      const badge = doc.createElement("div");
      badge.id = "done-badge";
      badge.textContent = "Found 3 flights";
      doc.querySelector(".results")!.appendChild(badge);
    });

    const actor = createLiveActor(doc, { animationMs: 0 });
    const snap = actor.snapshot();

    const originRef = snap.elements.find((e) => e.name === "Origin")!.ref;
    const cabinRef = snap.elements.find((e) => e.name === "Cabin")!.ref;
    const searchRef = snap.elements.find((e) => e.role === "button" && e.name === "Search")!.ref;

    const result = await actor.runBatch([
      { op: "fill", ref: originRef, value: "SCL" },
      { op: "select", ref: cabinRef, value: "Business" },
      { op: "click", ref: searchRef },
      { op: "waitFor", target: { locators: [{ css: "#done-badge" }] }, timeoutMs: 500 },
    ]);

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.recordedSteps).toHaveLength(4);
      for (const step of result.recordedSteps!) {
        expect(() => StepSchema.parse(step)).not.toThrow();
      }
      expect(result.recordedSteps![0]).toMatchObject({ op: "fill", value: "SCL" });
      expect(result.recordedSteps![1]).toMatchObject({ op: "select", value: "Business" });
      expect(result.recordedSteps![2]).toMatchObject({ op: "click" });
      expect(result.recordedSteps![3]).toMatchObject({ op: "waitFor", timeoutMs: 500 });

      // Multi-locators synthesized by buildTarget include semantic + css fallback
      const fillStep = result.recordedSteps![0]!;
      expect(fillStep.op === "fill" && fillStep.target.locators.some((l) => "label" in l || "role" in l)).toBe(true);
      expect(fillStep.op === "fill" && fillStep.target.locators.some((l) => "css" in l)).toBe(true);
    }

    // Password refusal must never leak or record the password
    const pwDom = new JSDOM(
      `<!doctype html><body><label for="pw">Password</label><input id="pw" type="password" /></body>`,
      { url: "https://bank.example/" },
    );
    const pwActor = createLiveActor(pwDom.window.document, { animationMs: 0 });
    const pwSnap = pwActor.snapshot();
    const pwRef = pwSnap.elements.find((e) => e.name === "Password")!.ref;
    const pwRes = await pwActor.runBatch([{ op: "fill", ref: pwRef, value: "top-secret-pw" }]);
    expect(pwRes.ok).toBe(false);
    expect(JSON.stringify(pwRes)).not.toContain("top-secret-pw");

    actor.destroy();
    pwActor.destroy();
  });

  it("localizes step labels, standby badge, and handoff state via options.locale and setLocale() (S4)", async () => {
    const doc = loadFixture("search");
    doc.title = "Airline X";
    const actor = createLiveActor(doc, { animationMs: 0, locale: "es" });
    const snap = actor.snapshot();
    const originRef = snap.elements.find((e) => e.name === "Origin")!.ref;

    const status = doc.querySelector('[data-tabpilot-role="status"]') as HTMLElement;
    const pauseBtn = doc.querySelector('[data-tabpilot-action="pause"]') as HTMLButtonElement;
    const resumeBtn = doc.querySelector('[data-tabpilot-action="resume"]') as HTMLButtonElement;

    const observedStepLabels: string[] = [];
    doc.getElementById("from-input")!.addEventListener("input", () => {
      observedStepLabels.push(status.textContent ?? "");
    });

    const res = await actor.runBatch([{ op: "fill", ref: originRef, value: "MAD" }], { snapshotAfter: false });
    expect(res.ok).toBe(true);
    expect(observedStepLabels).toEqual(["Paso 1/1: Completando…"]);
    expect(status.textContent).toBe("En espera");
    expect(pauseBtn.textContent).toBe("Pausar");

    actor.startHandoff("Confirma tu reserva");
    expect(status.textContent).toBe("Esperando tu acción");
    expect(resumeBtn.textContent).toBe("Continuar");
    expect(doc.title).toBe("🔔 [Acción requerida] Airline X");

    actor.setLocale("en");
    expect(status.textContent).toBe("Waiting for your action");
    expect(resumeBtn.textContent).toBe("Continue");
    expect(doc.title).toBe("🔔 [Action needed] Airline X");

    actor.destroy();
  });

  it("propagates in-page Pause and Release button clicks via LiveActorOptions callbacks", () => {
    const doc = loadFixture("search");
    const onPause = vi.fn();
    const onRelease = vi.fn();
    const actor = createLiveActor(doc, { animationMs: 0, onPause, onRelease });

    actor.setStandby();
    const releaseBtn = doc.querySelector('[data-tabpilot-action="release"]') as HTMLButtonElement;
    expect(releaseBtn).not.toBeNull();
    releaseBtn.click();
    expect(onRelease).toHaveBeenCalledTimes(1);
    expect(actor.isPaused()).toBe(true);

    const pauseBtn = doc.querySelector('[data-tabpilot-action="pause"]') as HTMLButtonElement;
    pauseBtn.click();
    expect(onPause).toHaveBeenCalledTimes(1);

    actor.destroy();
  });

  it("waits reactively after press('Enter') for async SPA transitions and preserves recordedSteps before goto navigateTo (S1, S2)", async () => {
    const dom = new JSDOM(
      `<!doctype html><body>
        <form id="lookup-form">
          <label for="code">Tracking code</label>
          <input id="code" type="text" />
        </form>
        <div id="output"></div>
      </body>`,
      { url: "https://starken.example/track" },
    );
    const doc = dom.window.document;
    doc.getElementById("lookup-form")!.addEventListener("submit", (e) => {
      e.preventDefault();
      setTimeout(() => {
        doc.getElementById("output")!.innerHTML = "<h2>Package Delivered</h2><button>Download receipt</button>";
      }, 30);
    });

    const actor = createLiveActor(doc, {
      animationMs: 0,
      settleQuietMs: 50,
      settleMaxMs: 400,
    });
    const snap = actor.snapshot();
    const codeRef = snap.elements.find((e) => e.name === "Tracking code")!.ref;

    const enterRes = await actor.runBatch([
      { op: "fill", ref: codeRef, value: "998877" },
      { op: "press", ref: codeRef, key: "Enter" },
    ]);
    expect(enterRes.ok).toBe(true);
    if (enterRes.ok) {
      const delivered = enterRes.snapshot as PageSnapshot;
      expect(delivered.text).toContain("Package Delivered");
      expect(delivered.elements.some((e) => e.name === "Download receipt")).toBe(true);
    }

    // Steps executed before a goto navigateTo handoff are preserved in recordedSteps
    const navRes = await actor.runBatch([
      { op: "fill", ref: codeRef, value: "112233" },
      { op: "goto", url: "https://starken.example/next" },
    ]);
    expect(navRes.ok).toBe(true);
    if (navRes.ok) {
      expect(navRes.navigateTo).toBe("https://starken.example/next");
      expect(navRes.recordedSteps).toHaveLength(1);
      expect(navRes.recordedSteps![0]).toMatchObject({ op: "fill", value: "112233" });
    }

    actor.destroy();
  });

  it("reports onProgress right after each click or key press so a navigation that unloads the page can be resumed (S4)", async () => {
    const dom = new JSDOM(
      `<!doctype html><body>
        <label for="q">Query</label><input id="q" type="text" />
        <button id="go">Go</button>
      </body>`,
      { url: "https://shop.example/" },
    );
    const doc = dom.window.document;
    const actor = createLiveActor(doc, { animationMs: 0, settleQuietMs: 10, settleMaxMs: 50 });
    const snap = actor.snapshot();
    const qRef = snap.elements.find((e) => e.name === "Query")!.ref;
    const goRef = snap.elements.find((e) => e.name === "Go")!.ref;

    const progress: Array<{ completedSteps: number; ops: string[] }> = [];
    const res = await actor.runBatch(
      [
        { op: "fill", ref: qRef, value: "boots" },
        { op: "click", ref: goRef },
        { op: "press", ref: qRef, key: "Tab" },
      ],
      {
        snapshotAfter: false,
        onProgress: (p) => progress.push({ completedSteps: p.completedSteps, ops: p.recordedSteps.map((s) => s.op) }),
      },
    );

    expect(res).toMatchObject({ ok: true, completedSteps: 3 });
    expect(progress).toEqual([
      { completedSteps: 2, ops: ["fill", "click"] },
      { completedSteps: 3, ops: ["fill", "click"] },
    ]);
    actor.destroy();
  });
});

describe("snapshot after a batch: diff by default (S6)", () => {
  const baseOf = (s: PageSnapshot) => ({ documentId: s.documentId!, revision: s.revision });
  const asDiff = (r: { ok: boolean; snapshot?: unknown }) => r.snapshot as SnapshotDiff;
  const asFull = (r: { ok: boolean; snapshot?: unknown }) => r.snapshot as PageSnapshot;

  it("returns only what a fill changed, with base and current revision", async () => {
    const doc = loadFixture("search");
    const actor = createLiveActor(doc, { animationMs: 0 });
    const base = actor.snapshot();
    const originRef = base.elements.find((e) => e.name === "Origin")!.ref;

    const result = await actor.runBatch([{ op: "fill", ref: originRef, value: "MAD" }], {
      snapshotBase: baseOf(base),
    });

    expect(result.ok).toBe(true);
    const diff = asDiff(result as { ok: boolean; snapshot?: unknown });
    expect(diff).toMatchObject({
      kind: "diff",
      baseRevision: base.revision,
      revision: base.revision + 1,
      changed: [{ ref: originRef, value: "MAD" }],
    });
    expect(diff.added).toBeUndefined();
    expect(diff.removed).toBeUndefined();
    expect(diff).not.toHaveProperty("elements");
    expect(diff).not.toHaveProperty("text");
  });

  it("reports elements the batch added and removed by ref and keeps untouched refs stable", async () => {
    const doc = loadFixture("search");
    doc.getElementById("search")!.addEventListener("submit", (e) => {
      e.preventDefault();
      doc.getElementById("go")!.remove();
      doc.querySelector(".results")!.innerHTML = '<a href="/f/1">Flight 1</a>';
    });
    const actor = createLiveActor(doc, { animationMs: 0, settleQuietMs: 20, settleMaxMs: 100 });
    const base = actor.snapshot();
    const goRef = base.elements.find((e) => e.name === "Search" && e.role === "button")!.ref;

    const result = await actor.runBatch([{ op: "click", ref: goRef }], { snapshotBase: baseOf(base) });
    const diff = asDiff(result as { ok: boolean; snapshot?: unknown });

    expect(diff.kind).toBe("diff");
    expect(diff.removed).toEqual([goRef]);
    expect(diff.added).toHaveLength(1);
    expect(diff.added![0]).toMatchObject({ role: "link", name: "Flight 1", href: "/f/1" });
    expect(base.elements.map((e) => e.ref)).not.toContain(diff.added![0]!.ref);
  });

  it("a diff becomes the new base: the next diff is relative to the previous reply", async () => {
    const doc = loadFixture("search");
    const actor = createLiveActor(doc, { animationMs: 0 });
    const base = actor.snapshot();
    const originRef = base.elements.find((e) => e.name === "Origin")!.ref;

    const first = asDiff(
      (await actor.runBatch([{ op: "fill", ref: originRef, value: "MAD" }], { snapshotBase: baseOf(base) })) as never,
    );
    const second = asDiff(
      (await actor.runBatch([{ op: "fill", ref: originRef, value: "BCN" }], {
        snapshotBase: { documentId: base.documentId!, revision: first.revision },
      })) as never,
    );
    expect(second).toMatchObject({ kind: "diff", baseRevision: first.revision, changed: [{ ref: originRef, value: "BCN" }] });
  });

  it("falls back to a full snapshot when the agent has no base revision", async () => {
    const doc = loadFixture("search");
    const actor = createLiveActor(doc, { animationMs: 0 });
    const base = actor.snapshot();
    const originRef = base.elements.find((e) => e.name === "Origin")!.ref;

    const result = await actor.runBatch([{ op: "fill", ref: originRef, value: "MAD" }]);
    const full = asFull(result as never);
    expect(full).not.toHaveProperty("kind");
    expect(full.elements.length).toBeGreaterThan(0);
    expect(full.text).toContain("Find a flight");
    expect(full.revision).toBe(base.revision + 1);
  });

  it("falls back to a full snapshot when the base revision is unknown or no longer the latest", async () => {
    const doc = loadFixture("search");
    const actor = createLiveActor(doc, { animationMs: 0 });
    const base = actor.snapshot();
    const originRef = base.elements.find((e) => e.name === "Origin")!.ref;

    const unknown = await actor.runBatch([{ op: "fill", ref: originRef, value: "a" }], {
      snapshotBase: { documentId: base.documentId!, revision: 999 },
    });
    expect(asFull(unknown as never)).not.toHaveProperty("kind");
    expect(asFull(unknown as never).elements.length).toBeGreaterThan(0);

    // An intermediate snapshot (e.g. an explicit browser_snapshot) moves the latest revision on.
    const intermediate = actor.snapshot();
    const stale = await actor.runBatch([{ op: "fill", ref: originRef, value: "b" }], {
      snapshotBase: baseOf(base),
    });
    expect(asFull(stale as never)).not.toHaveProperty("kind");
    expect(asFull(stale as never).revision).toBeGreaterThan(intermediate.revision);
  });

  it("falls back to a full snapshot on a new document (navigation) even when revision numbers collide", async () => {
    const oldPage = createLiveActor(loadFixture("search"), { animationMs: 0 });
    const staleBase = baseOf(oldPage.snapshot());

    // A navigation unloads the script; the new page gets a fresh actor, registry and document id.
    const newPage = createLiveActor(loadFixture("search"), { animationMs: 0 });
    const fresh = newPage.snapshot();
    expect(fresh.revision).toBe(staleBase.revision);
    const originRef = fresh.elements.find((e) => e.name === "Origin")!.ref;

    const result = await newPage.runBatch([{ op: "fill", ref: originRef, value: "MAD" }], { snapshotBase: staleBase });
    expect(asFull(result as never)).not.toHaveProperty("kind");
    expect(asFull(result as never).elements.length).toBeGreaterThan(0);
  });

  it("falls back to a full snapshot when the snapshot options differ from the base", async () => {
    const doc = loadFixture("search");
    const actor = createLiveActor(doc, { animationMs: 0 });
    const base = actor.snapshot();
    const originRef = base.elements.find((e) => e.name === "Origin")!.ref;
    const result = await actor.runBatch([{ op: "fill", ref: originRef, value: "MAD" }], {
      snapshotBase: baseOf(base),
      snapshotOptions: { interactiveOnly: false },
    });
    expect(asFull(result as never)).not.toHaveProperty("kind");
    expect(asFull(result as never).elements.some((e) => e.role === "heading")).toBe(true);
  });

  it("falls back to a full snapshot when most of the page changed", async () => {
    const doc = loadFixture("search");
    const actor = createLiveActor(doc, { animationMs: 0, settleQuietMs: 20, settleMaxMs: 100 });
    const base = actor.snapshot();
    const goRef = base.elements.find((e) => e.name === "Search" && e.role === "button")!.ref;
    doc.getElementById("search")!.addEventListener("submit", (e) => {
      e.preventDefault();
      doc.body.innerHTML = "<button>One</button><button>Two</button><a href='/x'>Three</a>";
    });

    const result = await actor.runBatch([{ op: "click", ref: goRef }], { snapshotBase: baseOf(base) });
    const full = asFull(result as never);
    expect(full).not.toHaveProperty("kind");
    expect(full.elements.map((e) => e.name)).toEqual(["One", "Two", "Three"]);
  });

  it("snapshotAfter 'full' forces a full snapshot and false returns none", async () => {
    const doc = loadFixture("search");
    const actor = createLiveActor(doc, { animationMs: 0 });
    const base = actor.snapshot();
    const originRef = base.elements.find((e) => e.name === "Origin")!.ref;

    const forced = await actor.runBatch([{ op: "fill", ref: originRef, value: "a" }], {
      snapshotAfter: "full",
      snapshotBase: baseOf(base),
    });
    expect(asFull(forced as never)).not.toHaveProperty("kind");
    expect(asFull(forced as never).elements.length).toBeGreaterThan(0);

    const skipped = await actor.runBatch([{ op: "fill", ref: originRef, value: "b" }], { snapshotAfter: false });
    expect(skipped.ok && skipped.snapshot).toBeUndefined();
  });

  it("includes page text in a diff only when asked, and honours includeText:false in a full snapshot", async () => {
    const doc = loadFixture("search");
    const actor = createLiveActor(doc, { animationMs: 0 });
    const base = actor.snapshot();
    const originRef = base.elements.find((e) => e.name === "Origin")!.ref;

    const withText = asDiff(
      (await actor.runBatch([{ op: "fill", ref: originRef, value: "a" }], {
        snapshotBase: baseOf(base),
        snapshotOptions: { includeText: true },
      })) as never,
    );
    expect(withText.kind).toBe("diff");
    expect(withText.text).toContain("Find a flight");

    const noText = await actor.runBatch([{ op: "fill", ref: originRef, value: "b" }], {
      snapshotOptions: { includeText: false },
    });
    expect(asFull(noText as never).text).toBeUndefined();
  });
});

describe("token cost of snapshots (S6, S7 measurement)", () => {
  const bytes = (value: unknown) => JSON.stringify(value).length;
  const withLayout = (doc: Document) => {
    for (const el of Array.from(doc.querySelectorAll("*"))) {
      (el as Element & { checkVisibility: () => boolean }).checkVisibility = () => true;
      el.getBoundingClientRect = () =>
        ({ x: 10, y: 20, left: 10, top: 20, right: 110, bottom: 50, width: 100, height: 30, toJSON: () => ({}) }) as DOMRect;
    }
    return doc;
  };
  const listing = () => {
    const rows = Array.from(
      { length: 40 },
      (_, i) =>
        `<article><h3>Notebook ${i}</h3><a href="/p/${i}">Notebook ${i} details</a>` +
        `<input aria-label="Qty ${i}" type="text"><button type="button">Add ${i}</button></article>`,
    );
    const dom = new JSDOM(`<!doctype html><body><h1>Shop</h1>${rows.join("")}</body>`, { url: "https://shop.example/" });
    return withLayout(dom.window.document);
  };

  it.each([
    ["search.html fixture", () => withLayout(loadFixture("search")), "Origin"],
    ["40-product listing", listing, "Qty 7"],
  ])("compact default and a one-field diff are much smaller than the original output: %s", async (label, load, field) => {
    const doc = load();
    const actor = createLiveActor(doc, { animationMs: 0 });

    // Original default: every candidate (headings too), bbox, every field, page text.
    const original = actor.snapshot({ mode: "full" });
    const compact = actor.snapshot();
    const base = actor.snapshot({ includeText: false });
    const ref = base.elements.find((e) => e.name === field)!.ref;
    const result = await actor.runBatch([{ op: "fill", ref, value: "MAD" }], {
      snapshotBase: { documentId: base.documentId!, revision: base.revision },
      snapshotOptions: { includeText: false },
    });
    const diff = (result as { snapshot: SnapshotDiff }).snapshot;
    expect(diff.kind).toBe("diff");

    console.info(
      `[measure] ${label}: original default ${bytes(original)} B, compact default ${bytes(compact)} B ` +
        `(${((1 - bytes(compact) / bytes(original)) * 100).toFixed(0)}% smaller); ` +
        `full snapshot without text ${bytes(base)} B vs diff after one fill ${bytes(diff)} B ` +
        `(${((1 - bytes(diff) / bytes(base)) * 100).toFixed(0)}% smaller)`,
    );
    expect(bytes(compact)).toBeLessThan(bytes(original) * 0.7);
    expect(bytes(diff)).toBeLessThan(bytes(base) * 0.25);
  });
});
