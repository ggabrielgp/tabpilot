import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import { ExtractSchema, TargetSchema } from "@tabpilot/shared";
import { findAllElements, resolveTarget } from "../lib/locate.js";
import { runPageCommand } from "../lib/page.js";
import { buildExtractSpec, buildTarget } from "../lib/locator-builder.js";

const fixture = (name: string) =>
  new JSDOM(readFileSync(new URL(`./fixtures/${name}.html`, import.meta.url), "utf8"), {
    url: "https://airlinex.com/",
  }).window.document;

const html = (body: string) => new JSDOM(`<!doctype html><html><body>${body}</body></html>`, { url: "https://airlinex.com/" }).window.document;

describe("buildTarget", () => {
  it("builds locators in S1 priority order (role+name, label, placeholder, text, css) and round-trips through resolveTarget", () => {
    const doc = fixture("search");
    const from = doc.getElementById("from-input")!;
    const target = buildTarget(from, doc);

    expect(TargetSchema.safeParse(target).success).toBe(true);
    expect(target.locators[0]).toEqual({ role: "combobox", name: "Origin" });

    const strategies = target.locators.map((l) => Object.keys(l)[0]);
    const roleIdx = strategies.indexOf("role");
    const labelIdx = strategies.indexOf("label");
    const placeholderIdx = strategies.indexOf("placeholder");
    const cssIdx = strategies.indexOf("css");

    expect(roleIdx).toBe(0);
    expect(labelIdx).toBeGreaterThan(roleIdx);
    expect(placeholderIdx).toBeGreaterThan(labelIdx);
    expect(cssIdx).toBe(target.locators.length - 1);

    expect(target.locators).toContainEqual({ label: "Origin city" });
    expect(target.locators).toContainEqual({ placeholder: "From where?" });
    expect(target.locators).toContainEqual({ css: "#from-input" });
    expect(resolveTarget(doc, target)?.element).toBe(from);
  });

  it("includes text locator before css for clickable non-input elements with short text", () => {
    const doc = fixture("search");
    const go = doc.getElementById("go")!;
    const target = buildTarget(go, doc);

    expect(target.locators[0]).toEqual({ role: "button", name: "Search" });
    expect(target.locators).toContainEqual({ text: "Search" });
    expect(target.locators.at(-1)).toEqual({ css: "#go" });
    expect(target.locators.findIndex((l) => "text" in l)).toBeLessThan(target.locators.length - 1);
    expect(resolveTarget(doc, target)?.element).toBe(go);
  });

  it("omits text locator when visible text exceeds 80 chars", () => {
    const longText = "Click here to read the entire set of detailed terms and conditions for booking international flights";
    const doc = html(`<a href="/terms" id="terms">${longText}</a>`);
    const link = doc.getElementById("terms")!;
    const target = buildTarget(link, doc);

    expect(target.locators.some((l) => "text" in l)).toBe(false);
    expect(target.locators.at(-1)).toEqual({ css: "#terms" });
    expect(resolveTarget(doc, target)?.element).toBe(link);
  });

  it("round-trips every visible interactive element in search.html", () => {
    const doc = fixture("search");
    const ids = ["from-input", "to-input", "date", "cabin", "go"];
    for (const id of ids) {
      const el = doc.getElementById(id)!;
      const target = buildTarget(el, doc);
      expect(target.locators.length).toBeGreaterThanOrEqual(1);
      expect(resolveTarget(doc, target)?.element).toBe(el);
    }

    const helpLink = doc.querySelector('a[href="/help"]')!;
    const helpTarget = buildTarget(helpLink, doc);
    expect(helpTarget.locators[0]).toEqual({ role: "link", name: "Help" });
    expect(resolveTarget(doc, helpTarget)?.element).toBe(helpLink);
  });

  it("disambiguates duplicate visible controls so resolveTarget resolves the exact element", () => {
    const doc = html(`
      <section>
        <div class="row"><button type="button">Delete</button></div>
        <div class="row"><button type="button">Delete</button></div>
      </section>
    `);
    const buttons = Array.from(doc.querySelectorAll("button"));
    const first = buildTarget(buttons[0]!, doc);
    const second = buildTarget(buttons[1]!, doc);

    expect(resolveTarget(doc, first)?.element).toBe(buttons[0]);
    expect(resolveTarget(doc, second)?.element).toBe(buttons[1]);
    // Second button must not put ambiguous role/text ahead of CSS, or resolveTarget would pick the first.
    expect(second.locators.some((l) => "role" in l)).toBe(false);
    expect(second.locators.some((l) => "text" in l)).toBe(false);
  });

  it("skips random-looking IDs and prefers data-testid, name, or minimal CSS path", () => {
    const doc = html(`
      <form>
        <input id="550e8400-e29b-41d4-a716-446655440000" data-testid="origin-field" name="origin" />
        <input id=":r1:" name="destination" />
        <button id="ember98234" class="primary-cta">Book</button>
      </form>
    `);
    const inputs = Array.from(doc.querySelectorAll("input"));
    const btn = doc.querySelector("button")!;

    const t1 = buildTarget(inputs[0]!, doc);
    expect(t1.locators.at(-1)).toEqual({ css: '[data-testid="origin-field"]' });
    expect(resolveTarget(doc, t1)?.element).toBe(inputs[0]);

    const t2 = buildTarget(inputs[1]!, doc);
    expect(t2.locators.at(-1)).toEqual({ css: 'input[name="destination"]' });
    expect(resolveTarget(doc, t2)?.element).toBe(inputs[1]);

    const t3 = buildTarget(btn, doc);
    expect(JSON.stringify(t3.locators.at(-1))).not.toContain("ember98234");
    expect(resolveTarget(doc, t3)?.element).toBe(btn);
  });

  it("ignores data-tabpilot-ui overlay elements when building locators and context", () => {
    const doc = html(`
      <div data-tabpilot-ui="true"><h2>Recorder Overlay</h2><button>Go</button></div>
      <main>
        <h2>Flight Search</h2>
        <button>Go</button>
      </main>
    `);
    const pageButton = doc.querySelector("main button")!;
    const target = buildTarget(pageButton, doc);

    expect(target.context).not.toContain("Recorder Overlay");
    expect(target.context).toContain("Flight Search");
    expect(resolveTarget(doc, target)?.element).toBe(pageButton);
  });

  it("generates concise plain-language context truncated to <= 120 chars and omits when absent", () => {
    const docWithHeading = fixture("search");
    const fromTarget = buildTarget(docWithHeading.getElementById("from-input")!, docWithHeading);
    expect(fromTarget.context).toBeDefined();
    expect(fromTarget.context!.length).toBeLessThanOrEqual(120);
    expect(fromTarget.context).toContain("Find a flight");

    const longHeading = "A".repeat(160);
    const docLong = html(`<section><h2>${longHeading}</h2><button id="ok">OK</button></section>`);
    const longTarget = buildTarget(docLong.getElementById("ok")!, docLong);
    expect(longTarget.context).toBeDefined();
    expect(longTarget.context!.length).toBeLessThanOrEqual(120);

    const docBare = html(`<button id="alone">OK</button>`);
    const bareTarget = buildTarget(docBare.getElementById("alone")!, docBare);
    expect(bareTarget.context).toBeUndefined();
  });

  it("deduplicates locators and always includes a valid CSS fallback", () => {
    const doc = html(`<div class="card"><span class="chip">Active</span></div>`);
    const chip = doc.querySelector(".chip")!;
    const target = buildTarget(chip, doc);

    const serialized = target.locators.map((l) => JSON.stringify(l));
    expect(new Set(serialized).size).toBe(serialized.length);
    expect(target.locators.some((l) => "css" in l)).toBe(true);
    expect(resolveTarget(doc, target)?.element).toBe(chip);
  });

  it("escapes special characters in stable IDs and reads fieldset legends for context", () => {
    const doc = html(`
      <fieldset>
        <legend>Passenger details</legend>
        <input id="passenger.email" type="email" />
      </fieldset>
    `);
    const input = doc.getElementById("passenger.email")!;
    const target = buildTarget(input, doc);

    expect(target.context).toBe("Passenger details");
    expect(target.locators.at(-1)).toEqual({ css: "#passenger\\.email" });
    expect(resolveTarget(doc, target)?.element).toBe(input);
  });
});

describe("buildExtractSpec", () => {
  it("detects repeating items and sub-fields on results.html (.flight)", async () => {
    const doc = fixture("results");
    const firstFlight = doc.querySelectorAll(".flight")[0]!;
    const extract = buildExtractSpec(firstFlight, doc);

    expect(ExtractSchema.safeParse(extract).success).toBe(true);
    expect(extract.many).toBe(true);
    expect(extract.fields).toEqual({ time: ".time", price: ".price" });

    const matched = findAllElements(doc, extract.target.locators[0]!);
    expect(matched).toHaveLength(3);

    const preview = await runPageCommand(doc, { kind: "extract", extract }, { domain: "airlinex.com", timeoutMs: 0, pollMs: 0 });
    expect(preview).toEqual({
      ok: true,
      value: [
        { time: "08:15", price: "120 €" },
        { time: "12:40", price: "95 €" },
        { time: "19:05", price: null },
      ],
    });
  });

  it("still discovers sibling fields when picking a repeating item missing an optional field", () => {
    const doc = fixture("results");
    const thirdFlight = doc.querySelectorAll(".flight")[2]!;
    const extract = buildExtractSpec(thirdFlight, doc);

    expect(ExtractSchema.safeParse(extract).success).toBe(true);
    expect(extract.many).toBe(true);
    expect(extract.fields).toEqual({ time: ".time", price: ".price" });
  });

  it("extracts a single leaf element with many: false and no fields", async () => {
    const doc = fixture("results");
    const total = doc.querySelector(".total")!;
    const extract = buildExtractSpec(total, doc);

    expect(ExtractSchema.safeParse(extract).success).toBe(true);
    expect(extract.many).toBe(false);
    expect(extract.fields).toBeUndefined();

    const preview = await runPageCommand(doc, { kind: "extract", extract }, { domain: "airlinex.com", timeoutMs: 0, pollMs: 0 });
    expect(preview).toEqual({ ok: true, value: "3 flights" });
  });

  it("detects repeating table rows and derives snake_case fields from thead headers", async () => {
    const doc = html(`
      <table class="fares">
        <thead>
          <tr><th>Flight No</th><th>Total Price</th></tr>
        </thead>
        <tbody>
          <tr><td>AX101</td><td>$120</td></tr>
          <tr><td>AX202</td><td>$95</td></tr>
        </tbody>
      </table>
    `);
    const firstRow = doc.querySelector("tbody tr")!;
    const extract = buildExtractSpec(firstRow, doc);

    expect(ExtractSchema.safeParse(extract).success).toBe(true);
    expect(extract.many).toBe(true);
    expect(extract.fields).toBeDefined();
    expect(Object.keys(extract.fields!)).toEqual(["flight_no", "total_price"]);

    const preview = await runPageCommand(doc, { kind: "extract", extract }, { domain: "airlinex.com", timeoutMs: 0, pollMs: 0 });
    expect(preview).toEqual({
      ok: true,
      value: [
        { flight_no: "AX101", total_price: "$120" },
        { flight_no: "AX202", total_price: "$95" },
      ],
    });
  });

  it("handles plain repeating list items without sub-fields", async () => {
    const doc = html(`
      <ul class="tags">
        <li>Direct</li>
        <li>Nonstop</li>
      </ul>
    `);
    const firstItem = doc.querySelector("li")!;
    const extract = buildExtractSpec(firstItem, doc);

    expect(ExtractSchema.safeParse(extract).success).toBe(true);
    expect(extract.many).toBe(true);
    expect(extract.fields).toBeUndefined();

    const preview = await runPageCommand(doc, { kind: "extract", extract }, { domain: "airlinex.com", timeoutMs: 0, pollMs: 0 });
    expect(preview).toEqual({ ok: true, value: ["Direct", "Nonstop"] });
  });

  it("extracts structured fields from a single container and skips hidden children", async () => {
    const doc = html(`
      <div class="booking-summary">
        <span class="bookingCode">XYZ789</span>
        <span class="status" aria-label="Trip Status">Confirmed</span>
        <span class="secret" hidden>Hidden token</span>
      </div>
    `);
    const summary = doc.querySelector(".booking-summary")!;
    const extract = buildExtractSpec(summary, doc);

    expect(ExtractSchema.safeParse(extract).success).toBe(true);
    expect(extract.many).toBe(false);
    expect(extract.fields).toEqual({
      booking_code: ".bookingCode",
      trip_status: ".status",
    });

    const preview = await runPageCommand(doc, { kind: "extract", extract }, { domain: "airlinex.com", timeoutMs: 0, pollMs: 0 });
    expect(preview).toEqual({
      ok: true,
      value: { booking_code: "XYZ789", trip_status: "Confirmed" },
    });
  });

  it("avoids duplicate field keys when multiple sub-elements share a base name", () => {
    const doc = html(`
      <div class="cards">
        <div class="card">
          <span data-field="amount">$10</span>
          <span aria-label="Amount">$20</span>
        </div>
        <div class="card">
          <span data-field="amount">$30</span>
          <span aria-label="Amount">$40</span>
        </div>
      </div>
    `);
    const card = doc.querySelector(".card")!;
    const extract = buildExtractSpec(card, doc);

    expect(ExtractSchema.safeParse(extract).success).toBe(true);
    expect(extract.many).toBe(true);
    expect(Object.keys(extract.fields!)).toEqual(["amount", "amount_2"]);
  });

  it("detects repeating role=listitem elements even without classes", async () => {
    const doc = html(`
      <div role="list" id="cities">
        <div role="listitem">Madrid</div>
        <div role="listitem">Lima</div>
      </div>
    `);
    const first = doc.querySelector('[role="listitem"]')!;
    const extract = buildExtractSpec(first, doc);

    expect(ExtractSchema.safeParse(extract).success).toBe(true);
    expect(extract.many).toBe(true);
    expect(extract.fields).toBeUndefined();

    const preview = await runPageCommand(doc, { kind: "extract", extract }, { domain: "airlinex.com", timeoutMs: 0, pollMs: 0 });
    expect(preview).toEqual({ ok: true, value: ["Madrid", "Lima"] });
  });
});
