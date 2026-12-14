import {
  accessibleName,
  isSelfVisible,
  isVisible,
  labelTexts,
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

/** Security (S2, S4): case-insensitive, whitespace-trimmed password input detection. */
export function isPasswordInput(el: Element): boolean {
  if (el.localName !== "input") return false;
  const attrType = (el.getAttribute("type") ?? "").trim().toLowerCase();
  const propType = ((el as HTMLInputElement).type ?? "").trim().toLowerCase();
  return attrType === "password" || propType === "password";
}

function hasVisibleLayout(el: Element): boolean {
  if (typeof (el as LayoutElement).checkVisibility !== "function") return true;
  const rect = el.getBoundingClientRect();
  const view = el.ownerDocument.defaultView;
  if (rect.width === 0 && rect.height === 0) return false;
  return rect.right + (view?.scrollX ?? 0) > 0 && rect.bottom + (view?.scrollY ?? 0) > 0;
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

/** Visible page text with prompt-injection firewall, single-pass visibility, optional char budget, and TabPilot UI exclusion. */
export function visiblePageText(node: Node, maxChars?: number): string {
  const chunks: string[] = [];
  let collectedChars = 0;
  const budget = maxChars !== undefined ? Math.max(0, maxChars) : Number.POSITIVE_INFINITY;

  const walk = (cur: Node, checkAncestors: boolean): void => {
    if (collectedChars >= budget) return;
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
      const ok = checkAncestors ? isVisible(el) : isSelfVisible(el);
      if (!ok || !hasVisibleLayout(el)) return;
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
          if (collectedChars >= budget) return;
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
      if (collectedChars >= budget) return;
    }
  };

  walk(node, true);
  return chunks.join("");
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
  const rawName =
    accessibleName(el, ancestorCache) ||
    labelTexts(el, ancestorCache)[0] ||
    hostText ||
    (role === "option" ? normalize(visiblePageText(el)) : "");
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
    }
  } else if (tag === "textarea") {
    const val = (el as HTMLTextAreaElement).value;
    if (val !== "") item.value = val.slice(0, MAX_VALUE_CHARS);
  } else if (tag === "select") {
    const select = el as HTMLSelectElement;
    item.options = visibleSelectOptions(select);
    item.value = select.value;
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

/** Visible page text capped at MAX_SNAPSHOT_TEXT_CHARS. */
export function snapshotPageText(doc: Document): string {
  const root = doc.body ?? doc.documentElement;
  const compact = root ? normalize(visiblePageText(root, MAX_SNAPSHOT_TEXT_CHARS + 512)) : "";
  return compact.length > MAX_SNAPSHOT_TEXT_CHARS ? compact.slice(0, MAX_SNAPSHOT_TEXT_CHARS) : compact;
}

export function takeSnapshot(doc: Document, registry: RefRegistry, options: SnapshotOptions = {}): PageSnapshot {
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
    ...(verbose || truncated ? { truncated } : {}),
    elements,
    ...(selectionFields.length > 0 ? { selectionFields } : {}),
  };

  if (includeText) snapshot.text = snapshotPageText(doc);

  return snapshot;
}
