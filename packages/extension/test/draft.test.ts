import { describe, expect, it } from "vitest";
import type { Recipe, Step } from "@tabpilot/shared";
import {
  addWaitForStep,
  appendRecordedStep,
  buildRecipe,
  createEmptyDraft,
  draftFromRecipe,
  parameterizeStep,
  removeParam,
  removeStep,
  setParam,
  suggestParamName,
  suggestRecipeName,
  unparameterizeStep,
} from "../lib/draft.js";

const fillOrigin: Step = {
  op: "fill",
  target: { locators: [{ label: "Origin city" }, { css: "#origin" }] },
  value: "Lima",
};

const fillOriginUpdated: Step = {
  op: "fill",
  target: { locators: [{ label: "Origin city" }, { css: "#origin" }] },
  value: "Lima, PE",
};

const selectCabin: Step = {
  op: "select",
  target: { locators: [{ label: "Cabin" }, { css: "#cabin" }] },
  value: "Economy",
};

const clickSearch: Step = {
  op: "click",
  target: { locators: [{ role: "button", name: "Search" }, { css: "button[type='submit']" }] },
};

describe("draft model", () => {
  it("seeds domain and initial goto step from a valid http(s) URL", () => {
    const draft = createEmptyDraft("https://AirLineX.com/flights?lang=en", "Search Flights");
    expect(draft.domain).toBe("airlinex.com");
    expect(draft.name).toBe("search_flights");
    expect(draft.effects).toBe("read-only");
    expect(draft.steps).toEqual([{ op: "goto", url: "https://airlinex.com/flights?lang=en" }]);
    expect(draft.extract).toBeNull();
  });

  it("coalesces consecutive fills on the same target into one step", () => {
    let draft = createEmptyDraft("https://airlinex.com/");
    draft = appendRecordedStep(draft, fillOrigin).draft;
    draft = appendRecordedStep(draft, fillOriginUpdated).draft;

    expect(draft.steps).toHaveLength(2);
    expect(draft.steps[1]).toEqual(fillOriginUpdated);
  });

  it("rejects off-domain goto steps with a security warning and leaves steps unchanged", () => {
    const draft = createEmptyDraft("https://airlinex.com/");
    const res = appendRecordedStep(draft, { op: "goto", url: "https://evil.example/phish" });
    expect(res.warning).toMatch(/domain|evil\.example/i);
    expect(res.draft.steps).toEqual(draft.steps);
  });

  it("parameterizes a fill step, remembers its sample value, and unparameterizes cleanly", () => {
    let draft = createEmptyDraft("https://airlinex.com/");
    draft = appendRecordedStep(draft, fillOrigin).draft;

    const paramName = suggestParamName(draft.steps[1]!, draft.params);
    expect(paramName).toBe("origin_city");

    const parameterized = parameterizeStep(draft, 1, paramName, { type: "string", description: "Origin city" });
    expect(parameterized.ok).toBe(true);
    if (!parameterized.ok) return;

    expect(parameterized.draft.steps[1]).toEqual({ ...fillOrigin, value: "{origin_city}" });
    expect(parameterized.draft.params.origin_city).toEqual({ type: "string", description: "Origin city" });
    expect(parameterized.draft.paramSamples.origin_city).toBe("Lima");

    const restored = unparameterizeStep(parameterized.draft, 1);
    expect(restored.steps[1]).toEqual(fillOrigin);
    expect(restored.params.origin_city).toBeUndefined();
  });

  it("rejects invalid parameter names and non-value steps when parameterizing", () => {
    let draft = createEmptyDraft("https://airlinex.com/");
    draft = appendRecordedStep(draft, clickSearch).draft;

    expect(parameterizeStep(draft, 1, "origin")).toMatchObject({ ok: false });
    draft = appendRecordedStep(draft, fillOrigin).draft;
    expect(parameterizeStep(draft, 2, "123-bad")).toMatchObject({ ok: false });
  });

  it("updates and removes params and steps", () => {
    let draft = createEmptyDraft("https://airlinex.com/");
    draft = appendRecordedStep(draft, selectCabin).draft;
    const p = parameterizeStep(draft, 1, "cabin");
    expect(p.ok).toBe(true);
    if (!p.ok) return;

    const updated = setParam(p.draft, "cabin", { type: "string", enum: ["Economy", "Business"] });
    expect(updated.ok).toBe(true);
    if (!updated.ok) return;
    expect(updated.draft.params.cabin).toEqual({ type: "string", enum: ["Economy", "Business"] });

    const withWait = addWaitForStep(updated.draft, { locators: [{ css: ".results" }] }, 5000);
    expect(withWait.steps[2]).toEqual({ op: "waitFor", target: { locators: [{ css: ".results" }] }, timeoutMs: 5000 });

    const trimmed = removeStep(withWait, 2);
    expect(trimmed.steps).toHaveLength(2);

    const noParam = removeParam(trimmed, "cabin");
    expect(noParam.params.cabin).toBeUndefined();
  });

  it("builds a valid v0 Recipe and reports clear validation errors when incomplete", () => {
    let draft = createEmptyDraft("https://airlinex.com/");
    const invalid = buildRecipe(draft);
    expect(invalid.ok).toBe(false);
    if (!invalid.ok) {
      expect(invalid.errors.length).toBeGreaterThan(0);
    }

    draft = {
      ...draft,
      name: "search_flights",
      description: "Search flights on AirlineX",
      effects: "read-only",
      extract: { target: { locators: [{ css: ".flight" }] }, many: true, fields: { time: ".time", price: ".price" } },
    };
    draft = appendRecordedStep(draft, fillOrigin).draft;
    const p = parameterizeStep(draft, 1, "origin", { type: "string", description: "Origin city" });
    expect(p.ok).toBe(true);
    if (!p.ok) return;

    const built = buildRecipe(p.draft);
    expect(built.ok).toBe(true);
    if (!built.ok) return;

    const recipe: Recipe = built.recipe;
    expect(recipe.version).toBe(0);
    expect(recipe.name).toBe("search_flights");
    expect(recipe.params.origin).toEqual({ type: "string", description: "Origin city" });

    // Round-trip back into editor draft
    const reloaded = draftFromRecipe(recipe);
    expect(reloaded.name).toBe("search_flights");
    expect(reloaded.extract).toEqual(recipe.extract);
    expect(buildRecipe(reloaded)).toEqual({ ok: true, recipe });
  });

  it("suggests valid snake_case recipe names from arbitrary titles and domains", () => {
    expect(suggestRecipeName("Airline X — Search Flights!", "airlinex.com")).toBe("airline_x_search_flights");
    expect(suggestRecipeName("123!!!", "app.example.com")).toBe("app_example_com_recipe");
    expect(suggestRecipeName("", "")).toBe("new_recipe");
  });
});
