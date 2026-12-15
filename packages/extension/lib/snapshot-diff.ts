import type { PageSnapshot, SnapshotElement, SnapshotOptions } from "./live-snapshot.js";

/**
 * Snapshot diffs (S6). Pure data: no DOM access, so it is trivially testable and cheap to bundle.
 *
 * `browser_act` answers with a diff against the last snapshot revision the agent received for
 * the tab. Elements keep their ref across snapshots of one document, so a diff names elements
 * by ref: `added` carries whole elements, `removed` lists refs, `changed` lists a ref plus only
 * the fields that differ (a field that disappeared is `null`).
 */

/** A diff is only sent while at most this share of the elements was added, removed or changed. */
export const DIFF_MAX_CHANGE_RATIO = 0.4;
/** A diff is only sent while its JSON is at most this share of the full snapshot's JSON. */
export const DIFF_MAX_SIZE_RATIO = 0.6;

/** The snapshot the agent is known to hold: which document and which revision of it. */
export interface SnapshotBaseRef {
  documentId: string;
  revision: number;
}

export type SnapshotElementChange = { ref: string; [field: string]: unknown };

export interface SnapshotDiff {
  untrustedPageData: true;
  kind: "diff";
  /** Internal, stripped by the Agent Space before the agent sees it. */
  documentId?: string;
  baseRevision: number;
  revision: number;
  /** Only when it differs from the base snapshot (e.g. a client-side route change). */
  url?: string;
  title?: string;
  /** Element count of the whole current snapshot, not of the diff. */
  elementCount: number;
  /** The page was still loading or changing when this snapshot was taken (S7). */
  loading?: true;
  truncated?: true;
  added?: SnapshotElement[];
  removed?: string[];
  changed?: SnapshotElementChange[];
  /** Only present when the caller asked for page text explicitly. */
  text?: string;
}

const FIELDS: ReadonlyArray<Exclude<keyof SnapshotElement, "ref">> = [
  "role",
  "tag",
  "name",
  "type",
  "value",
  "isPassword",
  "checked",
  "disabled",
  "placeholder",
  "href",
  "options",
  "bbox",
];

const sameValue = (a: unknown, b: unknown): boolean =>
  a === b || (typeof a === "object" && typeof b === "object" && JSON.stringify(a) === JSON.stringify(b));

function changesOf(before: SnapshotElement, after: SnapshotElement): SnapshotElementChange | null {
  const change: SnapshotElementChange = { ref: after.ref };
  let any = false;
  for (const field of FIELDS) {
    if (!sameValue(before[field], after[field])) {
      change[field] = after[field] === undefined ? null : after[field];
      any = true;
    }
  }
  return any ? change : null;
}

/** Computes what changed between two snapshots of the same document and options shape. */
export function diffSnapshots(base: PageSnapshot, next: PageSnapshot): SnapshotDiff {
  const before = new Map(base.elements.map((el) => [el.ref, el]));
  const nextRefs = new Set<string>();
  const added: SnapshotElement[] = [];
  const changed: SnapshotElementChange[] = [];
  for (const el of next.elements) {
    nextRefs.add(el.ref);
    const prev = before.get(el.ref);
    if (!prev) {
      added.push(el);
      continue;
    }
    const change = changesOf(prev, el);
    if (change) changed.push(change);
  }
  const removed = base.elements.filter((el) => !nextRefs.has(el.ref)).map((el) => el.ref);

  return {
    untrustedPageData: true,
    kind: "diff",
    ...(next.documentId !== undefined ? { documentId: next.documentId } : {}),
    baseRevision: base.revision,
    revision: next.revision,
    ...(next.url !== base.url ? { url: next.url } : {}),
    ...(next.title !== base.title ? { title: next.title } : {}),
    elementCount: next.elementCount,
    ...(next.loading ? { loading: true as const } : {}),
    ...(next.truncated ? { truncated: true as const } : {}),
    ...(added.length > 0 ? { added } : {}),
    ...(removed.length > 0 ? { removed } : {}),
    ...(changed.length > 0 ? { changed } : {}),
  };
}

/**
 * Whether sending `diff` instead of the full snapshot is worth it. A large change or a diff that
 * is not clearly smaller than the full snapshot falls back to the full snapshot.
 */
export function isDiffWorthSending(diff: SnapshotDiff, base: PageSnapshot, next: PageSnapshot): boolean {
  const operations = (diff.added?.length ?? 0) + (diff.removed?.length ?? 0) + (diff.changed?.length ?? 0);
  if (operations === 0) return true;
  const universe = Math.max(base.elements.length, next.elements.length);
  if (operations > universe * DIFF_MAX_CHANGE_RATIO) return false;
  const diffBytes = JSON.stringify(diff).length;
  const fullBytes = JSON.stringify({ ...next, text: undefined }).length;
  return diffBytes <= fullBytes * DIFF_MAX_SIZE_RATIO;
}

/** Copies only the snapshot-shaping options that are set, so messages stay minimal. */
export function pickSnapshotOptions(source: SnapshotOptions): SnapshotOptions {
  const out: SnapshotOptions = {};
  if (source.maxElements !== undefined) out.maxElements = source.maxElements;
  if (source.includeText !== undefined) out.includeText = source.includeText;
  if (source.includeBbox !== undefined) out.includeBbox = source.includeBbox;
  if (source.interactiveOnly !== undefined) out.interactiveOnly = source.interactiveOnly;
  if (source.mode !== undefined) out.mode = source.mode;
  return out;
}
