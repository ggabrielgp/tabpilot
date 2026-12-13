import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import { ExtractSchema, StepSchema, type Extract, type Step } from "@tabpilot/shared";
import { runPageCommand } from "../lib/page.js";
import { createRecorder } from "../lib/recorder.js";

const fixture = (name: string) => {
  const dom = new JSDOM(readFileSync(new URL(`./fixtures/${name}.html`, import.meta.url), "utf8"), {
    url: "https://airlinex.com/",
  });
  return { dom, doc: dom.window.document, win: dom.window };
};

const flushMicrotasks = async () => {
  await Promise.resolve();
  await Promise.resolve();
};

describe("createRecorder — recording mode", () => {
  it("records fill, select, and click steps on search.html and replays them cleanly via runPageCommand", async () => {
    const { doc, win } = fixture("search");
    const steps: Step[] = [];
    const warnings: string[] = [];

    doc.getElementById("search")!.addEventListener("submit", (e) => e.preventDefault());

    const recorder = createRecorder(doc, {
      onStep: (s) => steps.push(s),
      onWarning: (w) => warnings.push(w),
      onPick: () => {},
    });

    expect(recorder.isRecording()).toBe(false);
    recorder.startRecording();
    expect(recorder.isRecording()).toBe(true);
    // Calling startRecording twice should not duplicate listeners.
    recorder.startRecording();

    const from = doc.getElementById("from-input") as HTMLInputElement;
    const to = doc.getElementById("to-input") as HTMLInputElement;
    const date = doc.getElementById("date") as HTMLInputElement;
    const cabin = doc.getElementById("cabin") as HTMLSelectElement;
    const go = doc.getElementById("go") as HTMLButtonElement;

    // Clicking text/date inputs and selects must NOT emit redundant click steps.
    from.click();
    from.value = "Madrid";
    from.dispatchEvent(new win.Event("input", { bubbles: true }));
    from.dispatchEvent(new win.Event("change", { bubbles: true }));

    to.click();
    to.value = "Lima";
    to.dispatchEvent(new win.Event("input", { bubbles: true }));

    date.click();
    date.value = "2026-07-01";
    date.dispatchEvent(new win.Event("change", { bubbles: true }));

    cabin.click();
    cabin.value = "bus";
    cabin.dispatchEvent(new win.Event("change", { bubbles: true }));

    go.click();

    recorder.stopRecording();
    expect(recorder.isRecording()).toBe(false);

    expect(warnings).toEqual([]);
    expect(steps.map((s) => s.op)).toEqual(["fill", "fill", "fill", "select", "click"]);
    for (const step of steps) {
      expect(StepSchema.safeParse(step).success).toBe(true);
    }
    expect(steps[0]).toMatchObject({ op: "fill", value: "Madrid" });
    expect(steps[1]).toMatchObject({ op: "fill", value: "Lima" });
    expect(steps[2]).toMatchObject({ op: "fill", value: "2026-07-01" });
    expect(steps[3]).toMatchObject({ op: "select", value: "Business" });

    // Replay the recorded steps on a brand-new search.html document using page.ts!
    const replay = fixture("search");
    let submitted = false;
    replay.doc.getElementById("search")!.addEventListener("submit", (e) => {
      e.preventDefault();
      submitted = true;
    });

    for (const step of steps) {
      if (step.op === "goto" || step.op === "waitFor") continue;
      const command =
        step.op === "click"
          ? ({ kind: "click", target: step.target } as const)
          : step.op === "fill"
            ? ({ kind: "fill", target: step.target, value: step.value } as const)
            : ({ kind: "select", target: step.target, value: step.value } as const);
      const res = await runPageCommand(replay.doc, command, { domain: "airlinex.com", timeoutMs: 150, pollMs: 10 });
      expect(res).toEqual({ ok: true });
    }

    expect((replay.doc.getElementById("from-input") as HTMLInputElement).value).toBe("Madrid");
    expect((replay.doc.getElementById("to-input") as HTMLInputElement).value).toBe("Lima");
    expect((replay.doc.getElementById("date") as HTMLInputElement).value).toBe("2026-07-01");
    expect((replay.doc.getElementById("cabin") as HTMLSelectElement).value).toBe("bus");
    expect(submitted).toBe(true);

    recorder.destroy();
  });

  it("resolves clicks on nested child elements to the nearest interactive ancestor", () => {
    const dom = new JSDOM(
      `<!doctype html><html><body><button id="pay"><span class="icon">★</span><span class="label">Pay now</span></button></body></html>`,
      { url: "https://airlinex.com/" },
    );
    const doc = dom.window.document;
    const steps: Step[] = [];
    const recorder = createRecorder(doc, {
      onStep: (s) => steps.push(s),
      onWarning: () => {},
      onPick: () => {},
    });

    recorder.startRecording();
    (doc.querySelector(".label") as HTMLElement).click();

    expect(steps).toHaveLength(1);
    expect(steps[0]!.op).toBe("click");
    if (steps[0]!.op === "click") {
      expect(steps[0]!.target.locators).toContainEqual({ css: "#pay" });
    }
    recorder.destroy();
  });

  it("never records password values and emits a security warning instead", () => {
    const dom = new JSDOM(
      `<!doctype html><html><body><form><label for="pw">Password</label><input id="pw" type="password" /></form></body></html>`,
      { url: "https://airlinex.com/" },
    );
    const { document: doc } = dom.window;
    const steps: Step[] = [];
    const warnings: string[] = [];

    const recorder = createRecorder(doc, {
      onStep: (s) => steps.push(s),
      onWarning: (w) => warnings.push(w),
      onPick: () => {},
    });

    recorder.startRecording();
    const pw = doc.getElementById("pw") as HTMLInputElement;
    pw.click();
    pw.value = "super-secret-123";
    pw.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    pw.dispatchEvent(new dom.window.Event("change", { bubbles: true }));

    expect(steps).toEqual([]);
    expect(warnings).toContain("Skipped password field: TabPilot does not record passwords.");
    expect(JSON.stringify(warnings)).not.toContain("super-secret-123");

    recorder.destroy();
  });

  it("skips clicks on textarea and fillable input types, but records checkbox and radio clicks", () => {
    const dom = new JSDOM(
      `<!doctype html><html><body>
        <textarea id="notes"></textarea>
        <input id="email" type="email" />
        <input id="agree" type="checkbox" aria-label="Agree" />
        <input id="oneway" type="radio" name="trip" aria-label="One way" />
      </body></html>`,
      { url: "https://airlinex.com/" },
    );
    const { document: doc } = dom.window;
    const steps: Step[] = [];

    const recorder = createRecorder(doc, {
      onStep: (s) => steps.push(s),
      onWarning: () => {},
      onPick: () => {},
    });

    recorder.startRecording();
    const notes = doc.getElementById("notes") as HTMLTextAreaElement;
    notes.click();
    notes.value = "Window seat";
    notes.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    (doc.getElementById("email") as HTMLInputElement).click();
    (doc.getElementById("agree") as HTMLInputElement).click();
    (doc.getElementById("oneway") as HTMLInputElement).click();

    expect(steps.map((s) => s.op)).toEqual(["fill", "click", "click"]);
    expect(steps[0]).toMatchObject({ op: "fill", value: "Window seat" });
    recorder.destroy();
  });

  it("falls back to option value when a select option has no visible text", () => {
    const dom = new JSDOM(
      `<!doctype html><html><body><select id="code" aria-label="Code"><option value="A1"> </option><option value="B2"></option></select></body></html>`,
      { url: "https://airlinex.com/" },
    );
    const { document: doc } = dom.window;
    const steps: Step[] = [];
    const recorder = createRecorder(doc, {
      onStep: (s) => steps.push(s),
      onWarning: () => {},
      onPick: () => {},
    });

    recorder.startRecording();
    const sel = doc.getElementById("code") as HTMLSelectElement;
    sel.value = "B2";
    sel.dispatchEvent(new dom.window.Event("change", { bubbles: true }));

    expect(steps).toHaveLength(1);
    expect(steps[0]).toMatchObject({ op: "select", value: "B2" });
    recorder.destroy();
  });

  it("ignores events on data-tabpilot-ui elements and stops capturing after stopRecording", () => {
    const dom = new JSDOM(
      `<!doctype html><html><body>
        <div data-tabpilot-ui="true"><button id="ui-btn">Stop</button><input id="ui-in" /></div>
        <button id="page-btn">Submit</button>
      </body></html>`,
      { url: "https://airlinex.com/" },
    );
    const { document: doc } = dom.window;
    const steps: Step[] = [];

    const recorder = createRecorder(doc, {
      onStep: (s) => steps.push(s),
      onWarning: () => {},
      onPick: () => {},
    });

    recorder.startRecording();
    (doc.getElementById("ui-btn") as HTMLButtonElement).click();
    const uiInput = doc.getElementById("ui-in") as HTMLInputElement;
    uiInput.value = "ignored";
    uiInput.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    expect(steps).toEqual([]);

    recorder.stopRecording();
    (doc.getElementById("page-btn") as HTMLButtonElement).click();
    expect(steps).toEqual([]);

    recorder.destroy();
  });
});

describe("createRecorder — picker mode", () => {
  it("highlights hovered elements with a data-tabpilot-ui overlay, intercepts clicks, removes overlay, and emits extract + live preview", async () => {
    const { doc, win } = fixture("results");
    const steps: Step[] = [];
    const picks: Array<{ extract: Extract; preview: unknown }> = [];

    const firstFlight = doc.querySelectorAll(".flight")[0] as HTMLElement;
    const pageClickHandler = vi.fn();
    firstFlight.addEventListener("click", pageClickHandler);
    firstFlight.getBoundingClientRect = () =>
      ({ top: 10, left: 20, width: 300, height: 40, right: 320, bottom: 50, x: 20, y: 10, toJSON: () => ({}) }) as DOMRect;

    const recorder = createRecorder(doc, {
      onStep: (s) => steps.push(s),
      onWarning: () => {},
      onPick: (res) => picks.push(res),
    });

    // Even if recording is active, picking must NOT emit a click step.
    recorder.startRecording();
    recorder.startPicker();
    expect(recorder.isPicking()).toBe(true);

    const overlay = doc.querySelector('[data-tabpilot-ui="true"]') as HTMLElement | null;
    expect(overlay).not.toBeNull();
    expect(overlay!.style.pointerEvents).toBe("none");
    expect(overlay!.style.position).toBe("fixed");

    firstFlight.dispatchEvent(new win.MouseEvent("mouseover", { bubbles: true }));
    expect(overlay!.style.top).toBe("10px");
    expect(overlay!.style.left).toBe("20px");
    expect(overlay!.style.width).toBe("300px");
    expect(overlay!.style.height).toBe("40px");

    const clickEvent = new win.MouseEvent("click", { bubbles: true, cancelable: true });
    firstFlight.dispatchEvent(clickEvent);
    await flushMicrotasks();

    expect(clickEvent.defaultPrevented).toBe(true);
    expect(pageClickHandler).not.toHaveBeenCalled();
    expect(recorder.isPicking()).toBe(false);
    expect(doc.querySelector('[data-tabpilot-ui="true"]')).toBeNull();
    expect(steps).toEqual([]);

    expect(picks).toHaveLength(1);
    expect(ExtractSchema.safeParse(picks[0]!.extract).success).toBe(true);
    expect(picks[0]!.extract.many).toBe(true);
    expect(picks[0]!.extract.fields).toEqual({ time: ".time", price: ".price" });
    expect(picks[0]!.preview).toEqual([
      { time: "08:15", price: "120 €" },
      { time: "12:40", price: "95 €" },
      { time: "19:05", price: null },
    ]);

    recorder.destroy();
  });

  it("cancels picker cleanly on Escape and removes the overlay", () => {
    const { doc, win } = fixture("results");
    const onPick = vi.fn();
    const onPickCancel = vi.fn();

    const recorder = createRecorder(doc, {
      onStep: () => {},
      onWarning: () => {},
      onPick,
      onPickCancel,
    });

    recorder.startPicker();
    expect(recorder.isPicking()).toBe(true);
    expect(doc.querySelector('[data-tabpilot-ui="true"]')).not.toBeNull();

    const esc = new win.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    doc.dispatchEvent(esc);

    expect(esc.defaultPrevented).toBe(true);
    expect(recorder.isPicking()).toBe(false);
    expect(doc.querySelector('[data-tabpilot-ui="true"]')).toBeNull();
    expect(onPick).not.toHaveBeenCalled();
    expect(onPickCancel).toHaveBeenCalledTimes(1);

    recorder.destroy();
  });

  it("cleans up listeners and overlay on destroy()", () => {
    const { doc } = fixture("search");
    doc.getElementById("search")!.addEventListener("submit", (e) => e.preventDefault());
    const steps: Step[] = [];
    const recorder = createRecorder(doc, {
      onStep: (s) => steps.push(s),
      onWarning: () => {},
      onPick: () => {},
    });

    recorder.startRecording();
    recorder.startPicker();
    expect(doc.querySelector('[data-tabpilot-ui="true"]')).not.toBeNull();

    recorder.destroy();
    expect(recorder.isRecording()).toBe(false);
    expect(recorder.isPicking()).toBe(false);
    expect(doc.querySelector('[data-tabpilot-ui="true"]')).toBeNull();

    (doc.getElementById("go") as HTMLButtonElement).click();
    expect(steps).toEqual([]);
  });

  it("picks a single leaf element with a live string preview and intercepts anchor navigation", async () => {
    const dom = new JSDOM(`<!doctype html><html><body><a href="/next" class="summary">3 flights</a></body></html>`, {
      url: "https://airlinex.com/",
    });
    const { document: doc } = dom.window;
    const picks: Array<{ extract: Extract; preview: unknown }> = [];
    const link = doc.querySelector("a.summary") as HTMLAnchorElement;
    const navHandler = vi.fn();
    link.addEventListener("click", navHandler);

    const recorder = createRecorder(doc, {
      onStep: () => {},
      onWarning: () => {},
      onPick: (r) => picks.push(r),
    });

    recorder.startPicker();
    link.dispatchEvent(new dom.window.MouseEvent("mousemove", { bubbles: true }));
    const ev = new dom.window.MouseEvent("click", { bubbles: true, cancelable: true });
    link.dispatchEvent(ev);
    await flushMicrotasks();

    expect(ev.defaultPrevented).toBe(true);
    expect(navHandler).not.toHaveBeenCalled();
    expect(picks).toHaveLength(1);
    expect(picks[0]!.extract.many).toBe(false);
    expect(picks[0]!.preview).toBe("3 flights");

    recorder.destroy();
  });
});
