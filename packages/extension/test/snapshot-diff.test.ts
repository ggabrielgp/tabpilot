import { describe, expect, it } from "vitest";
import type { PageSnapshot, SnapshotElement } from "../lib/live-snapshot.js";
import {
  DIFF_MAX_CHANGE_RATIO,
  diffSnapshots,
  isDiffWorthSending,
  pickSnapshotOptions,
} from "../lib/snapshot-diff.js";

const el = (ref: string, extra: Partial<SnapshotElement> = {}): SnapshotElement => ({
  ref,
  role: "button",
  name: `Button ${ref}`,
  ...extra,
});

const snap = (revision: number, elements: SnapshotElement[], extra: Partial<PageSnapshot> = {}): PageSnapshot => ({
  untrustedPageData: true,
  revision,
  documentId: "doc1",
  url: "https://example.com/",
  title: "Example",
  elementCount: elements.length,
  elements,
  ...extra,
});

describe("diffSnapshots", () => {
  it("reports added elements whole, removed elements by ref and changed elements as ref plus changed fields", () => {
    const base = snap(3, [el("e1"), el("e2", { value: "a" }), el("e3", { checked: false }), el("e4")]);
    const next = snap(4, [el("e1"), el("e2", { value: "ab" }), el("e3", { checked: true }), el("e5", { name: "New" })]);

    expect(diffSnapshots(base, next)).toEqual({
      untrustedPageData: true,
      kind: "diff",
      documentId: "doc1",
      baseRevision: 3,
      revision: 4,
      elementCount: 4,
      added: [{ ref: "e5", role: "button", name: "New" }],
      removed: ["e4"],
      changed: [
        { ref: "e2", value: "ab" },
        { ref: "e3", checked: true },
      ],
    });
  });

  it("marks a field that disappeared with null and nests no unchanged fields", () => {
    const base = snap(1, [el("e1", { value: "x", placeholder: "p" })]);
    const next = snap(2, [el("e1", { placeholder: "p" })]);
    expect(diffSnapshots(base, next).changed).toEqual([{ ref: "e1", value: null }]);
  });

  it("detects changed array and object fields (options, bbox) and nothing when they are equal", () => {
    const base = snap(1, [el("e1", { options: ["a", "b"], bbox: { x: 1, y: 2, w: 3, h: 4 } })]);
    const same = snap(2, [el("e1", { options: ["a", "b"], bbox: { x: 1, y: 2, w: 3, h: 4 } })]);
    expect(diffSnapshots(base, same).changed).toBeUndefined();

    const moved = snap(3, [el("e1", { options: ["a", "b", "c"], bbox: { x: 1, y: 9, w: 3, h: 4 } })]);
    expect(diffSnapshots(base, moved).changed).toEqual([
      { ref: "e1", options: ["a", "b", "c"], bbox: { x: 1, y: 9, w: 3, h: 4 } },
    ]);
  });

  it("is minimal when nothing changed and includes url/title only when they differ", () => {
    const base = snap(1, [el("e1")]);
    expect(diffSnapshots(base, snap(2, [el("e1")]))).toEqual({
      untrustedPageData: true,
      kind: "diff",
      documentId: "doc1",
      baseRevision: 1,
      revision: 2,
      elementCount: 1,
    });
    const routed = diffSnapshots(base, snap(2, [el("e1")], { url: "https://example.com/next", title: "Next" }));
    expect(routed).toMatchObject({ url: "https://example.com/next", title: "Next" });
  });

  it("carries the truncated flag of the current snapshot", () => {
    const base = snap(1, [el("e1")]);
    expect(diffSnapshots(base, snap(2, [el("e1")], { truncated: true })).truncated).toBe(true);
    expect(diffSnapshots(base, snap(2, [el("e1")], { truncated: false })).truncated).toBeUndefined();
  });
});

describe("isDiffWorthSending", () => {
  const many = (n: number, mutate?: (i: number) => Partial<SnapshotElement>) =>
    Array.from({ length: n }, (_, i) => el(`e${i + 1}`, { name: `Product ${i + 1} long descriptive name`, ...mutate?.(i) }));

  it("accepts a small change on a big page and an unchanged page", () => {
    const base = snap(1, many(50));
    const next = snap(2, many(50, (i) => (i === 7 ? { value: "x" } : {})));
    expect(isDiffWorthSending(diffSnapshots(base, next), base, next)).toBe(true);
    const same = snap(2, many(50));
    expect(isDiffWorthSending(diffSnapshots(base, same), base, same)).toBe(true);
  });

  it(`rejects a diff that touches more than ${DIFF_MAX_CHANGE_RATIO * 100}% of the elements`, () => {
    const base = snap(1, many(50));
    const next = snap(2, many(50, (i) => (i < 25 ? { value: "x" } : {})));
    expect(isDiffWorthSending(diffSnapshots(base, next), base, next)).toBe(false);
  });

  it("rejects a diff that is not clearly smaller than the full snapshot", () => {
    // 3 of 10 elements change (30% < 40%) but they carry big values, so the diff rivals the full snapshot.
    const base = snap(1, many(10));
    const big = "v".repeat(400);
    const next = snap(2, many(10, (i) => (i < 3 ? { value: big } : {})));
    expect(isDiffWorthSending(diffSnapshots(base, next), base, next)).toBe(false);
  });
});

describe("pickSnapshotOptions", () => {
  it("copies only the options that are set", () => {
    expect(pickSnapshotOptions({})).toEqual({});
    expect(pickSnapshotOptions({ includeBbox: true, mode: "full", includeText: false })).toEqual({
      includeBbox: true,
      mode: "full",
      includeText: false,
    });
  });
});

describe("diffSnapshots loading flag (S7)", () => {
  it("carries loading: true when the next snapshot was taken while the page was loading", () => {
    const base = snap(1, [el("e1")]);
    expect(diffSnapshots(base, snap(2, [el("e1")], { loading: true })).loading).toBe(true);
  });

  it("omits loading when the next snapshot is settled", () => {
    const base = snap(1, [el("e1")], { loading: true });
    expect("loading" in diffSnapshots(base, snap(2, [el("e1")]))).toBe(false);
  });
});
