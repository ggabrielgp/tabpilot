import type { Locator, Target } from "@tabpilot/shared";

/**
 * Element lookup for recipe locators. Runs in the page (content script) and in
 * jsdom tests, so it only uses the DOM of the document it is given.
 * The recorder (task 4) must compute roles and names with these same functions.
 */

const SKIPPED_TAGS = new Set(["script", "style", "noscript", "template", "datalist"]);
const NAME_FROM_CONTENT = new Set([
  "button", "link", "heading", "option", "tab", "menuitem", "menuitemcheckbox", "menuitemradio",
  "cell", "columnheader", "rowheader", "checkbox", "radio", "switch", "treeitem", "tooltip",
]);

export const normalize = (text: string) => text.replace(/\s+/g, " ").trim();
const same = (a: string, b: string) => normalize(a).toLowerCase() === normalize(b).toLowerCase();

type LayoutElement = Element & {
  checkVisibility?: (options?: Record<string, boolean>) => boolean;
};

const ROLE_SELECTORS: Record<string, string> = {
  link: 'a[href], area[href], [role]',
  button: 'button, input[type="button"], input[type="submit"], input[type="reset"], input[type="image"], [role]',
  checkbox: 'input[type="checkbox"], [role]',
  radio: 'input[type="radio"], [role]',
  slider: 'input[type="range"], [role]',
  spinbutton: 'input[type="number"], [role]',
  combobox: 'select, input[list], [role]',
  listbox: 'select, [role]',
  searchbox: 'input[type="search"], [role]',
  textbox: 'input, textarea, [role]',
  option: 'option, [role]',
  img: 'img, [role]',
  list: 'ul, ol, [role]',
  listitem: 'li, [role]',
  navigation: 'nav, [role]',
  main: 'main, [role]',
  table: 'table, [role]',
  heading: 'h1, h2, h3, h4, h5, h6, [role]',
};

function hasHiddenAttr(el: Element): boolean {
  return (
    el.getAttribute("data-tabpilot-ui") === "true" ||
    el.hasAttribute("hidden") ||
    el.hasAttribute("inert") ||
    el.getAttribute("aria-hidden") === "true"
  );
}

/** Walks up across parentElement, open ShadowRoot hosts, and same-origin iframe boundaries. */
export function parentAcrossBoundaries(el: Element): Element | null {
  if (el.parentElement) return el.parentElement;
  const root = el.getRootNode?.();
  if (root && root !== el.ownerDocument && "host" in root) {
    const host = (root as ShadowRoot).host;
    if (host && host.nodeType === 1) return host;
  }
  try {
    const frame = el.ownerDocument?.defaultView?.frameElement;
    if (frame && frame.nodeType === 1) return frame as Element;
  } catch {
    // Cross-origin frame boundary
  }
  return null;
}

/** Safely returns an iframe's same-origin contentDocument (null for cross-origin or detached). */
export function sameOriginFrameDoc(el: Element): Document | null {
  if (el.localName !== "iframe") return null;
  try {
    const doc = (el as HTMLIFrameElement).contentDocument;
    return doc && (doc.body || doc.documentElement) ? doc : null;
  } catch {
    return null;
  }
}

/**
 * Queries a selector across the root, open Shadow DOM trees, and accessible same-origin iframes.
 * Skips TabPilot UI roots and elements with hidden attributes, bounded to maxDepth.
 */
export function queryDeep(root: Document | ShadowRoot | Element, selector: string, maxDepth = 4): Element[] {
  const out: Element[] = [];

  const visit = (scope: Document | ShadowRoot | Element, depth: number) => {
    try {
      const matched = scope.querySelectorAll(selector);
      for (let i = 0; i < matched.length; i++) {
        out.push(matched[i]!);
      }
    } catch {
      return;
    }
    if (depth >= maxDepth) return;

    let all: NodeListOf<Element>;
    try {
      all = scope.querySelectorAll("*");
    } catch {
      return;
    }
    for (let i = 0; i < all.length; i++) {
      const el = all[i]!;
      if (hasHiddenAttr(el)) continue;
      if (el.shadowRoot) {
        visit(el.shadowRoot, depth + 1);
      }
      if (el.localName === "iframe") {
        const frameDoc = sameOriginFrameDoc(el);
        if (frameDoc) visit(frameDoc, depth + 1);
      }
    }
  };

  visit(root, 0);
  return out;
}

/** Checks only an ancestor's non-overridable visibility (memoizable across descendants). */
function isAncestorVisible(el: Element | null, cache?: WeakMap<Element, boolean>): boolean {
  if (!el) return true;
  if (cache?.has(el)) return cache.get(el)!;

  let visible = !hasHiddenAttr(el);
  const view = el.ownerDocument?.defaultView;
  if (visible && view) {
    const style = view.getComputedStyle(el);
    if (style.display === "none" || style.opacity === "0" || style.getPropertyValue("content-visibility") === "hidden") {
      visible = false;
    }
  }
  if (visible) {
    visible = isAncestorVisible(parentAcrossBoundaries(el), cache);
  }
  cache?.set(el, visible);
  return visible;
}

/** Checks only an element's own visibility assuming ancestors are already known visible. */
export function isSelfVisible(element: Element): boolean {
  if (hasHiddenAttr(element)) return false;
  if (element.localName === "input" && (element.getAttribute("type") ?? "").toLowerCase() === "hidden") return false;
  const layout = element as LayoutElement;
  const view = element.ownerDocument.defaultView;
  if (typeof layout.checkVisibility === "function" && !layout.checkVisibility({ opacityProperty: true, visibilityProperty: true, contentVisibilityAuto: true })) {
    // `display: contents` wrappers (common in React layouts) have no box, so checkVisibility() is false
    // for them even though their children render: judge them by their computed style instead.
    if (!view || view.getComputedStyle(element).display !== "contents") return false;
  }
  if (view) {
    const style = view.getComputedStyle(element);
    if (
      style.display === "none" ||
      style.opacity === "0" ||
      style.getPropertyValue("content-visibility") === "hidden" ||
      style.visibility === "hidden" ||
      parseFloat(style.fontSize) === 0
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Hidden-text rules double as a prompt-injection defense: text a user cannot
 * see is never matched or extracted. Layout checks run only where the browser
 * provides layout (checkVisibility); jsdom tests exercise them with stubs.
 */
export function isVisible(element: Element, ancestorCache?: WeakMap<Element, boolean>): boolean {
  if (!isSelfVisible(element)) return false;
  return isAncestorVisible(parentAcrossBoundaries(element), ancestorCache);
}

/** The nearest element (self first) that has its own layout box, skipping `display: contents` wrappers. */
export function layoutBoxHost(el: Element): Element {
  let cur: Element = el;
  const view = el.ownerDocument.defaultView;
  while (view && view.getComputedStyle(cur).display === "contents") {
    const parent = cur.parentElement;
    if (!parent) break;
    cur = parent;
  }
  return cur;
}

/** With real layout: false for text whose box is empty or entirely off the page. */
function rendersText(host: Element): boolean {
  if (typeof (host as LayoutElement).checkVisibility !== "function") return true;
  const el = layoutBoxHost(host);
  const rect = el.getBoundingClientRect();
  const view = el.ownerDocument.defaultView;
  if (rect.width === 0 && rect.height === 0) return false;
  return rect.right + (view?.scrollX ?? 0) > 0 && rect.bottom + (view?.scrollY ?? 0) > 0;
}

function collectVisibleText(
  node: Node,
  checkAncestors: boolean,
  ancestorCache?: WeakMap<Element, boolean>,
  maxChars?: number,
): string {
  const chunks: string[] = [];
  let collected = 0;
  const budget = maxChars !== undefined ? Math.max(0, maxChars) : Number.POSITIVE_INFINITY;

  const walk = (cur: Node, checkAnc: boolean): void => {
    if (collected >= budget) return;
    if (cur.nodeType === 3) {
      const text = cur.nodeValue ?? "";
      if (!text) return;
      const trimmed = text.trim();
      const parent = cur.parentElement;
      if (parent && trimmed && !rendersText(parent)) return;
      chunks.push(text);
      if (trimmed) collected += trimmed.length + 1;
      return;
    }
    if (cur.nodeType !== 1 && cur.nodeType !== 9 && cur.nodeType !== 11) return;
    if (cur.nodeType === 1) {
      const el = cur as Element;
      if (SKIPPED_TAGS.has(el.localName)) return;
      const ok = checkAnc ? isVisible(el, ancestorCache) : isSelfVisible(el);
      if (!ok) return;
      // A closed select only shows its selected option.
      if (el.localName === "select") {
        const selected = Array.from((el as HTMLSelectElement).selectedOptions, (o) => o.textContent ?? "").join(" ");
        if (selected) {
          chunks.push(selected);
          collected += selected.trim().length + 1;
        }
        return;
      }
      if (el.shadowRoot) {
        for (let child = el.shadowRoot.firstChild; child; child = child.nextSibling) {
          walk(child, false);
          if (collected >= budget) return;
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
      if (collected >= budget) return;
    }
  };

  walk(node, checkAncestors);
  return chunks.join("");
}

/** Visible text: skips script/style/template and hidden elements (no hidden-text injection). */
export function visibleText(node: Node, ancestorCache?: WeakMap<Element, boolean>, maxChars?: number): string {
  return collectVisibleText(node, true, ancestorCache, maxChars);
}

export function roleOf(el: Element): string | null {
  const explicit = el.getAttribute("role")?.trim().split(/\s+/)[0];
  if (explicit) return explicit;
  const tag = el.localName;
  switch (tag) {
    case "a":
    case "area":
      return el.hasAttribute("href") ? "link" : null;
    case "button":
      return "button";
    case "input": {
      const type = (el.getAttribute("type") ?? "text").toLowerCase();
      if (["button", "submit", "reset", "image"].includes(type)) return "button";
      if (type === "checkbox" || type === "radio") return type;
      if (type === "range") return "slider";
      if (type === "number") return "spinbutton";
      if (type === "hidden") return null;
      if (el.hasAttribute("list")) return "combobox";
      if (type === "search") return "searchbox";
      return "textbox";
    }
    case "textarea":
      return "textbox";
    case "select":
      return el.hasAttribute("multiple") || Number(el.getAttribute("size") ?? 0) > 1 ? "listbox" : "combobox";
    case "option":
      return "option";
    case "img":
      return el.getAttribute("alt") === "" ? null : "img";
    case "ul":
    case "ol":
      return "list";
    case "li":
      return "listitem";
    case "nav":
      return "navigation";
    case "main":
      return "main";
    case "table":
      return "table";
    default:
      return /^h[1-6]$/.test(tag) ? "heading" : null;
  }
}

function labelledByText(el: Element, ancestorCache?: WeakMap<Element, boolean>): string | undefined {
  const ids = el.getAttribute("aria-labelledby")?.trim();
  if (!ids) return undefined;
  const text = ids
    .split(/\s+/)
    .map((id) => el.ownerDocument.getElementById(id))
    .map((ref) => (ref ? visibleText(ref, ancestorCache) : ""))
    .join(" ");
  return normalize(text) || undefined;
}

function labelElementsText(el: Element, ancestorCache?: WeakMap<Element, boolean>): string[] {
  const labels = (el as HTMLInputElement).labels;
  return labels ? Array.from(labels).map((l) => normalize(visibleText(l, ancestorCache))).filter(Boolean) : [];
}

/** Every label text attached to a control: aria-labelledby, aria-label and <label>s. */
export function labelTexts(el: Element, ancestorCache?: WeakMap<Element, boolean>): string[] {
  const texts = [
    labelledByText(el, ancestorCache),
    normalize(el.getAttribute("aria-label") ?? "") || undefined,
    ...labelElementsText(el, ancestorCache),
  ];
  return texts.filter((t): t is string => !!t);
}

/** A pragmatic subset of the accessible name computation. */
export function accessibleName(el: Element, ancestorCache?: WeakMap<Element, boolean>): string {
  const fromLabels =
    labelledByText(el, ancestorCache) ??
    (normalize(el.getAttribute("aria-label") ?? "") || labelElementsText(el, ancestorCache)[0]);
  if (fromLabels) return fromLabels;
  if (el.localName === "input") {
    const type = (el.getAttribute("type") ?? "text").toLowerCase();
    if (["button", "submit", "reset"].includes(type)) {
      return el.getAttribute("value") ?? (type === "submit" ? "Submit" : type === "reset" ? "Reset" : "");
    }
    if (type === "image") return el.getAttribute("alt") ?? "";
  }
  if (el.localName === "img") return normalize(el.getAttribute("alt") ?? "");
  const role = roleOf(el);
  if (role && NAME_FROM_CONTENT.has(role)) {
    const text = normalize(visibleText(el, ancestorCache));
    if (text) return text;
  }
  return normalize(el.getAttribute("title") ?? el.getAttribute("placeholder") ?? "");
}

function querySafe(root: Document | Element, selector: string): Element[] {
  return queryDeep(root, selector);
}

/** Every visible element matching one locator, in document order. */
export function findAllElements(doc: Document, locator: Locator): Element[] {
  const ancestorCache = new WeakMap<Element, boolean>();
  if ("css" in locator) return querySafe(doc, locator.css).filter((el) => isVisible(el, ancestorCache));
  if ("placeholder" in locator) {
    return querySafe(doc, "[placeholder]").filter(
      (el) => same(el.getAttribute("placeholder")!, locator.placeholder) && isVisible(el, ancestorCache),
    );
  }
  if ("label" in locator) {
    return querySafe(doc, "input, select, textarea, [contenteditable], [role]").filter(
      (el) => isVisible(el, ancestorCache) && labelTexts(el, ancestorCache).some((t) => same(t, locator.label)),
    );
  }
  if ("role" in locator) {
    const selector = ROLE_SELECTORS[locator.role] ?? "[role]";
    return querySafe(doc, selector).filter(
      (el) =>
        roleOf(el) === locator.role &&
        isVisible(el, ancestorCache) &&
        (locator.name === undefined || same(accessibleName(el, ancestorCache), locator.name)),
    );
  }
  // text: the innermost visible elements whose own visible text matches.
  // Iterate in reverse document order so descendants match before ancestors and
  // ancestors containing a match (or exceeding the needle length budget) short-circuit immediately.
  const needle = normalize(locator.text).toLowerCase();
  if (!needle) return [];
  const body = doc.body ?? doc.documentElement;
  if (!body) return [];
  const all = querySafe(body, "*");
  const maxTextBudget = needle.length + 16;
  const reversedMatches: Element[] = [];
  for (let i = all.length - 1; i >= 0; i--) {
    const el = all[i]!;
    if (SKIPPED_TAGS.has(el.localName) || hasHiddenAttr(el)) continue;
    if (reversedMatches.some((matched) => el.contains(matched))) continue;
    const raw = el.textContent;
    if (!raw || !normalize(raw).toLowerCase().includes(needle)) continue;
    if (isVisible(el, ancestorCache) && same(visibleText(el, ancestorCache, maxTextBudget), locator.text)) {
      reversedMatches.push(el);
    }
  }
  return reversedMatches.reverse();
}

export function findElement(doc: Document, locator: Locator): Element | null {
  return findAllElements(doc, locator)[0] ?? null;
}

export interface Resolved {
  element: Element;
  elements: Element[];
  locator: Locator;
  /** Locators tried up to and including the one that matched. */
  tried: Locator[];
}

/** Tries a target's locators in order; the first one with a match wins. */
export function resolveTarget(doc: Document, target: Target): Resolved | null {
  const tried: Locator[] = [];
  for (const locator of target.locators) {
    tried.push(locator);
    const elements = findAllElements(doc, locator);
    if (elements.length > 0) return { element: elements[0]!, elements, locator, tried };
  }
  return null;
}
