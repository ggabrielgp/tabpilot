import { describe, expect, it } from "vitest";
import { RecipeSchema, fillTemplate, navigationUrlProblem, recipeArgsSchema } from "../src/index.js";

const recipe = RecipeSchema.parse({
  version: 0,
  name: "search",
  description: "Search",
  domain: "example.com",
  effects: "read-only",
  params: {
    q: { type: "string" },
    day: { type: "string", format: "date" },
    when: { type: "string", format: "date-time" },
    mail: { type: "string", format: "email" },
    free: { type: "string", format: "custom-thing" },
    cabin: { type: "string", enum: ["economy", "business"] },
    adults: { type: "number", enum: [1, 2] },
    flexible: { type: "boolean" },
  },
  steps: [{ op: "goto", url: "https://example.com/?q={q}" }],
  extract: { target: { locators: [{ css: "h1" }] } },
});

const good = {
  q: "a b&c",
  day: "2026-12-24",
  when: "2026-12-24T10:00:00Z",
  mail: "a@b.co",
  free: "anything",
  cabin: "economy",
  adults: 2,
  flexible: true,
};

describe("recipeArgsSchema", () => {
  it("accepts arguments matching every param", () => {
    expect(recipeArgsSchema(recipe).parse(good)).toEqual(good);
  });

  it.each([
    ["missing param", { ...good, q: undefined }, "q"],
    ["wrong type", { ...good, adults: "2" }, "adults"],
    ["string enum", { ...good, cabin: "first" }, "cabin"],
    ["number enum", { ...good, adults: 3 }, "adults"],
    ["date format", { ...good, day: "24/12/2026" }, "day"],
    ["date-time format", { ...good, when: "2026-12-24" }, "when"],
    ["email format", { ...good, mail: "nope" }, "mail"],
  ])("rejects %s", (_, args, field) => {
    const result = recipeArgsSchema(recipe).safeParse(args);
    expect(result.success).toBe(false);
    expect(result.error!.issues.map((i) => i.path.join("."))).toContain(field);
  });

  it("rejects strings that are not well-formed Unicode", () => {
    const result = recipeArgsSchema(recipe).safeParse({ ...good, q: "a\ud800b" });
    expect(result.success).toBe(false);
    expect(result.error!.issues.map((i) => i.path.join("."))).toContain("q");
  });

  it("rejects unknown arguments", () => {
    const result = recipeArgsSchema(recipe).safeParse({ ...good, extra: 1 });
    expect(result.success).toBe(false);
    expect(result.error!.issues[0]!.code).toBe("unrecognized_keys");
  });
});

describe("fillTemplate", () => {
  it("substitutes params as plain text in values", () => {
    expect(fillTemplate("{q} for {adults} ({flexible})", good)).toBe("a b&c for 2 (true)");
  });

  it("URL-encodes substituted values in URLs", () => {
    expect(fillTemplate("https://example.com/?q={q}#{cabin}", { ...good, q: "evil.com/?x=1&y" }, { encode: true })).toBe(
      "https://example.com/?q=evil.com%2F%3Fx%3D1%26y#economy",
    );
  });

  it("does not re-expand placeholders that appear inside substituted values", () => {
    expect(fillTemplate("{q}-{cabin}", { ...good, q: "{cabin}" })).toBe("{cabin}-economy");
  });

  it("throws on a placeholder with no argument", () => {
    expect(() => fillTemplate("{missing}", good)).toThrow("no argument for placeholder {missing}");
  });
});

describe("navigationUrlProblem", () => {
  it.each(["https://example.com/", "http://www.example.com/a?b=c", "https://EXAMPLE.com/x"])("accepts %s", (url) => {
    expect(navigationUrlProblem(url, "example.com")).toBeUndefined();
  });

  it.each([
    ["https://evil.com/", 'host "evil.com" is outside the recipe domain "example.com"'],
    ["https://example.com.evil.com/", 'host "example.com.evil.com" is outside the recipe domain "example.com"'],
    ["about:blank", "url must be an absolute http(s) URL"],
    ["javascript:alert(1)", "url must be an absolute http(s) URL"],
    ["not a url", "url must be an absolute http(s) URL"],
  ])("rejects %s", (url, message) => {
    expect(navigationUrlProblem(url, "example.com")).toBe(message);
  });
});
