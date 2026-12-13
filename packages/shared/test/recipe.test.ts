import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { RecipeSchema, type Recipe } from "../src/index.js";

// The example recipe from docs/BRIEF.md ("Recipe format (v0)").
const briefExample = {
  version: 0,
  name: "search_flight",
  description: "Search flights on Airline X",
  domain: "airlinex.com",
  effects: "read-only",
  params: {
    origin: { type: "string", description: "Origin city" },
    destination: { type: "string" },
    date: { type: "string", format: "date" },
  },
  steps: [
    { op: "goto", url: "https://airlinex.com" },
    {
      op: "fill",
      target: {
        locators: [
          { role: "combobox", name: "Origin" },
          { label: "Origin city" },
          { placeholder: "From where?" },
          { css: "#from-input" },
        ],
        context: "Search form, first field, next to 'Destination'",
      },
      value: "{origin}",
    },
    { op: "click", target: { locators: [{ role: "button", name: "Search" }] } },
    { op: "waitFor", target: { locators: [{ css: ".results" }] } },
  ],
  extract: {
    target: { locators: [{ css: ".results .flight" }] },
    many: true,
    fields: { time: ".time", price: ".price" },
  },
};

type Json = Record<string, unknown>;
const clone = (): Json => structuredClone(briefExample) as Json;
const steps = (r: Json) => r.steps as Json[];

function issues(input: unknown) {
  const result = RecipeSchema.safeParse(input);
  expect(result.success).toBe(false);
  return result.error!.issues.map((i) => ({ path: i.path.join("."), message: i.message }));
}

describe("RecipeSchema: valid recipes", () => {
  it("accepts the brief example unchanged", () => {
    const result = RecipeSchema.safeParse(briefExample);
    expect(result.success).toBe(true);
    const recipe: Recipe = result.data!;
    expect(recipe).toEqual(briefExample);
  });

  it("accepts a select step with a placeholder value", () => {
    const r = clone();
    (r.params as Json).cabin = { type: "string", enum: ["economy", "business"] };
    steps(r).push({ op: "select", target: { locators: [{ label: "Cabin" }] }, value: "{cabin}" });
    expect(RecipeSchema.safeParse(r).success).toBe(true);
  });

  it("accepts number and boolean params and a text locator", () => {
    const r = clone();
    (r.params as Json).adults = { type: "number", description: "Adults" };
    (r.params as Json).flexible = { type: "boolean" };
    steps(r).push({ op: "click", target: { locators: [{ text: "Flexible dates" }] } });
    expect(RecipeSchema.safeParse(r).success).toBe(true);
  });

  it("accepts a goto to a subdomain with a placeholder in the query", () => {
    const r = clone();
    steps(r)[0] = { op: "goto", url: "https://www.airlinex.com/search?from={origin}" };
    expect(RecipeSchema.safeParse(r).success).toBe(true);
  });

  it("accepts side-effects recipes and an extract without fields", () => {
    const r = clone();
    r.effects = "side-effects";
    r.extract = { target: { locators: [{ css: ".total" }] } };
    const parsed = RecipeSchema.parse(r);
    expect(parsed.effects).toBe("side-effects");
    expect(parsed.extract.many).toBe(false);
  });

  it("accepts optional JIT lifecycle metadata and enforces privacy/read-only invariants on source: auto", () => {
    const r = clone();
    r.meta = {
      source: "auto",
      createdAt: "2026-12-01T10:00:00.000Z",
      lastUsedAt: "2026-12-02T10:00:00.000Z",
      useCount: 3,
      failCount: 0,
    };
    const parsed = RecipeSchema.parse(r);
    expect(parsed.meta).toEqual(r.meta);

    // Defaults useCount and failCount when omitted on meta
    const minimalMeta = clone();
    minimalMeta.meta = { source: "auto" };
    expect(RecipeSchema.parse(minimalMeta).meta).toEqual({
      source: "auto",
      useCount: 0,
      failCount: 0,
    });

    // Auto-learned form/side-effects recipes ARE allowed when every fill/select is parameterized
    const autoSideEffects = clone();
    autoSideEffects.effects = "side-effects";
    autoSideEffects.meta = { source: "auto" };
    expect(RecipeSchema.safeParse(autoSideEffects).success).toBe(true);

    // Security/Privacy: auto-learned side-effects recipes MUST STILL parameterize every non-empty fill/select literal
    const autoSideEffectsPii = clone();
    autoSideEffectsPii.effects = "side-effects";
    autoSideEffectsPii.meta = { source: "auto" };
    steps(autoSideEffectsPii)[1] = {
      op: "fill",
      target: { locators: [{ css: "#rut" }] },
      value: "11111111-1",
    };
    expect(issues(autoSideEffectsPii).map((i) => i.path)).toContain("steps.1.value");

    // Security/Privacy: auto-learned recipes MUST parameterize every non-empty fill/select literal
    const autoPiiFill = clone();
    autoPiiFill.meta = { source: "auto" };
    steps(autoPiiFill)[1] = {
      op: "fill",
      target: { locators: [{ css: "#rut" }] },
      value: "11111111-1",
    };
    expect(issues(autoPiiFill).map((i) => i.path)).toContain("steps.1.value");

    const autoPiiSelect = clone();
    autoPiiSelect.meta = { source: "auto" };
    steps(autoPiiSelect).push({
      op: "select",
      target: { locators: [{ css: "#city" }] },
      value: "Viña del Mar",
    });
    expect(issues(autoPiiSelect).some((i) => i.path.startsWith("steps."))).toBe(true);

    // Manual recipes may still keep literal fill values
    const manualLiteral = clone();
    manualLiteral.meta = { source: "manual" };
    steps(manualLiteral)[1] = {
      op: "fill",
      target: { locators: [{ css: "#rut" }] },
      value: "static-filter",
    };
    expect(RecipeSchema.safeParse(manualLiteral).success).toBe(true);
  });
});

describe("RecipeSchema: rejected recipes", () => {
  it("rejects a version other than 0", () => {
    const r = clone();
    r.version = 1;
    expect(issues(r).map((i) => i.path)).toContain("version");
  });

  it.each(["SearchFlight", "search-flight", "1search", "", "a".repeat(65)])(
    "rejects tool name %j (must be snake_case, max 64)",
    (name) => {
      const r = clone();
      r.name = name;
      expect(issues(r).map((i) => i.path)).toContain("name");
    },
  );

  it.each(["https://airlinex.com", "airlinex.com/path", "AirlineX.com", "airlinex.com:8080", ""])(
    "rejects domain %j (must be a bare lowercase hostname)",
    (domain) => {
      const r = clone();
      r.domain = domain;
      expect(issues(r).map((i) => i.path)).toContain("domain");
    },
  );

  it("rejects an unknown effects flag", () => {
    const r = clone();
    r.effects = "maybe";
    expect(issues(r).map((i) => i.path)).toContain("effects");
  });

  it("rejects a goto outside the recipe domain", () => {
    const r = clone();
    steps(r)[0] = { op: "goto", url: "https://evil.com/airlinex.com" };
    expect(issues(r)).toContainEqual({
      path: "steps.0.url",
      message: 'goto host "evil.com" is outside the recipe domain "airlinex.com"',
    });
  });

  it("rejects a look-alike domain that only ends with the recipe domain", () => {
    const r = clone();
    steps(r)[0] = { op: "goto", url: "https://notairlinex.com" };
    expect(issues(r).map((i) => i.path)).toContain("steps.0.url");
  });

  it("rejects a placeholder in the goto host", () => {
    const r = clone();
    steps(r)[0] = { op: "goto", url: "https://{origin}.airlinex.com" };
    expect(issues(r)).toContainEqual({
      path: "steps.0.url",
      message: "goto host must not contain placeholders",
    });
  });

  it.each([
    "https:/{origin}.airlinex.com",
    "https:{origin}.airlinex.com",
    "https:///{origin}.airlinex.com",
    "https:\\\\{origin}.airlinex.com",
    "https:/\\{origin}.airlinex.com",
    " https://{origin}.airlinex.com",
    "\thttps://{origin}.airlinex.com",
    "\nhttps://{origin}.airlinex.com",
    "https:\t//{origin}.airlinex.com",
    "https://airlinex.com:{origin}/",
    "https://{origin}@airlinex.com/",
    "https://u:{origin}@airlinex.com/",
  ])("rejects a goto whose host a placeholder could influence: %j", (url) => {
    const r = clone();
    steps(r)[0] = { op: "goto", url };
    expect(issues(r).map((i) => i.path)).toContain("steps.0.url");
  });

  it.each([
    "https://airlinex.com@evil.com",
    "https://evil.com\\@airlinex.com",
    "https://airlinex.com.evil.com",
    "https://xn--irlinex-3hg.com",
    "//airlinex.com",
    "data:text/html,airlinex.com",
  ])("rejects goto %j", (url) => {
    const r = clone();
    steps(r)[0] = { op: "goto", url };
    expect(issues(r).map((i) => i.path)).toContain("steps.0.url");
  });

  it.each(["https://AIRLINEX.COM/", "https://airlinex.com/{origin}", "https://airlinex.com/?q={origin}#{date}"])(
    "accepts goto %j (placeholders only after the host)",
    (url) => {
      const r = clone();
      steps(r)[0] = { op: "goto", url };
      expect(RecipeSchema.safeParse(r).success).toBe(true);
    },
  );

  it("rejects an undeclared placeholder in a select value", () => {
    const r = clone();
    steps(r).push({ op: "select", target: { locators: [{ label: "Cabin" }] }, value: "{nope}" });
    expect(issues(r)).toContainEqual({
      path: "steps.4.value",
      message: "placeholder {nope} is not a declared param",
    });
  });

  it("rejects non-http goto schemes", () => {
    const r = clone();
    steps(r)[0] = { op: "goto", url: "javascript:alert(1)" };
    expect(issues(r).map((i) => i.path)).toContain("steps.0.url");
  });

  it("rejects a placeholder that is not a declared param", () => {
    const r = clone();
    (steps(r)[1] as Json).value = "{passenger}";
    expect(issues(r)).toContainEqual({
      path: "steps.1.value",
      message: "placeholder {passenger} is not a declared param",
    });
  });

  it("rejects an undeclared placeholder in a goto URL", () => {
    const r = clone();
    steps(r)[0] = { op: "goto", url: "https://airlinex.com/?q={query}" };
    expect(issues(r)).toContainEqual({
      path: "steps.0.url",
      message: "placeholder {query} is not a declared param",
    });
  });

  it("rejects a locator with two strategies", () => {
    const r = clone();
    steps(r)[2] = { op: "click", target: { locators: [{ css: ".a", text: "A" }] } };
    expect(issues(r).some((i) => i.path.startsWith("steps.2.target.locators.0"))).toBe(true);
  });

  it("rejects a locator with no strategy", () => {
    const r = clone();
    steps(r)[2] = { op: "click", target: { locators: [{}] } };
    expect(issues(r).some((i) => i.path.startsWith("steps.2.target.locators.0"))).toBe(true);
  });

  it("rejects a target without locators", () => {
    const r = clone();
    steps(r)[2] = { op: "click", target: { locators: [] } };
    expect(issues(r).map((i) => i.path)).toContain("steps.2.target.locators");
  });

  it("rejects an unknown op", () => {
    const r = clone();
    steps(r)[2] = { op: "hover", target: { locators: [{ css: ".a" }] } };
    expect(issues(r).some((i) => i.path.startsWith("steps.2"))).toBe(true);
  });

  it("rejects an unknown param type", () => {
    const r = clone();
    (r.params as Json).origin = { type: "date" };
    expect(issues(r).some((i) => i.path.startsWith("params.origin"))).toBe(true);
  });

  it("rejects a param name that is not an identifier", () => {
    const r = clone();
    (r.params as Json)["bad-name"] = { type: "string" };
    expect(issues(r).some((i) => i.path.startsWith("params"))).toBe(true);
  });

  it("rejects an empty steps list", () => {
    const r = clone();
    r.steps = [];
    expect(issues(r).map((i) => i.path)).toContain("steps");
  });

  it("rejects unknown top-level keys", () => {
    const r = clone();
    r.script = "alert(1)";
    expect(issues(r).length).toBeGreaterThan(0);
  });

  it("validates the shipped examples/wikipedia_search.json demo recipe", () => {
    const examplePath = path.resolve(import.meta.dirname, "../../../examples/wikipedia_search.json");
    const raw = JSON.parse(readFileSync(examplePath, "utf8")) as unknown;
    const parsed = RecipeSchema.safeParse(raw);
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    expect(parsed.data.name).toBe("wikipedia_search");
    expect(parsed.data.effects).toBe("read-only");
    expect(parsed.data.domain).toBe("en.wikipedia.org");
  });
});
