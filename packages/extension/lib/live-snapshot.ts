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
 * Compact, prompt-injection-hardened DOM snapshot and ephemeral ref registry (S2, S4).
 * Pure DOM TypeScript: runs identically inside extension content scripts and Vitest/jsdom.
 */

export const DEFAULT_MAX_ELEMENTS = 150;
export const MAX_SNAPSHOT_TEXT_CHARS = 4_000;
export const MAX_SELECT_OPTIONS = 30;
export const MAX_HREF_CHARS = 200;
export const MAX_NAME_CHARS = 200;
export const MAX_VALUE_CHARS = 500;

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
  tag: string;
  name: string;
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
  name: string;
  options?: string[];
  value?: string;
}

export interface PageSnapshot {
  untrustedPageData: true;
  url: string;
  title: string;
  elementCount: number;
  truncated: boolean;
  elements: SnapshotElement[];
  selectionFields?: SnapshotSelectionField[];
  text?: string;
}

export interface SnapshotOptions {
  maxElements?: number;
  includeText?: boolean;
  includeBbox?: boolean;
}

export interface RefRegistry {
  get(ref: string): Element | null;
  set(ref: string, el: Element): void;
  clear(): void;
  size(): number;
}

export function createRefRegistry(): RefRegistry {
  const map = new Map<string, Element>();
  return {
    get(ref: string): Element | null {
      const el = map.get(ref);
      if (!el || !el.isConnected) return null;
      return el;
    },
    set(ref: string, el: Element): void {
      map.set(ref, el);
    },
    clear(): void {
      map.clear();
    },
    size(): number {
      return map.size;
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

function isSnapshotCandidate(el: Element): boolean {
  const tag = el.localName;
  if (tag === "a") return el.hasAttribute("href");
  if (tag === "button" || tag === "textarea" || tag === "select") return true;
  if (tag === "input") {
    const type = (el.getAttribute("type") ?? "text").trim().toLowerCase();
    return type !== "hidden";
  }
  if (/^h[1-6]$/.test(tag)) return true;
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

  return item;
}

export function takeSnapshot(doc: Document, registry: RefRegistry, options: SnapshotOptions = {}): PageSnapshot {
  const maxElements = Math.max(0, options.maxElements ?? DEFAULT_MAX_ELEMENTS);
  const includeText = options.includeText ?? true;
  const includeBbox = options.includeBbox ?? true;

  registry.clear();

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
      if (!isSnapshotCandidate(el)) continue;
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
      const ref = `e${elements.length + 1}`;
      registry.set(ref, entry.el);
      elements.push(buildSnapshotElement(ref, entry.el, entry.visualHost, ancestorCache, includeBbox));
    }
  }

  const selectionFields: SnapshotSelectionField[] = [];
  for (const item of elements) {
    if (item.tag === "select" || item.role === "combobox" || item.role === "listbox" || item.role === "radio") {
      selectionFields.push({
        ref: item.ref,
        role: item.role,
        name: item.name,
        ...(item.options && item.options.length > 0 ? { options: item.options } : {}),
        ...(item.value !== undefined ? { value: item.value } : {}),
      });
    }
  }

  const snapshot: PageSnapshot = {
    untrustedPageData: true,
    url: doc.location?.href ?? "",
    title: doc.title ?? "",
    elementCount: elements.length,
    truncated,
    elements,
    ...(selectionFields.length > 0 ? { selectionFields } : {}),
  };

  if (includeText) {
    const compact = root ? normalize(visiblePageText(root, MAX_SNAPSHOT_TEXT_CHARS + 512)) : "";
    snapshot.text = compact.length > MAX_SNAPSHOT_TEXT_CHARS ? compact.slice(0, MAX_SNAPSHOT_TEXT_CHARS) : compact;
  }

  return snapshot;
}
