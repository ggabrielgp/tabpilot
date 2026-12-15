import { describe, expect, it } from "vitest";
import { JSDOM, VirtualConsole } from "jsdom";
import { createLiveActor } from "../lib/live-actor.js";

/**
 * Enter in a form field and the navigation hint the content script gives the browser adapter
 * (S2: implicit submission, S4: no action runs on a page that is about to be replaced).
 */
const page = (body: string) => {
  // Navigation is not implemented in jsdom; a silent virtual console keeps the output clean.
  const dom = new JSDOM(`<!doctype html><body>${body}</body>`, {
    url: "https://shop.example/list",
    virtualConsole: new VirtualConsole(),
  });
  return dom.window.document;
};
const refOf = (actor: ReturnType<typeof createLiveActor>, name: string) =>
  actor.snapshot().elements.find((e) => e.name === name)!.ref;

describe("press Enter in a form field (S2)", () => {
  const formPage = () =>
    page(`<form id="f"><input aria-label="Query" type="search" name="q"><button type="submit">Go</button></form>`);

  it("submits the form exactly once through its default button", async () => {
    const doc = formPage();
    const submitters: unknown[] = [];
    const clicks: string[] = [];
    doc.getElementById("f")!.addEventListener("submit", (e) => {
      e.preventDefault();
      submitters.push((e as SubmitEvent).submitter);
    });
    doc.querySelector("button")!.addEventListener("click", () => clicks.push("go"));
    const actor = createLiveActor(doc, { animationMs: 0 });

    const res = await actor.runBatch([{ op: "press", ref: refOf(actor, "Query"), key: "Enter" }], { snapshotAfter: false });

    expect(res).toMatchObject({ ok: true, completedSteps: 1 });
    expect(submitters).toEqual([doc.querySelector("button")]);
    expect(clicks).toEqual(["go"]);
    actor.destroy();
  });

  it("does not submit when the page cancelled the key press", async () => {
    const doc = formPage();
    let submits = 0;
    doc.getElementById("f")!.addEventListener("submit", (e) => {
      e.preventDefault();
      submits++;
    });
    doc.querySelector("input")!.addEventListener("keydown", (e) => e.preventDefault());
    const actor = createLiveActor(doc, { animationMs: 0 });

    const res = await actor.runBatch([{ op: "press", ref: refOf(actor, "Query"), key: "Enter" }], { snapshotAfter: false });

    expect(res).toMatchObject({ ok: true, completedSteps: 1 });
    expect(submits).toBe(0);
    actor.destroy();
  });

  it.each(["Tab", "a", "Escape"])("does not submit on the %s key", async (key) => {
    const doc = formPage();
    let submits = 0;
    doc.getElementById("f")!.addEventListener("submit", (e) => {
      e.preventDefault();
      submits++;
    });
    const actor = createLiveActor(doc, { animationMs: 0 });

    await actor.runBatch([{ op: "press", ref: refOf(actor, "Query"), key }], { snapshotAfter: false });

    expect(submits).toBe(0);
    actor.destroy();
  });

  it("does not submit through a disabled default button", async () => {
    const doc = page(`<form id="f"><input aria-label="Query" type="search"><button type="submit" disabled>Go</button></form>`);
    let submits = 0;
    doc.getElementById("f")!.addEventListener("submit", (e) => {
      e.preventDefault();
      submits++;
    });
    const actor = createLiveActor(doc, { animationMs: 0 });

    await actor.runBatch([{ op: "press", ref: refOf(actor, "Query"), key: "Enter" }], { snapshotAfter: false });

    expect(submits).toBe(0);
    actor.destroy();
  });

  it("submits a form that has a single text field and no submit button, once", async () => {
    const doc = page(`<form id="f"><input aria-label="Query" type="text"></form>`);
    let submits = 0;
    doc.getElementById("f")!.addEventListener("submit", (e) => {
      e.preventDefault();
      submits++;
    });
    const actor = createLiveActor(doc, { animationMs: 0 });

    await actor.runBatch([{ op: "press", ref: refOf(actor, "Query"), key: "Enter" }], { snapshotAfter: false });

    expect(submits).toBe(1);
    actor.destroy();
  });

  it("does not submit a form with several text fields and no submit button (as a browser would not)", async () => {
    const doc = page(`<form id="f"><input aria-label="Query" type="text"><input aria-label="Other" type="text"></form>`);
    let submits = 0;
    doc.getElementById("f")!.addEventListener("submit", (e) => {
      e.preventDefault();
      submits++;
    });
    const actor = createLiveActor(doc, { animationMs: 0 });

    await actor.runBatch([{ op: "press", ref: refOf(actor, "Query"), key: "Enter" }], { snapshotAfter: false });

    expect(submits).toBe(0);
    actor.destroy();
  });
});

describe("navigationLikely (S4)", () => {
  it("flags a click on a link to another page and stops the batch there, handing back the rest", async () => {
    const doc = page(`<a href="/next">Next page</a><button type="button">Later</button>`);
    let laterClicks = 0;
    doc.querySelector("button")!.addEventListener("click", () => laterClicks++);
    const actor = createLiveActor(doc, { animationMs: 0 });
    const progress: number[] = [];
    const later = { op: "click" as const, ref: refOf(actor, "Later") };
    const scroll = { op: "scroll" as const, direction: "down" as const };

    const res = await actor.runBatch([{ op: "click", ref: refOf(actor, "Next page") }, later, scroll], {
      onProgress: (p) => progress.push(p.completedSteps),
    });

    expect(res).toMatchObject({ ok: true, completedSteps: 1, navigationLikely: true, remainingActions: [later, scroll] });
    expect((res as { snapshot?: unknown }).snapshot).toBeUndefined();
    expect(laterClicks).toBe(0);
    expect(progress).toEqual([1]);
    actor.destroy();
  });

  it("flags the last click on a link but still returns the usual snapshot", async () => {
    const doc = page(`<a href="/next">Next page</a>`);
    const actor = createLiveActor(doc, { animationMs: 0 });

    const res = await actor.runBatch([{ op: "click", ref: refOf(actor, "Next page") }]);

    expect(res).toMatchObject({ ok: true, completedSteps: 1, navigationLikely: true });
    expect((res as { snapshot?: unknown }).snapshot).toBeDefined();
    actor.destroy();
  });

  it("flags a click on a submit button of a form the page does not handle", async () => {
    const doc = page(`<form action="/search"><input aria-label="Query"><button type="submit">Go</button></form>`);
    const actor = createLiveActor(doc, { animationMs: 0 });

    const res = await actor.runBatch([{ op: "click", ref: refOf(actor, "Go") }], { snapshotAfter: false });

    expect(res).toMatchObject({ ok: true, navigationLikely: true });
    actor.destroy();
  });

  it("flags Enter in a form field that submits a form the page does not handle", async () => {
    const doc = page(`<form action="/search"><input aria-label="Query" type="search"><button type="submit">Go</button></form>`);
    const actor = createLiveActor(doc, { animationMs: 0 });
    const scroll = { op: "scroll" as const, direction: "down" as const };

    const res = await actor.runBatch([{ op: "press", ref: refOf(actor, "Query"), key: "Enter" }, scroll]);

    expect(res).toMatchObject({ ok: true, completedSteps: 1, navigationLikely: true, remainingActions: [scroll] });
    actor.destroy();
  });

  it.each([
    ["a plain button", `<button type="button">Open</button>`, "Open"],
    ["a link to a fragment of this page", `<a href="#section">Jump</a>`, "Jump"],
    ["a link that opens a new tab", `<a href="/next" target="_blank">New tab</a>`, "New tab"],
    ["a mailto: link", `<a href="mailto:a@b.c">Mail</a>`, "Mail"],
    ["a download link", `<a href="/file.pdf" download>File</a>`, "File"],
    ["a link the page handles itself", `<a href="/next" id="spa">Routed</a>`, "Routed"],
    ["a form submitted by script", `<form action="/s"><button type="submit">Send</button></form>`, "Send"],
    ["a reset button", `<form action="/s"><button type="reset">Clear</button></form>`, "Clear"],
  ])("does not flag %s and runs the next action right away", async (_label, markup, name) => {
    const doc = page(`${markup}<button type="button" id="next">After</button>`);
    doc.getElementById("spa")?.addEventListener("click", (e) => e.preventDefault());
    doc.querySelector("form")?.addEventListener("submit", (e) => e.preventDefault());
    let after = 0;
    doc.getElementById("next")!.addEventListener("click", () => after++);
    const actor = createLiveActor(doc, { animationMs: 0 });
    const click = (n: string) => ({ op: "click" as const, ref: refOf(actor, n) });

    const res = await actor.runBatch([click(name), click("After")], { snapshotAfter: false });

    expect(res).toMatchObject({ ok: true, completedSteps: 2 });
    expect((res as { navigationLikely?: true }).navigationLikely).toBeUndefined();
    expect((res as { remainingActions?: unknown }).remainingActions).toBeUndefined();
    expect(after).toBe(1);
    actor.destroy();
  });
});
