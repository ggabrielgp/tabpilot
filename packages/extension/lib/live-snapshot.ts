import {
  accessibleName,
  isSelfVisible,
  isVisible,
  labelTexts,
  layoutBoxHost,
  normalize,
  parentAcrossBoundaries,
  queryDeep,
  roleOf,
  sameOriginFrameDoc,
} from "./locate.js";

/**
 * Compact, prompt-injection-hardened DOM snapshot and ref registry (S2, S4, S6, S7).
 * Pure DOM TypeScript: runs identically inside extension content scripts and Vitest/jsdom.
 *
 * Refs are stable for the lifetime of one document: the registry remembers which ref each
 * element got and only allocates new refs for new elements. Each snapshot carries a
 * per-document `revision` so the actor can answer with a diff against a known base (S6).
 * By default a snapshot is compact: interactive elements only, no bbox, empty/default
 * fields omitted (S7). `mode: "full"` (or `includeBbox: true` with `interactiveOnly: false`)
 * restores the original verbose output.
 */

export const DEFAULT_MAX_ELEMENTS = 150;
export const MAX_SNAPSHOT_TEXT_CHARS = 4_000;
/** Appended to page text that was cut at the cap (S1), so the agent knows more exists. */
export const TEXT_TRUNCATION_MARK = " […truncated]";
/** Chars of header/footer text kept next to a large main region when the page text is capped (S1). */
const CHROME_TEXT_MIN_CHARS = 1_000;
/** A region needs at least this much text to be taken as the page's main content. */
const MIN_MAIN_REGION_CHARS = 100;
const REGION_PROBE_CHARS = 1_500;
const CHROME_SELECTOR =
  'header, footer, nav, aside, [role="banner"], [role="contentinfo"], [role="navigation"], [role="complementary"]';
/** Quiet window after the last DOM change during which a snapshot still reports `loading` (S7). */
export const DEFAULT_PAGE_QUIET_MS = 300;
/** How long a `beforeunload` keeps a navigation counted as pending. */
export const DEFAULT_NAVIGATION_GRACE_MS = 2_000;
export const MAX_SELECT_OPTIONS = 30;
export const MAX_HREF_CHARS = 200;
export const MAX_NAME_CHARS = 200;
export const MAX_VALUE_CHARS = 500;
/** Highest ref number the protocol accepts (`e99999`, see LiveRefSchema). */
export const MAX_REF_NUMBER = 99_999;

const SKIPPED_TAGS = new Set(["script", "style", "noscript", "template", "datalist"]);
const INTERACTIVE_ROLES = new Set([
  "button",
  "link",
  "textbox",
  "searchbox",
  "combobox",
  "listbox",
  "option",
  "checkbox",
  "radio",
  "switch",
  "tab",
  "menuitem",
]);
const CLICKABLE_ROLES = new Set(["button", "link", "menuitem", "tab"]);
const BARE_PRICE_RE = /^[$€£¥]?\s*[\d.,]+(?:\s*(?:CLP|USD|ARS|MXN))?$/i;
const GENERIC_ALT_RE = /^(?:icon|icono|logo|image|imagen|img|photo|foto|picture|placeholder)$/i;
const NON_TEXT_INPUT_TYPES = new Set(["button", "submit", "reset", "image", "checkbox", "radio", "file", "hidden"]);
const CANDIDATE_SELECTOR =
  'a[href], button, input, textarea, select, [contenteditable="true"], [contenteditable=""], [role], [aria-selected], h1, h2, h3, h4, h5, h6';

type LayoutElement = Element & {
  checkVisibility?: (options?: Record<string, boolean>) => boolean;
};

export interface SnapshotBBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface SnapshotElement {
  ref: string;
  role: string;
  /** Omitted in compact snapshots when it equals `role`. */
  tag?: string;
  /** Omitted in compact snapshots when empty. */
  name?: string;
  type?: string;
  value?: string;
  isPassword?: true;
  checked?: boolean;
  disabled?: boolean;
  placeholder?: string;
  href?: string;
  options?: string[];
  bbox?: SnapshotBBox;
}

export interface SnapshotSelectionField {
  ref: string;
  role: string;
  name?: string;
  options?: string[];
  value?: string;
}

export interface PageSnapshot {
  untrustedPageData: true;
  /** Per-document snapshot counter; refs stay stable while the document lives. */
  revision: number;
  /**
   * Identifies the document the refs belong to. Internal: the Agent Space strips it before the
   * snapshot reaches the agent and uses it to tell whether a base revision is still valid.
   */
  documentId?: string;
  url: string;
  title: string;
  elementCount: number;
  /** True while the page is still loading or changing (S7): readyState is not complete or the DOM changed within the quiet window. Omitted otherwise. */
  loading?: true;
  /** Always present in full-format snapshots; omitted in compact snapshots when false. */
  truncated?: boolean;
  elements: SnapshotElement[];
  selectionFields?: SnapshotSelectionField[];
  text?: string;
}

export interface SnapshotOptions {
  maxElements?: number;
  /** Page text cap behavior is unchanged; default true for full snapshots. */
  includeText?: boolean;
  /** Include each element's bounding box. Default false (compact). */
  includeBbox?: boolean;
  /** Only links, buttons, fields and other interactive elements (no headings). Default true. */
  interactiveOnly?: boolean;
  /** `"full"` restores the original verbose output (all candidates, bbox, every field). */
  mode?: "compact" | "full";
}

export interface ResolvedSnapshotOptions {
  maxElements: number;
  includeBbox: boolean;
  interactiveOnly: boolean;
  /** True when elements keep every field (original output); false for the slim compact shape. */
  verbose: boolean;
}

/**
 * Resolves snapshot options. Compact is the default. `mode: "full"` selects the original
 * output; so does passing both `includeBbox: true` and `interactiveOnly: false` without a mode.
 */
export function resolveSnapshotOptions(options: SnapshotOptions = {}): ResolvedSnapshotOptions {
  const verbose =
    options.mode === "full" ||
    (options.mode === undefined && options.includeBbox === true && options.interactiveOnly === false);
  return {
    maxElements: Math.max(0, options.maxElements ?? DEFAULT_MAX_ELEMENTS),
    includeBbox: options.includeBbox ?? verbose,
    interactiveOnly: options.interactiveOnly ?? !verbose,
    verbose,
  };
}

/** Stable key of everything that shapes element output; a diff is only valid between equal keys. */
export function snapshotShapeKey(options: SnapshotOptions = {}): string {
  const r = resolveSnapshotOptions(options);
  return `${r.maxElements}|${r.includeBbox ? 1 : 0}|${r.interactiveOnly ? 1 : 0}|${r.verbose ? 1 : 0}`;
}

export interface RefRegistry {
  /** Resolves a ref to its element, or null when it left the page. */
  get(ref: string): Element | null;
  /** Returns the element's stable ref, allocating a new one only the first time it is seen. */
  refFor(el: Element): string;
  /** Makes sure `count` more refs fit; when they would not, forgets every ref (new ref epoch). */
  reserve(count: number): void;
  /** Drops entries whose element left the document. Refs of live elements are untouched. */
  prune(): void;
  /** Identity of the current ref epoch (one per document, new after `clear`). */
  documentId(): string;
  /** Bumps and returns the snapshot revision of the current epoch (starts at 1). */
  nextRevision(): number;
  /** Forgets all refs and starts a new epoch with a new documentId and revision counter. */
  clear(): void;
  size(): number;
}

function newDocumentId(): string {
  return Math.random().toString(36).slice(2, 10).padEnd(8, "0");
}

export function createRefRegistry(): RefRegistry {
  let byRef = new Map<string, Element>();
  let byElement = new WeakMap<Element, string>();
  let counter = 0;
  let revision = 0;
  let documentId = newDocumentId();

  const reset = () => {
    byRef = new Map();
    byElement = new WeakMap();
    counter = 0;
    revision = 0;
    documentId = newDocumentId();
  };

  return {
    get(ref: string): Element | null {
      const el = byRef.get(ref);
      if (!el || !el.isConnected) return null;
      return el;
    },
    refFor(el: Element): string {
      let ref = byElement.get(el);
      if (ref === undefined) {
        ref = `e${++counter}`;
        byElement.set(el, ref);
      }
      byRef.set(ref, el);
      return ref;
    },
    reserve(count: number): void {
      if (counter + count > MAX_REF_NUMBER) reset();
    },
    prune(): void {
      for (const [ref, el] of byRef) {
        if (!el.isConnected) byRef.delete(ref);
      }
    },
    documentId(): string {
      return documentId;
    },
    nextRevision(): number {
      return ++revision;
    },
    clear: reset,
    size(): number {
      return byRef.size;
    },
  };
}

/** True when element is inside TabPilot's own glass-box overlay UI. */
export function isTabPilotUi(el: Element): boolean {
  return el.closest('[data-tabpilot-ui="true"]') !== null;
}

function isOverlayNode(node: Node | null): boolean {
  if (!node) return false;
  if (node.nodeType === 1) return isTabPilotUi(node as Element);
  if (node.parentElement) return isTabPilotUi(node.parentElement);
  return false;
}

/** True unless the mutation only touched TabPilot's own overlay UI. */
export function isNonOverlayMutation(record: MutationRecord): boolean {
  if (isOverlayNode(record.target)) return false;
  if (record.type === "childList") {
    const changed = [...Array.from(record.addedNodes), ...Array.from(record.removedNodes)];
    if (changed.length > 0 && changed.every(isOverlayNode)) return false;
  }
  return true;
}

export interface PageActivityOptions {
  /** DOM quiet window that ends `loading` (default DEFAULT_PAGE_QUIET_MS). */
  quietMs?: number;
  /** How long a `beforeunload` counts as a pending navigation (default DEFAULT_NAVIGATION_GRACE_MS). */
  navigationGraceMs?: number;
}

/**
 * Tracks whether the page is still loading or changing (S2, S7): the time of the last DOM change
 * outside the TabPilot overlay, `document.readyState` and a pending navigation. It observes from the
 * moment it is created, so create it when the content script starts.
 */
export interface PageActivity {
  readonly quietMs: number;
  /** Milliseconds since the last DOM change (Infinity when none was seen). */
  quietForMs(): number;
  /** True while readyState is not complete or the DOM changed within the quiet window. */
  isLoading(): boolean;
  /** True shortly after the page announced it is unloading (`beforeunload`). */
  isNavigationPending(): boolean;
  dispose(): void;
}

const ACTIVITY_ATTRIBUTES = ["hidden", "aria-hidden", "aria-busy", "open", "disabled"];

export function createPageActivity(doc: Document, options: PageActivityOptions = {}): PageActivity {
  const quietMs = Math.max(0, options.quietMs ?? DEFAULT_PAGE_QUIET_MS);
  const graceMs = Math.max(0, options.navigationGraceMs ?? DEFAULT_NAVIGATION_GRACE_MS);
  const view = doc.defaultView;
  const ObserverCtor = view?.MutationObserver ?? globalThis.MutationObserver;
  const root = doc.documentElement;
  let lastChangeAt: number | null = null;
  let navigationUntil = 0;

  const observer =
    root && typeof ObserverCtor === "function"
      ? new ObserverCtor((records) => {
          if (records.some(isNonOverlayMutation)) lastChangeAt = Date.now();
        })
      : null;
  observer?.observe(root, {
    childList: true,
    subtree: true,
    characterData: true,
    attributes: true,
    attributeFilter: ACTIVITY_ATTRIBUTES,
  });
  /** Records are delivered asynchronously; fold in the ones still queued before answering. */
  const flush = () => {
    const pending = observer?.takeRecords() ?? [];
    if (pending.some(isNonOverlayMutation)) lastChangeAt = Date.now();
  };
  const onUnload = () => {
    navigationUntil = Date.now() + graceMs;
  };
  view?.addEventListener("beforeunload", onUnload);

  const quietForMs = (): number => {
    flush();
    return lastChangeAt === null ? Number.POSITIVE_INFINITY : Date.now() - lastChangeAt;
  };
  return {
    quietMs,
    quietForMs,
    isLoading: () => doc.readyState !== "complete" || quietForMs() < quietMs,
    isNavigationPending: () => Date.now() < navigationUntil,
    dispose() {
      observer?.disconnect();
      view?.removeEventListener("beforeunload", onUnload);
    },
  };
}

/** Security (S2, S4): case-insensitive, whitespace-trimmed password input detection. */
export function isPasswordInput(el: Element): boolean {
  if (el.localName !== "input") return false;
  const attrType = (el.getAttribute("type") ?? "").trim().toLowerCase();
  const propType = ((el as HTMLInputElement).type ?? "").trim().toLowerCase();
  return attrType === "password" || propType === "password";
}

function hasVisibleLayout(el: Element): boolean {
  if (typeof (el as LayoutElement).checkVisibility !== "function") return true;
  const rect = layoutBoxHost(el).getBoundingClientRect();
  const view = el.ownerDocument.defaultView;
  if (rect.width === 0 && rect.height === 0) return false;
  return rect.right + (view?.scrollX ?? 0) > 0 && rect.bottom + (view?.scrollY ?? 0) > 0;
}

/**
 * A box with no size whose content overflows visibly (a wrapper of absolutely positioned or floated
 * children, or a `display: contents` wrapper) still renders its descendants: they are judged on
 * their own, not dropped with the wrapper. A clipping box of zero size hides them.
 */
function rendersOverflowingChildren(el: Element): boolean {
  const view = el.ownerDocument.defaultView;
  if (!view) return false;
  const style = view.getComputedStyle(el);
  if (style.display === "contents") return true;
  const rect = el.getBoundingClientRect();
  if (rect.width !== 0 || rect.height !== 0) return false;
  return ![style.overflow, style.overflowX, style.overflowY].some((v) => v === "hidden" || v === "clip");
}

/** True when an ancestor clips this element to zero width or height (e.g. rc-select ARIA mirrors). */
function isElementOrAncestorZeroClipped(el: Element | null, clipCache?: WeakMap<Element, boolean>): boolean {
  if (!el) return false;
  if (typeof (el as LayoutElement).checkVisibility !== "function") return false;
  if (clipCache?.has(el)) return clipCache.get(el)!;

  const view = el.ownerDocument.defaultView;
  let clipped = false;
  if (view) {
    const style = view.getComputedStyle(el);
    const clippedX = style.overflowX === "hidden" || style.overflowX === "clip" || style.overflow === "hidden";
    const clippedY = style.overflowY === "hidden" || style.overflowY === "clip" || style.overflow === "hidden";
    if (clippedX || clippedY) {
      const rect = el.getBoundingClientRect();
      if ((clippedX && rect.width === 0) || (clippedY && rect.height === 0)) {
        clipped = true;
      }
    }
  }
  if (!clipped) {
    clipped = isElementOrAncestorZeroClipped(parentAcrossBoundaries(el), clipCache);
  }
  clipCache?.set(el, clipped);
  return clipped;
}

function isZeroClippedByAncestor(el: Element, clipCache?: WeakMap<Element, boolean>): boolean {
  return isElementOrAncestorZeroClipped(parentAcrossBoundaries(el), clipCache);
}

/**
 * Detects visually styled custom checkbox/radio inputs (e.g. Ant Design, MUI, Tailwind sr-only)
 * where the native <input type="checkbox|radio"> has opacity:0 or zero-size inside a visible
 * label or control wrapper. Strictly limited to checkbox/radio so hidden text traps stay blocked.
 */
function styledControlHost(
  el: Element,
  ancestorCache?: WeakMap<Element, boolean>,
  clipCache?: WeakMap<Element, boolean>,
): Element | null {
  if (el.localName !== "input") return null;
  const type = (el.getAttribute("type") ?? "").trim().toLowerCase();
  if (type !== "checkbox" && type !== "radio") return null;
  if (el.hasAttribute("hidden") || el.closest("[hidden], [inert], [aria-hidden='true']")) return null;
  const view = el.ownerDocument.defaultView;
  if (view) {
    const style = view.getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden") return null;
  }
  const host = el.closest("label") ?? el.parentElement;
  if (!host || isTabPilotUi(host)) return null;
  if (!isVisible(host, ancestorCache) || !hasVisibleLayout(host) || isZeroClippedByAncestor(host, clipCache)) return null;
  return host;
}

interface TextWalk {
  text: string;
  /** True when the walk stopped at its char budget with nodes left. */
  exhausted: boolean;
}

/**
 * Walks the visible text of `roots` in order, with the prompt-injection firewall (hidden text is
 * skipped), a single-pass visibility check, an optional char budget shared by all roots and TabPilot
 * UI exclusion. `checkAncestors` says whether the roots' ancestors still have to be checked.
 */
function walkVisibleText(roots: Node[], maxChars?: number, checkAncestors = true): TextWalk {
  const chunks: string[] = [];
  let collectedChars = 0;
  let exhausted = false;
  const budget = maxChars !== undefined ? Math.max(0, maxChars) : Number.POSITIVE_INFINITY;
  const outOfBudget = (): boolean => {
    if (collectedChars < budget) return false;
    exhausted = true;
    return true;
  };

  const walk = (cur: Node, checkAnc: boolean): void => {
    if (outOfBudget()) return;
    if (cur.nodeType === 3) {
      const text = cur.nodeValue ?? "";
      if (!text) return;
      const trimmed = text.trim();
      const parent = cur.parentElement;
      if (parent && trimmed && !hasVisibleLayout(parent)) return;
      chunks.push(text);
      if (trimmed) collectedChars += trimmed.length + 1;
      return;
    }
    if (cur.nodeType !== 1 && cur.nodeType !== 9 && cur.nodeType !== 11) return;
    if (cur.nodeType === 1) {
      const el = cur as Element;
      if (el.getAttribute("data-tabpilot-ui") === "true") return;
      if (SKIPPED_TAGS.has(el.localName)) return;
      const ok = checkAnc ? isVisible(el) : isSelfVisible(el);
      if (!ok || !(hasVisibleLayout(el) || rendersOverflowingChildren(el))) return;
      if (el.localName === "select") {
        const selected = Array.from((el as HTMLSelectElement).selectedOptions, (o) => o.textContent ?? "").join(" ");
        if (selected) {
          chunks.push(selected);
          collectedChars += selected.trim().length + 1;
        }
        return;
      }
      if (el.shadowRoot) {
        for (let child = el.shadowRoot.firstChild; child; child = child.nextSibling) {
          walk(child, false);
          if (outOfBudget()) return;
        }
      }
      if (el.localName === "iframe") {
        const frameDoc = sameOriginFrameDoc(el);
        const frameRoot = frameDoc?.body ?? frameDoc?.documentElement;
        if (frameRoot) walk(frameRoot, false);
        return;
      }
    }
    for (let child = cur.firstChild; child; child = child.nextSibling) {
      walk(child, false);
      if (outOfBudget()) return;
    }
  };

  for (const root of roots) {
    walk(root, checkAncestors);
    if (exhausted) break;
  }
  return { text: chunks.join(""), exhausted };
}

/** Visible page text with prompt-injection firewall, single-pass visibility, optional char budget, and TabPilot UI exclusion. */
export function visiblePageText(node: Node, maxChars?: number): string {
  return walkVisibleText([node], maxChars).text;
}

function isEditableContent(el: Element): boolean {
  const attr = el.getAttribute("contenteditable");
  if (attr === null) return false;
  const normalized = attr.trim().toLowerCase();
  return normalized === "" || normalized === "true";
}

function isSnapshotCandidate(el: Element, interactiveOnly: boolean): boolean {
  const tag = el.localName;
  if (tag === "a") return el.hasAttribute("href");
  if (tag === "button" || tag === "textarea" || tag === "select") return true;
  if (tag === "input") {
    const type = (el.getAttribute("type") ?? "text").trim().toLowerCase();
    return type !== "hidden";
  }
  if (/^h[1-6]$/.test(tag) && !interactiveOnly) return true;
  if (isEditableContent(el)) return true;
  const explicitRole = el.getAttribute("role")?.trim().split(/\s+/)[0]?.toLowerCase();
  if (explicitRole !== undefined && INTERACTIVE_ROLES.has(explicitRole)) return true;
  // Support ARIA-selected custom dropdown options (e.g. Ant Design .ant-select-item-option)
  return el.hasAttribute("aria-selected") && tag !== "option";
}

function visibleSelectOptions(select: HTMLSelectElement): string[] {
  const view = select.ownerDocument.defaultView;
  const out: string[] = [];
  for (const opt of Array.from(select.options)) {
    if (out.length >= MAX_SELECT_OPTIONS) break;
    if (opt.disabled || opt.hidden || opt.closest("optgroup[disabled]")) continue;
    const style = view?.getComputedStyle(opt);
    if (style && style.display === "none") continue;
    const label = normalize(opt.textContent ?? opt.label ?? opt.value);
    if (label) out.push(label);
  }
  return out;
}

const SELECTION_ITEM_CLASS = /(?:selection-item|single-?value|selected-?value)$/i;

const isSelectionItem = (el: Element): boolean => Array.from(el.classList).some((token) => SELECTION_ITEM_CLASS.test(token));

const optionText = (opt: Element): string => normalize(opt.getAttribute("aria-label") ?? "") || normalize(visiblePageText(opt));

/**
 * The chosen option of a custom select (antd, react-select, MUI and similar), whose control is a
 * role=combobox that carries no value of its own (S9): the rendered selection item next to it, the
 * option marked aria-selected in the list it controls (or the one aria-activedescendant points to),
 * or, for a combobox that is not a form field, its own text.
 */
function customSelectValue(el: Element, ancestorCache?: WeakMap<Element, boolean>): string | undefined {
  const root = el.getRootNode() as Document | ShadowRoot;
  const byId = (id: string): Element | null => root.getElementById?.(id) ?? el.ownerDocument.getElementById(id);
  const idsOf = (attr: string): Element[] =>
    (el.getAttribute(attr) ?? "")
      .split(/\s+/)
      .filter(Boolean)
      .map(byId)
      .filter((found): found is Element => found !== null);
  const joined = (texts: string[]): string | undefined => {
    const kept = texts.filter(Boolean);
    return kept.length > 0 ? kept.join(", ").slice(0, MAX_VALUE_CHARS) : undefined;
  };
  const renderedText = (items: Element[]): string | undefined =>
    joined(items.map((item) => normalize(visiblePageText(item))));

  // aria-labelledby that also names the rendered value
  const labelledValue = renderedText(idsOf("aria-labelledby").filter(isSelectionItem));
  if (labelledValue) return labelledValue;

  // rendered selection item inside the select's own container
  let scope: Element | null = el.parentElement;
  for (let depth = 0; scope && depth < 5; depth++, scope = scope.parentElement) {
    if (scope.querySelectorAll('[role="combobox"]').length > 1) break;
    const items = Array.from(scope.querySelectorAll('[class*="selection-item"], [class*="alue"]')).filter(
      (item) => isSelectionItem(item) && isVisible(item, ancestorCache),
    );
    const rendered = renderedText(items);
    if (rendered) return rendered;
  }

  // selected option of the controlled list, or the highlighted option when it is the selected one
  const lists = new Set([...idsOf("aria-controls"), ...idsOf("aria-owns")]);
  const selected = Array.from(lists).flatMap((list) => Array.from(list.querySelectorAll('[role="option"][aria-selected="true"]')));
  const active = idsOf("aria-activedescendant").filter((opt) => opt.getAttribute("aria-selected") === "true");
  const fromOptions = joined((selected.length > 0 ? selected : active).map(optionText));
  if (fromOptions) return fromOptions;

  // MUI-style combobox: a div/button that shows the chosen option as its own text
  if (el.localName !== "input" && el.localName !== "textarea") {
    const own = normalize(visiblePageText(el));
    if (own) return own.slice(0, MAX_VALUE_CHARS);
  }
  return undefined;
}

function isVisibleInside(el: Element, ancestorCache?: WeakMap<Element, boolean>): boolean {
  return !isTabPilotUi(el) && isVisible(el, ancestorCache) && hasVisibleLayout(el);
}

/** Finds a meaningful fallback label (img[alt], heading, or title) inside a clickable card. */
function findClickableFallbackLabel(
  el: Element,
  allowGenericAlt: boolean,
  ancestorCache?: WeakMap<Element, boolean>,
): string {
  let firstGenericAlt = "";
  for (const img of Array.from(el.querySelectorAll("img[alt]"))) {
    if (!isVisibleInside(img, ancestorCache)) continue;
    const alt = normalize(img.getAttribute("alt") ?? "");
    if (!alt) continue;
    if (!GENERIC_ALT_RE.test(alt)) return alt;
    if (!firstGenericAlt) firstGenericAlt = alt;
  }

  for (const heading of Array.from(el.querySelectorAll("h1, h2, h3, h4, h5, h6"))) {
    if (!isVisibleInside(heading, ancestorCache)) continue;
    const text = normalize(visiblePageText(heading));
    if (text && !BARE_PRICE_RE.test(text)) return text;
  }

  const ownTitle = normalize(el.getAttribute("title") ?? "");
  if (ownTitle && !GENERIC_ALT_RE.test(ownTitle) && !BARE_PRICE_RE.test(ownTitle)) return ownTitle;

  for (const titled of Array.from(el.querySelectorAll("[title]"))) {
    if (!isVisibleInside(titled, ancestorCache)) continue;
    const title = normalize(titled.getAttribute("title") ?? "");
    if (title && !GENERIC_ALT_RE.test(title) && !BARE_PRICE_RE.test(title)) return title;
  }

  return allowGenericAlt ? firstGenericAlt : "";
}

function enrichClickableName(
  el: Element,
  role: string,
  rawName: string,
  ancestorCache?: WeakMap<Element, boolean>,
): string {
  const tag = el.localName;
  if (tag !== "a" && tag !== "button" && !CLICKABLE_ROLES.has(role)) return rawName;
  const trimmed = rawName.trim();
  const isEmpty = trimmed === "";
  const isBarePrice = !isEmpty && BARE_PRICE_RE.test(trimmed);
  if (!isEmpty && !isBarePrice) return rawName;

  const label = findClickableFallbackLabel(el, isEmpty, ancestorCache);
  if (!label) return rawName;
  if (isEmpty || label.toLowerCase().includes(trimmed.toLowerCase())) return label;
  return `${label} — ${trimmed}`;
}

function buildSnapshotElement(
  ref: string,
  el: Element,
  visualHost: Element | null = null,
  ancestorCache?: WeakMap<Element, boolean>,
  includeBbox = true,
  verbose = true,
): SnapshotElement {
  const tag = el.localName;
  const role =
    roleOf(el) ?? (isEditableContent(el) ? "textbox" : el.hasAttribute("aria-selected") ? "option" : tag);
  const hostText = visualHost ? normalize(visiblePageText(visualHost)) : "";
  const baseName =
    accessibleName(el, ancestorCache) ||
    labelTexts(el, ancestorCache)[0] ||
    hostText ||
    (role === "option" ? normalize(visiblePageText(el)) : "");
  const rawName = enrichClickableName(el, role, baseName, ancestorCache);
  const name = rawName.length > MAX_NAME_CHARS ? rawName.slice(0, MAX_NAME_CHARS) : rawName;

  const item: SnapshotElement = { ref, role, tag, name };

  if (tag === "input") {
    const type = (el.getAttribute("type") ?? "text").trim().toLowerCase() || "text";
    item.type = type;
    if (isPasswordInput(el)) {
      item.isPassword = true;
    } else if (type === "checkbox" || type === "radio") {
      item.checked = (el as HTMLInputElement).checked;
    } else if (!NON_TEXT_INPUT_TYPES.has(type)) {
      const val = (el as HTMLInputElement).value;
      if (val !== "") item.value = val.slice(0, MAX_VALUE_CHARS);
      else if (role === "combobox") {
        const chosen = customSelectValue(el, ancestorCache);
        if (chosen !== undefined) item.value = chosen;
      }
    }
  } else if (tag === "textarea") {
    const val = (el as HTMLTextAreaElement).value;
    if (val !== "") item.value = val.slice(0, MAX_VALUE_CHARS);
  } else if (tag === "select") {
    const select = el as HTMLSelectElement;
    item.options = visibleSelectOptions(select);
    item.value = select.value;
  } else if (role === "combobox") {
    const chosen = customSelectValue(el, ancestorCache);
    if (chosen !== undefined && chosen !== name) item.value = chosen;
  } else if (role === "checkbox" || role === "radio" || role === "switch") {
    item.checked = el.getAttribute("aria-checked") === "true";
  } else if (role === "option") {
    const ariaSelected = el.getAttribute("aria-selected")?.trim().toLowerCase();
    if (ariaSelected === "true" || (ariaSelected === undefined && el.hasAttribute("selected"))) {
      item.checked = true;
    }
  } else if (isEditableContent(el)) {
    const val = normalize(visiblePageText(el));
    if (val !== "") item.value = val.slice(0, MAX_VALUE_CHARS);
  }

  if ((el as HTMLButtonElement).disabled === true || el.getAttribute("aria-disabled") === "true") {
    item.disabled = true;
  }

  const placeholder = normalize(el.getAttribute("placeholder") ?? "");
  if (placeholder) item.placeholder = placeholder;

  if (tag === "a" || role === "link") {
    const rawHref = (el.getAttribute("href") ?? "").trim();
    if (rawHref) item.href = rawHref.slice(0, MAX_HREF_CHARS);
  }

  if (includeBbox) {
    const ownRect = el.getBoundingClientRect();
    const rect = ownRect.width > 0 || ownRect.height > 0 ? ownRect : (visualHost?.getBoundingClientRect() ?? ownRect);
    if (rect.width > 0 || rect.height > 0) {
      item.bbox = {
        x: Math.round(rect.x ?? rect.left),
        y: Math.round(rect.y ?? rect.top),
        w: Math.round(rect.width),
        h: Math.round(rect.height),
      };
    }
  }

  return verbose ? item : slimElement(item);
}

/** Compact shape (S7): drops fields that carry no information for the agent. */
function slimElement(item: SnapshotElement): SnapshotElement {
  const slim = { ...item };
  if (slim.name === "") delete slim.name;
  if (slim.tag === slim.role) delete slim.tag;
  if (slim.type === "text") delete slim.type;
  return slim;
}

const probeSize = (el: Element, chars: number): number => normalize(visiblePageText(el, chars)).length;

/**
 * The page's main content region (S1): the largest visible `<main>`/`[role=main]`, otherwise the
 * deepest dominant content region outside header/nav/footer/aside. Null when there is none.
 */
function findMainRegion(root: Element): Element | null {
  const mains = queryDeep(root, 'main, [role="main"]').filter((el) => !isTabPilotUi(el) && isVisible(el));
  let best: { el: Element; size: number } | null = null;
  for (const el of mains) {
    const size = probeSize(el, mains.length > 1 ? REGION_PROBE_CHARS : MIN_MAIN_REGION_CHARS);
    if (!best || size > best.size) best = { el, size };
  }
  // An explicit <main> wins whatever its size; only guessed regions need a minimum of text.
  if (best && best.size > 0) return best.el;

  let region: Element = root;
  for (let depth = 0; depth < 8; depth++) {
    const scored = Array.from(region.children)
      .filter((child) => !SKIPPED_TAGS.has(child.localName) && !isTabPilotUi(child) && !child.matches(CHROME_SELECTOR))
      .map((child) => ({ el: child, size: probeSize(child, REGION_PROBE_CHARS) }));
    const total = scored.reduce((sum, item) => sum + item.size, 0);
    const top = scored.reduce<{ el: Element; size: number } | null>(
      (acc, item) => (!acc || item.size > acc.size ? item : acc),
      null,
    );
    if (!top || top.size < MIN_MAIN_REGION_CHARS || top.size < total * 0.6) break;
    region = top.el;
  }
  return region === root ? null : region;
}

/** The nodes that come before and after `main` inside `root`, each list in document order. */
function nodesAround(root: Element, main: Element): { before: Node[]; after: Node[] } {
  let before: Node[] = [];
  const after: Node[] = [];
  for (let el: Element | null = main; el && el !== root; el = el.parentElement) {
    const parent: Element | null = el.parentElement;
    if (!parent) break;
    const preceding: Node[] = [];
    for (let node: ChildNode | null = parent.firstChild; node && node !== el; node = node.nextSibling) preceding.push(node);
    before = [...preceding, ...before];
    for (let node: ChildNode | null = el.nextSibling; node; node = node.nextSibling) after.push(node);
  }
  return { before, after };
}

/** Cuts `text` to `alloc` chars ending in the truncation mark (when it was cut or `forced`). */
function clipText(text: string, alloc: number, forced = false): string {
  if (alloc <= 0 || text === "") return "";
  if (text.length <= alloc && !forced) return text;
  return text.slice(0, Math.max(0, alloc - TEXT_TRUNCATION_MARK.length)).trimEnd() + TEXT_TRUNCATION_MARK;
}

/**
 * Visible page text capped at MAX_SNAPSHOT_TEXT_CHARS (S1). A page that fits is returned whole. A
 * larger one keeps its main content first: the main region gets the cap minus a share for the
 * header/footer around it (what main leaves unused goes to them too), in document order, and every
 * cut part ends with TEXT_TRUNCATION_MARK. Work stays bounded by the cap, not by the page size.
 */
export function snapshotPageText(doc: Document): string {
  const root = doc.body ?? doc.documentElement;
  if (!root) return "";
  const quick = walkVisibleText([root], MAX_SNAPSHOT_TEXT_CHARS + 512);
  const quickText = normalize(quick.text);
  if (!quick.exhausted && quickText.length <= MAX_SNAPSHOT_TEXT_CHARS) return quickText;

  const main = findMainRegion(root);
  if (!main) return clipText(quickText, MAX_SNAPSHOT_TEXT_CHARS, true);

  const budget = MAX_SNAPSHOT_TEXT_CHARS - 2; // two joining spaces
  const mainBudget = budget - CHROME_TEXT_MIN_CHARS;
  const mainWalk = walkVisibleText([main], mainBudget);
  const mainText = normalize(mainWalk.text);
  if (!mainText) return clipText(quickText, MAX_SNAPSHOT_TEXT_CHARS, true);
  const mainAlloc = Math.min(mainText.length, mainBudget);
  const chromeAlloc = budget - mainAlloc;

  const around = nodesAround(root, main);
  const afterWalk = walkVisibleText(around.after, Math.floor(chromeAlloc / 2), false);
  const afterText = normalize(afterWalk.text);
  const afterAlloc = Math.min(afterText.length, Math.floor(chromeAlloc / 2));
  const beforeAlloc = chromeAlloc - afterAlloc;
  const beforeWalk = walkVisibleText(around.before, beforeAlloc, false);
  const beforeText = normalize(beforeWalk.text);

  return [
    clipText(beforeText, beforeAlloc, beforeWalk.exhausted),
    clipText(mainText, mainAlloc, mainWalk.exhausted),
    clipText(afterText, afterAlloc, afterWalk.exhausted),
  ]
    .filter(Boolean)
    .join(" ");
}

/**
 * Takes a snapshot. `activity` (created when the content script started) lets it report `loading`
 * from DOM changes too; without it only `document.readyState` is considered.
 */
export function takeSnapshot(
  doc: Document,
  registry: RefRegistry,
  options: SnapshotOptions = {},
  activity?: Pick<PageActivity, "isLoading">,
): PageSnapshot {
  const { maxElements, includeBbox, interactiveOnly, verbose } = resolveSnapshotOptions(options);
  const includeText = options.includeText ?? true;

  registry.reserve(maxElements);
  registry.prune();

  const root = doc.body ?? doc.documentElement;
  const elements: SnapshotElement[] = [];
  let truncated = false;

  if (root) {
    const ancestorCache = new WeakMap<Element, boolean>();
    const clipCache = new WeakMap<Element, boolean>();
    const view = doc.defaultView;
    const vw = view?.innerWidth || 1280;
    const vh = view?.innerHeight || 720;
    const candidates = queryDeep(root, CANDIDATE_SELECTOR);

    const inViewport: Array<{ el: Element; visualHost: Element | null }> = [];
    const offViewport: Array<{ el: Element; visualHost: Element | null }> = [];

    for (const el of candidates) {
      if (isTabPilotUi(el)) continue;
      if (!isSnapshotCandidate(el, interactiveOnly)) continue;
      const ownVisible =
        isVisible(el, ancestorCache) && hasVisibleLayout(el) && !isZeroClippedByAncestor(el, clipCache);
      const visualHost = ownVisible ? null : styledControlHost(el, ancestorCache, clipCache);
      if (!ownVisible && !visualHost) continue;

      const hasBrowserLayout = typeof (el as LayoutElement).checkVisibility === "function";
      if (!hasBrowserLayout) {
        if (inViewport.length >= maxElements) {
          truncated = true;
          break;
        }
        inViewport.push({ el, visualHost });
        continue;
      }

      const rectTarget = visualHost ?? el;
      const rect = rectTarget.getBoundingClientRect();
      const visibleInViewport = rect.bottom > 0 && rect.top < vh && rect.right > 0 && rect.left < vw;
      if (visibleInViewport) {
        inViewport.push({ el, visualHost });
        if (inViewport.length > maxElements) {
          truncated = true;
          inViewport.pop();
          break;
        }
      } else if (offViewport.length < maxElements) {
        offViewport.push({ el, visualHost });
      } else {
        truncated = true;
      }
    }

    const combined = inViewport.length >= maxElements ? inViewport : [...inViewport, ...offViewport];
    if (combined.length > maxElements) {
      truncated = true;
    }
    for (const entry of combined.slice(0, maxElements)) {
      const ref = registry.refFor(entry.el);
      elements.push(buildSnapshotElement(ref, entry.el, entry.visualHost, ancestorCache, includeBbox, verbose));
    }
  }

  const selectionFields: SnapshotSelectionField[] = [];
  for (const item of elements) {
    if (item.tag === "select" || item.role === "combobox" || item.role === "listbox" || item.role === "radio") {
      // Compact snapshots point at the element (which already carries options/value) instead of repeating them.
      selectionFields.push(
        verbose
          ? {
              ref: item.ref,
              role: item.role,
              name: item.name ?? "",
              ...(item.options && item.options.length > 0 ? { options: item.options } : {}),
              ...(item.value !== undefined ? { value: item.value } : {}),
            }
          : { ref: item.ref, role: item.role, ...(item.name ? { name: item.name } : {}) },
      );
    }
  }

  const snapshot: PageSnapshot = {
    untrustedPageData: true,
    revision: registry.nextRevision(),
    documentId: registry.documentId(),
    url: doc.location?.href ?? "",
    title: doc.title ?? "",
    elementCount: elements.length,
    ...((activity ? activity.isLoading() : doc.readyState !== "complete") ? { loading: true as const } : {}),
    ...(verbose || truncated ? { truncated } : {}),
    elements,
    ...(selectionFields.length > 0 ? { selectionFields } : {}),
  };

  if (includeText) snapshot.text = snapshotPageText(doc);

  return snapshot;
}
