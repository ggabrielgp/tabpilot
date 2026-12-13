import { describe, expect, it } from "vitest";
import { RecipeSchema } from "@tabpilot/shared";
import { runRecipe } from "../lib/run.js";
import { fakeDriver, fixtureHtml } from "./fake-driver.js";

const recipe = RecipeSchema.parse({
  version: 0,
  name: "search_flight",
  description: "Search flights",
  domain: "airlinex.com",
  effects: "read-only",
  params: {
    origin: { type: "string" },
    destination: { type: "string" },
    cabin: { type: "string", enum: ["Economy", "Business"] },
  },
  steps: [
    { op: "goto", url: "https://airlinex.com/?from={origin}" },
    { op: "fill", target: { locators: [{ role: "combobox", name: "Origin" }] }, value: "{origin}" },
    { op: "fill", target: { locators: [{ label: "Destination" }] }, value: "to {destination}" },
    { op: "select", target: { locators: [{ label: "Cabin" }] }, value: "{cabin}" },
    { op: "click", target: { locators: [{ role: "button", name: "Search" }] } },
    { op: "waitFor", target: { locators: [{ css: ".results .flight" }] } },
  ],
  extract: { target: { locators: [{ css: ".results .flight" }] }, many: true, fields: { time: ".time", price: ".price" } },
});
const args = { origin: "Lima & Cusco", destination: "Quito", cabin: "Business" };

/** The search page submits to /results with the form values as query params. */
function airline(extra: Partial<Parameters<typeof fakeDriver>[0]> = {}) {
  const submitted: Record<string, string>[] = [];
  const fake = fakeDriver({
    site: (url) => fixtureHtml(url.pathname === "/results" ? "results" : "search"),
    onLoad: (doc, url, navigate) => {
      if (url.pathname !== "/") return;
      doc.getElementById("search")!.addEventListener("submit", (e) => {
        e.preventDefault();
        const values = {
          from: (doc.getElementById("from-input") as HTMLInputElement).value,
          to: (doc.getElementById("to-input") as HTMLInputElement).value,
          cabin: (doc.getElementById("cabin") as HTMLSelectElement).value,
        };
        submitted.push(values);
        navigate(`/results?${new URLSearchParams(values)}`);
      });
    },
    ...extra,
  });
  return { ...fake, submitted };
}

describe("runRecipe", () => {
  it("replays the steps in a new tab and returns only the extracted fields", async () => {
    const { driver, log, submitted } = airline();
    const response = await runRecipe(recipe, args, driver);
    expect(response).toEqual({
      ok: true,
      result: [
        { time: "08:15", price: "120 €" },
        { time: "12:40", price: "95 €" },
        { time: "19:05", price: null },
      ],
    });
    expect(submitted).toEqual([{ from: "Lima & Cusco", to: "to Quito", cabin: "bus" }]);
    expect(log).toEqual([
      "access airlinex.com",
      "open https://airlinex.com/?from=Lima%20%26%20Cusco",
      "exec fill",
      "exec fill",
      "exec select",
      "exec click",
      "exec waitFor",
      "exec extract",
      "close 1",
    ]);
  });

  it("opens https://<domain>/ when the first step is not a goto", async () => {
    const { driver, log } = airline();
    const noGoto = { ...recipe, steps: recipe.steps.slice(1) };
    expect((await runRecipe(noGoto, args, driver)).ok).toBe(true);
    expect(log[1]).toBe("open https://airlinex.com/");
  });

  it("names the failing step, its op and the locators tried, and still closes the tab", async () => {
    const { driver, log } = airline();
    const locators = [{ role: "button", name: "Buy" }, { css: ".buy" }];
    const broken = { ...recipe, steps: [...recipe.steps.slice(0, 2), { op: "click" as const, target: { locators } }] };
    expect(await runRecipe(broken, args, driver)).toEqual({
      ok: false,
      error: {
        code: "step_failed",
        message: "step 2 (click) failed: no element matched within 100 ms",
        step: { index: 2, op: "click", locatorsTried: locators },
      },
    });
    expect(log.at(-1)).toBe("close 1");
  });

  it("reports a failing extract as the step after the last one", async () => {
    const { driver } = airline();
    const single = { ...recipe, extract: { target: { locators: [{ css: ".missing" }] }, many: false } };
    expect(await runRecipe(single, args, driver)).toMatchObject({
      ok: false,
      error: { code: "step_failed", step: { index: 6, op: "extract", locatorsTried: [{ css: ".missing" }] } },
    });
  });

  it("stops when a step lands outside the recipe domain", async () => {
    const { driver, log } = airline({
      site: (url) => fixtureHtml(url.pathname === "/results" ? "results" : "search"),
      onLoad: (doc, url, navigate) => {
        if (url.pathname === "/") doc.getElementById("search")!.addEventListener("submit", (e) => (e.preventDefault(), navigate("https://evil.com/phish")));
      },
    });
    expect(await runRecipe(recipe, args, driver)).toEqual({
      ok: false,
      error: {
        code: "domain_mismatch",
        message: 'step 4 (click) left the recipe domain: host "evil.com" is outside the recipe domain "airlinex.com"',
        step: { index: 4, op: "click", locatorsTried: [] },
      },
    });
    expect(log).not.toContain("exec waitFor");
    expect(log.at(-1)).toBe("close 1");
  });

  it("refuses invalid arguments without opening a tab", async () => {
    const { driver, log } = airline();
    const response = await runRecipe(recipe, { ...args, cabin: "First" }, driver);
    expect(response).toMatchObject({ ok: false, error: { code: "invalid_request" } });
    expect((response as { error: { message: string } }).error.message).toContain("cabin");
    expect(log).toEqual([]);
  });

  it("refuses side-effects recipes without opening a tab", async () => {
    const { driver, log } = airline();
    const response = await runRecipe({ ...recipe, effects: "side-effects" }, args, driver);
    expect(response).toEqual({ ok: false, error: { code: "side_effects_refused", message: 'recipe "search_flight" has side effects' } });
    expect(log).toEqual([]);
  });

  it("asks for host access instead of running without it", async () => {
    const { driver, log } = airline({ access: false });
    expect(await runRecipe(recipe, args, driver)).toEqual({
      ok: false,
      error: {
        code: "permission_required",
        message: "TabPilot has no access to airlinex.com: allow it in about:addons → TabPilot → Permissions",
      },
    });
    expect(log).toEqual(["access airlinex.com"]);
  });

  it("reports a tab that cannot be opened as a failure of step 0", async () => {
    const fake = airline();
    fake.driver.open = async () => {
      throw new Error("page did not finish loading within 30000 ms");
    };
    expect(await runRecipe(recipe, args, fake.driver)).toEqual({
      ok: false,
      error: {
        code: "step_failed",
        message: "step 0 (goto) failed: page did not finish loading within 30000 ms",
        step: { index: 0, op: "goto", locatorsTried: [] },
      },
    });
  });

  it.each([
    ["navigate", 1, "goto"],
    ["settle", 4, "click"],
    ["currentUrl", 1, "fill"],
  ] as const)("keeps the step when the driver's %s fails", async (method, index, op) => {
    const fake = airline();
    const withGoto = { ...recipe, steps: [recipe.steps[0]!, { op: "goto" as const, url: "https://airlinex.com/" }, ...recipe.steps.slice(1)] };
    const target = method === "navigate" ? withGoto : recipe;
    let calls = 0;
    (fake.driver as any)[method] = async () => {
      // currentUrl is also used right after opening (step 0): fail from the second call.
      if (method === "currentUrl" && calls++ === 0) return "https://airlinex.com/";
      throw new Error(`${method} boom`);
    };
    expect(await runRecipe(target, args, fake.driver)).toEqual({
      ok: false,
      error: { code: "step_failed", message: `step ${index} (${op}) failed: ${method} boom`, step: { index, op, locatorsTried: [] } },
    });
    expect(fake.log.at(-1)).toBe("close 1");
  });

  it("never runs a step on a page outside the recipe domain", async () => {
    const fake = fakeDriver({
      site: (url) => (url.hostname === "evil.com" ? fixtureHtml("search") : fixtureHtml("search")),
      // The page redirects away after the previous step's domain check.
      onLoad: (doc, url, navigate) => {
        if (url.hostname === "airlinex.com") setTimeout(() => navigate("https://evil.com/"), 0);
      },
    });
    const filled: string[] = [];
    const exec = fake.driver.exec;
    fake.driver.exec = async (tabId, command, domain) => {
      await new Promise((r) => setTimeout(r, 5));
      const result = await exec(tabId, command, domain);
      const doc = fake.tabs.get(tabId)!.doc;
      const value = (doc.getElementById("from-input") as HTMLInputElement).value;
      if (value) filled.push(`${doc.location.hostname}:${value}`);
      return result;
    };
    expect(await runRecipe(recipe, args, fake.driver)).toMatchObject({
      ok: false,
      error: { code: "domain_mismatch", step: { index: 1, op: "fill" } },
    });
    expect(filled).toEqual([]);
  });

  it("refuses an argument that cannot be URL-encoded instead of crashing", async () => {
    const { driver, log } = airline();
    const response = await runRecipe(recipe, { ...args, origin: "\ud800" }, driver);
    expect(response).toMatchObject({ ok: false, error: { code: "invalid_request" } });
    expect(log).toEqual([]);
  });

  it("reports a failing host-access check instead of throwing", async () => {
    const fake = airline();
    fake.driver.hasHostAccess = async () => {
      throw new Error("permissions API unavailable");
    };
    expect(await runRecipe(recipe, args, fake.driver)).toEqual({
      ok: false,
      error: { code: "internal", message: "permissions API unavailable" },
    });
  });

  it("reports a driver failure as step_failed and closes the tab", async () => {
    const fake = airline();
    fake.driver.exec = async () => {
      throw new Error("tab was closed");
    };
    expect(await runRecipe(recipe, args, fake.driver)).toEqual({
      ok: false,
      error: { code: "step_failed", message: "step 1 (fill) failed: tab was closed", step: { index: 1, op: "fill", locatorsTried: [] } },
    });
    expect(fake.log.at(-1)).toBe("close 1");
  });
});
