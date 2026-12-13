import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import { findElement, resolveTarget } from "../lib/locate.js";
import { MAX_ITEMS, MAX_TEXT_CHARS, MAX_TOTAL_CHARS, runPageCommand } from "../lib/page.js";

const fixture = (name: string) => {
  const dom = new JSDOM(readFileSync(new URL(`./fixtures/${name}.html`, import.meta.url), "utf8"), { url: "https://airlinex.com/" });
  return dom.window.document;
};
const fast = { timeoutMs: 150, pollMs: 10 };

describe("locators", () => {
  const doc = fixture("search");
  const id = (l: Parameters<typeof findElement>[1]) => findElement(doc, l)?.id ?? null;

  it.each([
    [{ role: "combobox", name: "Origin" }, "from-input"],
    [{ role: "combobox", name: "  origin " }, "from-input"],
    [{ role: "textbox", name: "Destination" }, "to-input"],
    [{ role: "combobox", name: "Cabin" }, "cabin"],
    [{ role: "button", name: "Search" }, "go"],
    [{ role: "textbox", name: "Departure date" }, "date"],
    [{ label: "Origin city" }, "from-input"],
    [{ label: "Origin" }, "from-input"],
    [{ label: "Destination" }, "to-input"],
    [{ label: "Departure date" }, "date"],
    [{ placeholder: "To where?" }, "to-input"],
    [{ css: "#cabin" }, "cabin"],
  ])("finds %j", (locator, expected) => {
    expect(id(locator)).toBe(expected);
  });

  it("finds a link by role and a heading by role without a name", () => {
    expect(findElement(doc, { role: "link", name: "Help" })?.getAttribute("href")).toBe("/help");
    expect(findElement(doc, { role: "heading" })?.textContent).toBe("Find a flight");
  });

  it("matches text on the innermost element", () => {
    expect(findElement(doc, { text: "Call us" })?.tagName).toBe("SPAN");
    expect(findElement(doc, { text: "Need help? Call us" })?.tagName).toBe("P");
  });

  it.each([
    [{ role: "button", name: "Nope" }],
    [{ label: "Nope" }],
    [{ text: "script text must never be extracted" }],
    [{ css: "input[type=hidden]" }],
    [{ css: "[[bad selector" }],
  ])("finds nothing for %j", (locator) => {
    expect(findElement(doc, locator)).toBeNull();
  });

  it("skips hidden elements", () => {
    expect(doc.querySelectorAll("button").length).toBe(3);
    expect(findElement(doc, { css: "button.gone" })).toBeNull();
  });

  it("tries locators in order and reports the one that matched", () => {
    const found = resolveTarget(doc, { locators: [{ css: "#missing" }, { placeholder: "From where?" }, { css: "#to-input" }] });
    expect(found?.element.id).toBe("from-input");
    expect(found?.locator).toEqual({ placeholder: "From where?" });
  });
});

describe("fill", () => {
  it("sets the value through the native setter and dispatches input and change", async () => {
    const doc = fixture("search");
    const input = doc.getElementById("to-input") as HTMLInputElement;
    // Framework-style instance override (like React's value tracker): must be bypassed.
    Object.defineProperty(input, "value", {
      configurable: true,
      get: () => "tracked",
      set: () => {
        throw new Error("instance setter used");
      },
    });
    const events: string[] = [];
    input.addEventListener("input", (e) => events.push(`input:${e.bubbles}`));
    input.addEventListener("change", () => events.push("change"));

    const result = await runPageCommand(doc, { kind: "fill", target: { locators: [{ label: "Destination" }] }, value: "Lima" }, fast);
    expect(result).toEqual({ ok: true });
    delete (input as { value?: unknown }).value;
    expect(input.value).toBe("Lima");
    expect(events).toEqual(["input:true", "change"]);
  });

  it("refuses to fill an element that is not a text control", async () => {
    const doc = fixture("search");
    const result = await runPageCommand(doc, { kind: "fill", target: { locators: [{ css: "h1" }] }, value: "x" }, fast);
    expect(result).toEqual({ ok: false, message: "element matched by {\"css\":\"h1\"} cannot be filled", locatorsTried: [{ css: "h1" }] });
  });
});

describe("select", () => {
  it.each(["bus", "Business"])("selects an option by value or label (%s)", async (value) => {
    const doc = fixture("search");
    const select = doc.getElementById("cabin") as HTMLSelectElement;
    const events: string[] = [];
    select.addEventListener("change", () => events.push("change"));
    const result = await runPageCommand(doc, { kind: "select", target: { locators: [{ label: "Cabin" }] }, value }, fast);
    expect(result).toEqual({ ok: true });
    expect(select.value).toBe("bus");
    expect(events).toEqual(["change"]);
  });

  it("reports a missing option", async () => {
    const doc = fixture("search");
    const result = await runPageCommand(doc, { kind: "select", target: { locators: [{ css: "#cabin" }] }, value: "First" }, fast);
    expect(result).toMatchObject({ ok: false, message: 'no option "First" in the select matched by {"css":"#cabin"}' });
  });
});

describe("click", () => {
  it("dispatches pointer and mouse events and the click", async () => {
    const doc = fixture("search");
    const events: string[] = [];
    const button = doc.getElementById("go")!;
    for (const type of ["pointerdown", "mousedown", "pointerup", "mouseup", "click"]) button.addEventListener(type, () => events.push(type));
    doc.getElementById("search")!.addEventListener("submit", (e) => {
      e.preventDefault();
      events.push("submit");
    });
    expect(await runPageCommand(doc, { kind: "click", target: { locators: [{ role: "button", name: "Search" }] } }, fast)).toEqual({ ok: true });
    expect(events).toEqual(["pointerdown", "mousedown", "pointerup", "mouseup", "click", "submit"]);
  });

  it("refuses a disabled element", async () => {
    const doc = fixture("search");
    const result = await runPageCommand(doc, { kind: "click", target: { locators: [{ role: "button", name: "Disabled action" }] } }, fast);
    expect(result).toMatchObject({ ok: false, message: 'element matched by {"role":"button","name":"Disabled action"} is disabled' });
  });

  it("reports every locator tried when nothing matches", async () => {
    const doc = fixture("search");
    const locators = [{ role: "button", name: "Buy" }, { text: "Buy" }, { css: ".buy" }];
    const result = await runPageCommand(doc, { kind: "click", target: { locators } }, fast);
    expect(result).toEqual({ ok: false, message: "no element matched within 150 ms", locatorsTried: locators });
  });
});

describe("waitFor", () => {
  it("waits for an element that appears later", async () => {
    const doc = fixture("search");
    setTimeout(() => (doc.querySelector(".results")!.innerHTML = '<p class="flight">ok</p>'), 40);
    const result = await runPageCommand(doc, { kind: "waitFor", target: { locators: [{ css: ".flight" }] }, timeoutMs: 1000 }, fast);
    expect(result).toEqual({ ok: true });
  });

  it("times out with its own timeout", async () => {
    const doc = fixture("search");
    const started = Date.now();
    const result = await runPageCommand(doc, { kind: "waitFor", target: { locators: [{ css: ".never" }] }, timeoutMs: 80 }, { pollMs: 10 });
    expect(result).toMatchObject({ ok: false, message: "no element matched within 80 ms" });
    expect(Date.now() - started).toBeLessThan(500);
  });
});

describe("extract", () => {
  const target = { locators: [{ css: ".results .flight" }] };

  it("extracts fields from every match, with null for a missing field", async () => {
    const doc = fixture("results");
    const result = await runPageCommand(doc, { kind: "extract", extract: { target, many: true, fields: { time: ".time", price: ".price" } } }, fast);
    expect(result).toEqual({
      ok: true,
      value: [
        { time: "08:15", price: "120 €" },
        { time: "12:40", price: "95 €" },
        { time: "19:05", price: null },
      ],
    });
  });

  it("extracts the normalized text of the first match without fields", async () => {
    const doc = fixture("results");
    const result = await runPageCommand(doc, { kind: "extract", extract: { target, many: false } }, fast);
    expect(result).toEqual({ ok: true, value: "08:15 120 €" });
  });

  it("returns an empty list when many is set and nothing matches", async () => {
    const doc = fixture("results");
    const result = await runPageCommand(doc, { kind: "extract", extract: { target: { locators: [{ css: ".none" }] }, many: true } }, fast);
    expect(result).toEqual({ ok: true, value: [] });
  });

  it("fails when a single target is missing", async () => {
    const doc = fixture("results");
    const result = await runPageCommand(doc, { kind: "extract", extract: { target: { locators: [{ css: ".none" }] }, many: false } }, fast);
    expect(result).toMatchObject({ ok: false, locatorsTried: [{ css: ".none" }] });
  });

  it("never includes script or style text", async () => {
    const doc = fixture("search");
    const result = await runPageCommand(doc, { kind: "extract", extract: { target: { locators: [{ css: "body" }] }, many: false } }, fast);
    expect(result.ok && (result.value as string)).not.toContain("never be extracted");
    expect(result.ok && (result.value as string)).not.toContain("display");
  });

  it.each([
    ["opacity 0", '<p style="opacity:0">SECRET</p>'],
    ["opacity 0 on an ancestor", '<div style="opacity:0"><p>SECRET</p></div>'],
    ["font-size 0", '<p style="font-size:0">SECRET</p>'],
    ["content-visibility hidden", '<p style="content-visibility:hidden">SECRET</p>'],
    ["inert", "<p inert>SECRET</p>"],
    ["stylesheet display none", "<style>.x{display:none}</style><p class=x>SECRET</p>"],
    ["unselected options", '<select><option selected>Shown</option><option>SECRET</option></select>'],
  ])("does not extract %s text", async (_, html) => {
    const doc = new JSDOM(`<body><main>Visible ${html}</main></body>`).window.document;
    const result = await runPageCommand(doc, { kind: "extract", extract: { target: { locators: [{ css: "main" }] }, many: false } }, fast);
    expect(result.ok && (result.value as string)).not.toContain("SECRET");
    expect(result.ok && (result.value as string)).toContain("Visible");
  });

  it("uses the browser's layout to skip zero-size and off-screen text when available", async () => {
    const doc = new JSDOM('<body><main>Visible <p id="zero">ZERO</p><p id="off">OFFSCREEN</p></main></body>').window.document;
    const rects: Record<string, { width: number; height: number; right: number; bottom: number }> = {
      zero: { width: 0, height: 0, right: 10, bottom: 10 },
      off: { width: 100, height: 20, right: -9000, bottom: 20 },
    };
    for (const el of Array.from(doc.querySelectorAll("*"))) {
      (el as any).checkVisibility = () => true;
      (el as any).getBoundingClientRect = () => rects[el.id] ?? { width: 100, height: 20, right: 100, bottom: 20 };
    }
    const result = await runPageCommand(doc, { kind: "extract", extract: { target: { locators: [{ css: "main" }] }, many: false } }, fast);
    expect(result).toEqual({ ok: true, value: "Visible" });
  });

  it("refuses to run on a page outside the recipe domain", async () => {
    const doc = fixture("search"); // https://airlinex.com/
    const result = await runPageCommand(doc, { kind: "click", target: { locators: [{ css: "#go" }] } }, { ...fast, domain: "example.com" });
    expect(result).toEqual({
      ok: false,
      offDomain: true,
      message: 'page host "airlinex.com" is outside the recipe domain "example.com"',
      locatorsTried: [],
    });
  });

  it("caps the total size of an extraction", async () => {
    const doc = fixture("results");
    doc.querySelector(".results")!.innerHTML = Array.from({ length: 80 }, () => `<li class="flight">${"y".repeat(MAX_TEXT_CHARS)}</li>`).join("");
    const result = await runPageCommand(doc, { kind: "extract", extract: { target, many: true } }, fast);
    const json = JSON.stringify((result as { value: unknown }).value);
    expect(json.length).toBeLessThanOrEqual(MAX_TOTAL_CHARS);
    expect((result as { value: string[] }).value.length).toBeGreaterThan(0);
  });

  it("caps item count and text length", async () => {
    const doc = fixture("results");
    const list = doc.querySelector(".results")!;
    list.innerHTML = Array.from({ length: MAX_ITEMS + 5 }, (_, i) => `<li class="flight">${i === 0 ? "x".repeat(MAX_TEXT_CHARS + 50) : i}</li>`).join("");
    const result = await runPageCommand(doc, { kind: "extract", extract: { target, many: true } }, fast);
    const items = (result as { value: string[] }).value;
    expect(items).toHaveLength(MAX_ITEMS);
    expect(items[0]).toHaveLength(MAX_TEXT_CHARS + 1);
    expect(items[0]!.endsWith("…")).toBe(true);
  });
});
