import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { JSDOM } from "jsdom";
import { createLiveActor, type LiveActor } from "../lib/live-actor.js";
import { createRefRegistry, MAX_SNAPSHOT_TEXT_CHARS, snapshotPageText, takeSnapshot } from "../lib/live-snapshot.js";
import type { SnapshotDiff } from "../lib/snapshot-diff.js";

/** The qa.starken.cl /preemision case: big header/nav, big main step form, footer (evaluation problems 1, 2, 7, 8). */
function loadPreemision(menuItems = 120) {
  const dom = new JSDOM(readFileSync(new URL("./fixtures/preemision.html", import.meta.url), "utf8"), {
    url: "https://qa.starken.cl/preemision",
  });
  const doc = dom.window.document;
  const menu = doc.getElementById("menu")!;
  for (let i = 0; i < menuItems; i++) {
    const li = doc.createElement("li");
    li.innerHTML = `<a href="/servicio/${i}">Servicio de ejemplo número ${i} para clientes</a>`;
    menu.appendChild(li);
  }
  return { dom, doc };
}

const showStep2 = (doc: Document) => {
  doc.getElementById("step-1")!.hidden = true;
  doc.getElementById("step-2")!.hidden = false;
};

const setReadyState = (doc: Document, state: () => string) =>
  Object.defineProperty(doc, "readyState", { configurable: true, get: state });

const actors: LiveActor[] = [];
const makeActor = (doc: Document, options: Parameters<typeof createLiveActor>[1] = {}) => {
  const actor = createLiveActor(doc, { animationMs: 0, ...options });
  actors.push(actor);
  return actor;
};
afterEach(() => {
  for (const actor of actors.splice(0)) actor.destroy();
  vi.restoreAllMocks();
});

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const refOf = (actor: LiveActor, name: string) =>
  actor.snapshot({ mode: "full" }).elements.find((e) => e.name === name)!.ref;

describe("S1: page text includes the main content", () => {
  it("keeps main content and the page chrome inside the cap, and marks the truncation", () => {
    const { doc } = loadPreemision();
    const text = snapshotPageText(doc);
    expect(text.length).toBeLessThanOrEqual(MAX_SNAPSHOT_TEXT_CHARS);
    expect(text).toContain("¿A quién quieres enviar?");
    expect(text).toContain("Datos del envío");
    expect(text).toContain("Starken");
    expect(text).toContain("© Starken 2026");
    expect(text).toContain("truncated");
  });

  it("prioritises a large main over header/footer even when it alone exceeds the cap", () => {
    const { doc } = loadPreemision();
    const filler = doc.createElement("p");
    filler.textContent = "Relleno del formulario. ".repeat(400);
    doc.getElementById("step-2")!.appendChild(filler);
    showStep2(doc);
    const text = snapshotPageText(doc);
    expect(text.length).toBeLessThanOrEqual(MAX_SNAPSHOT_TEXT_CHARS);
    expect(text).toContain("Total");
    expect(text).toContain("Punto de retiro");
    expect(text).toContain("truncated");
  });

  it("falls back to the largest content region when the page has no <main>", () => {
    const { doc } = loadPreemision();
    const main = doc.getElementById("content")!;
    const div = doc.createElement("div");
    div.id = "content";
    div.innerHTML = main.innerHTML;
    main.replaceWith(div);
    const text = takeSnapshot(doc, createRefRegistry()).text!;
    expect(text.length).toBeLessThanOrEqual(MAX_SNAPSHOT_TEXT_CHARS);
    expect(text).toContain("¿A quién quieres enviar?");
  });

  it("leaves a page that fits the cap untouched and unmarked", () => {
    const { doc } = loadPreemision(2);
    const text = snapshotPageText(doc);
    expect(text).toContain("¿A quién quieres enviar?");
    expect(text).not.toContain("truncated");
  });

  it("reads text inside display:contents wrappers (no layout box of their own)", () => {
    const { doc } = loadPreemision(2);
    const main = doc.getElementById("content")!;
    const wrapper = doc.createElement("div");
    wrapper.id = "contents-wrapper";
    wrapper.style.display = "contents";
    while (main.firstChild) wrapper.appendChild(main.firstChild);
    main.appendChild(wrapper);
    // Real-browser layout: display:contents elements have no box and fail checkVisibility().
    for (const el of Array.from(doc.querySelectorAll<HTMLElement>("*"))) {
      const contents = el.style.display === "contents";
      (el as HTMLElement & { checkVisibility: () => boolean }).checkVisibility = () => !contents && !el.hidden;
      el.getBoundingClientRect = () =>
        (contents || el.hidden
          ? { x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 }
          : { x: 0, y: 10, top: 10, left: 0, right: 200, bottom: 30, width: 200, height: 20 }) as DOMRect;
    }
    expect(snapshotPageText(doc)).toContain("¿A quién quieres enviar?");
  });
});

describe("S1: waitFor text searches all visible text, not the capped snapshot text", () => {
  it("finds text far beyond the snapshot cap that appears later", async () => {
    const { doc } = loadPreemision();
    const filler = doc.createElement("p");
    filler.textContent = "Relleno. ".repeat(1500);
    doc.getElementById("step-1")!.prepend(filler);
    const actor = makeActor(doc);
    setTimeout(() => showStep2(doc), 40);
    const res = await actor.runBatch([{ op: "waitFor", text: "Punto de retiro", timeoutMs: 1_000 }], {
      snapshotAfter: false,
    });
    expect(res.ok).toBe(true);
  });
});

describe("S2: waits resolved in the page with MutationObserver and timers", () => {
  it("waitFor target appears late and is detected promptly", async () => {
    const { doc } = loadPreemision(2);
    const actor = makeActor(doc);
    setTimeout(() => {
      const b = doc.createElement("button");
      b.textContent = "Pagar";
      doc.body.appendChild(b);
    }, 40);
    const started = Date.now();
    const res = await actor.runBatch(
      [{ op: "waitFor", target: { locators: [{ role: "button", name: "Pagar" }] }, timeoutMs: 2_000 }],
      { snapshotAfter: false },
    );
    expect(res.ok).toBe(true);
    expect(Date.now() - started).toBeLessThan(400);
  });

  it("does not poll tightly while nothing changes", async () => {
    const { doc } = loadPreemision(2);
    const actor = makeActor(doc);
    const spy = vi.spyOn(doc, "querySelectorAll");
    const res = await actor.runBatch(
      [{ op: "waitFor", target: { locators: [{ role: "button", name: "No existe" }] }, timeoutMs: 700 }],
      { snapshotAfter: false },
    );
    expect(res.ok).toBe(false);
    // Each check costs two document queries; a 50 ms poll would make ~28 of them in 700 ms.
    expect(spy.mock.calls.length).toBeLessThanOrEqual(12);
  });

  it("names what was awaited when a target never appears", async () => {
    const { doc } = loadPreemision(2);
    const actor = makeActor(doc);
    const res = await actor.runBatch(
      [{ op: "waitFor", target: { locators: [{ role: "button", name: "No existe" }] }, timeoutMs: 80 }],
      { snapshotAfter: false },
    );
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.message).toContain("80 ms");
      expect(res.message).toContain("No existe");
      expect(res.message).toContain("appear");
    }
  });

  it("names the text when it never appears", async () => {
    const { doc } = loadPreemision(2);
    const actor = makeActor(doc);
    const res = await actor.runBatch([{ op: "waitFor", text: "Total a pagar", timeoutMs: 80 }], { snapshotAfter: false });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.message).toContain('"Total a pagar"');
  });

  it("waitFor { ref, gone: true } resolves when the element leaves the page", async () => {
    const { doc } = loadPreemision(2);
    const actor = makeActor(doc);
    const ref = refOf(actor, "Continuar");
    setTimeout(() => doc.getElementById("next")!.remove(), 40);
    const started = Date.now();
    const res = await actor.runBatch([{ op: "waitFor", ref, gone: true, timeoutMs: 1_000 }], { snapshotAfter: false });
    expect(res.ok).toBe(true);
    expect(Date.now() - started).toBeLessThan(400);
  });

  it("waitFor { ref, gone: true } resolves when the element becomes hidden", async () => {
    const { doc } = loadPreemision(2);
    const actor = makeActor(doc);
    const ref = refOf(actor, "Continuar");
    setTimeout(() => {
      doc.getElementById("next")!.style.display = "none";
    }, 40);
    const res = await actor.runBatch([{ op: "waitFor", ref, gone: true, timeoutMs: 1_000 }], { snapshotAfter: false });
    expect(res.ok).toBe(true);
  });

  it("fails clearly when the element never goes away", async () => {
    const { doc } = loadPreemision(2);
    const actor = makeActor(doc);
    const ref = refOf(actor, "Continuar");
    const res = await actor.runBatch([{ op: "waitFor", ref, gone: true, timeoutMs: 80 }], { snapshotAfter: false });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.message).toContain("80 ms");
      expect(res.message).toContain(ref);
      expect(res.message).toContain("disappear");
    }
  });

  it("waitFor { target, gone: true } and { text, gone: true } wait for the spinner to go", async () => {
    const { doc } = loadPreemision(2);
    const actor = makeActor(doc);
    setTimeout(() => doc.getElementById("spinner")!.remove(), 40);
    const byTarget = await actor.runBatch(
      [{ op: "waitFor", target: { locators: [{ css: "#spinner" }] }, gone: true, timeoutMs: 1_000 }],
      { snapshotAfter: false },
    );
    expect(byTarget.ok).toBe(true);
    const byText = await actor.runBatch([{ op: "waitFor", text: "Cargando…", gone: true, timeoutMs: 200 }], {
      snapshotAfter: false,
    });
    expect(byText.ok).toBe(true);
  });

  it("waitFor { text, gone: true } fails naming the text while it stays", async () => {
    const { doc } = loadPreemision(2);
    const actor = makeActor(doc);
    const res = await actor.runBatch([{ op: "waitFor", text: "Cargando…", gone: true, timeoutMs: 80 }], {
      snapshotAfter: false,
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.message).toContain('"Cargando…"');
  });

  it("a delayed step change is awaited by text", async () => {
    const { doc } = loadPreemision();
    const actor = makeActor(doc);
    setTimeout(() => showStep2(doc), 60);
    const res = await actor.runBatch([{ op: "waitFor", text: "Total", timeoutMs: 1_000 }], { snapshotAfter: "full" });
    expect(res.ok).toBe(true);
    if (res.ok) expect((res.snapshot as { text?: string }).text).toContain("Punto de retiro");
  });
});

describe("S2: page-settled wait", () => {
  it("resolves after the DOM stays quiet for the quiet window", async () => {
    const { doc } = loadPreemision(2);
    const actor = makeActor(doc, { pageQuietMs: 120 });
    let ticks = 0;
    const timer = setInterval(() => {
      doc.body.appendChild(doc.createElement("i"));
      if (++ticks >= 5) clearInterval(timer);
    }, 40);
    const started = Date.now();
    const res = await actor.runBatch([{ op: "waitFor", settled: true, timeoutMs: 3_000 }], { snapshotAfter: false });
    expect(res.ok).toBe(true);
    expect(Date.now() - started).toBeGreaterThanOrEqual(5 * 40 + 100);
  });

  it("fails naming the page when it keeps changing until the timeout", async () => {
    const { doc } = loadPreemision(2);
    const actor = makeActor(doc, { pageQuietMs: 120 });
    const timer = setInterval(() => doc.body.appendChild(doc.createElement("i")), 20);
    const res = await actor.runBatch([{ op: "waitFor", settled: true, timeoutMs: 300 }], { snapshotAfter: false });
    clearInterval(timer);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.message).toContain("300 ms");
      expect(res.message).toContain("settle");
    }
  });

  it("waits for document.readyState to be complete", async () => {
    const { doc } = loadPreemision(2);
    let state = "interactive";
    setReadyState(doc, () => state);
    const actor = makeActor(doc, { pageQuietMs: 30 });
    setTimeout(() => {
      state = "complete";
      doc.dispatchEvent(new doc.defaultView!.Event("readystatechange"));
    }, 150);
    const started = Date.now();
    const res = await actor.runBatch([{ op: "waitFor", settled: true, timeoutMs: 2_000 }], { snapshotAfter: false });
    expect(res.ok).toBe(true);
    expect(Date.now() - started).toBeGreaterThanOrEqual(140);
  });

  it("does not report settled while a navigation is pending", async () => {
    const { doc, dom } = loadPreemision(2);
    setReadyState(doc, () => "complete");
    const actor = makeActor(doc, { pageQuietMs: 30, navigationGraceMs: 250 });
    dom.window.dispatchEvent(new dom.window.Event("beforeunload"));
    const started = Date.now();
    const res = await actor.runBatch([{ op: "waitFor", settled: true, timeoutMs: 2_000 }], { snapshotAfter: false });
    expect(res.ok).toBe(true);
    expect(Date.now() - started).toBeGreaterThanOrEqual(240);
  });
});

describe("S7: snapshots carry loading while the page is still loading", () => {
  it("is loading while document.readyState is not complete", () => {
    const { doc } = loadPreemision(2);
    setReadyState(doc, () => "interactive");
    const actor = makeActor(doc);
    expect(actor.snapshot().loading).toBe(true);
  });

  it("is loading right after a DOM mutation and stops once the quiet window passed", async () => {
    const { doc } = loadPreemision(2);
    setReadyState(doc, () => "complete");
    const actor = makeActor(doc, { pageQuietMs: 80 });
    expect(actor.snapshot().loading).toBeUndefined();
    doc.body.appendChild(doc.createElement("p"));
    expect(actor.snapshot().loading).toBe(true);
    await wait(150);
    expect(actor.snapshot().loading).toBeUndefined();
  });

  it("ignores mutations of the TabPilot overlay", async () => {
    const { doc } = loadPreemision(2);
    setReadyState(doc, () => "complete");
    const actor = makeActor(doc, { pageQuietMs: 80 });
    const ui = doc.createElement("div");
    ui.setAttribute("data-tabpilot-ui", "true");
    doc.body.appendChild(ui);
    await wait(120);
    ui.appendChild(doc.createElement("span"));
    expect(actor.snapshot().loading).toBeUndefined();
  });

  it("the diff returned after a batch carries loading too", async () => {
    const { doc } = loadPreemision(2);
    setReadyState(doc, () => "complete");
    const actor = makeActor(doc, { pageQuietMs: 200 });
    const base = actor.snapshot();
    doc.getElementById("next")!.addEventListener("click", () => {
      const link = doc.createElement("a");
      link.href = "/detalle";
      link.textContent = "Ver detalle";
      doc.getElementById("step-1")!.appendChild(link);
    });
    const ref = base.elements.find((e) => e.name === "Continuar")!.ref;
    const res = await actor.runBatch([{ op: "click", ref }], {
      snapshotAfter: "diff",
      snapshotBase: { documentId: base.documentId!, revision: base.revision },
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect((res.snapshot as SnapshotDiff).kind).toBe("diff");
      expect(res.snapshot!.loading).toBe(true);
    }
  });
});

describe("S9: select-like controls show the chosen option as value", () => {
  const find = (doc: Document, name: string) =>
    takeSnapshot(doc, createRefRegistry(), { mode: "full" }).elements.find((e) => e.name === name);

  it("antd select: the rendered selection item is the value", () => {
    const { doc } = loadPreemision(2);
    expect(find(doc, "Región")?.value).toBe("V VALPARAÍSO");
  });

  it("combobox without a selection item: the selected option behind aria-activedescendant", () => {
    const { doc } = loadPreemision(2);
    doc.querySelector(".ant-select-selection-item")!.remove();
    expect(find(doc, "Región")?.value).toBe("V VALPARAÍSO");
  });

  it("combobox that is not an input (MUI style) shows its own text", () => {
    const dom = new JSDOM(
      `<label id="l">Ciudad</label><div role="combobox" aria-labelledby="l" aria-expanded="false" tabindex="0">Santiago</div>`,
      { url: "https://example.com/" },
    );
    const snap = takeSnapshot(dom.window.document, createRefRegistry(), { mode: "full" });
    expect(snap.elements.find((e) => e.role === "combobox")?.value).toBe("Santiago");
  });

  it("a combobox input that has typed text keeps it", () => {
    const { doc } = loadPreemision(2);
    (doc.getElementById("rc_select_0") as HTMLInputElement).value = "valp";
    expect(find(doc, "Región")?.value).toBe("valp");
  });

  it("a placeholder is not reported as the value", () => {
    const { doc } = loadPreemision(2);
    const item = doc.querySelector(".ant-select-selection-item")!;
    item.className = "ant-select-selection-placeholder";
    item.textContent = "Selecciona";
    doc.querySelector("#rc_select_0_list_1")!.setAttribute("aria-selected", "false");
    expect(find(doc, "Región")?.value).toBeUndefined();
  });

  it("native select keeps reporting its value and options", () => {
    const { doc } = loadPreemision(2);
    const el = find(doc, "Tipo")!;
    expect(el.value).toBe("b");
    expect(el.options).toEqual(["Normal", "Express"]);
  });
});

describe("waitForPaint (T2/T4 screenshot paint barrier)", () => {
  it("resolves { ok: true, painted: true } once DOM is quiet and two animation frames pass", async () => {
    const dom = new JSDOM("<!doctype html><html><body><div id='app'>Step 1</div></body></html>", {
      url: "https://example.test/",
    });
    const actor = createLiveActor(dom.window.document, { animationMs: 0 });
    try {
      const pending = actor.waitForPaint(30, 500);
      setTimeout(() => {
        dom.window.document.getElementById("app")!.textContent = "Step 2";
      }, 10);
      const res = await pending;
      expect(res).toEqual({ ok: true, painted: true });
    } finally {
      actor.destroy();
    }
  });

  it("resolves { ok: true, painted: false } when DOM keeps changing until timeoutMs", async () => {
    const dom = new JSDOM("<!doctype html><html><body><div id='app'>0</div></body></html>", {
      url: "https://example.test/",
    });
    const actor = createLiveActor(dom.window.document, { animationMs: 0 });
    let tick = 0;
    const interval = setInterval(() => {
      dom.window.document.getElementById("app")!.textContent = String(++tick);
    }, 10);
    try {
      const res = await actor.waitForPaint(60, 120);
      expect(res).toEqual({ ok: true, painted: false });
    } finally {
      clearInterval(interval);
      actor.destroy();
    }
  });
});
