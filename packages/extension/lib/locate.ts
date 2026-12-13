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

/**
 * Hidden-text rules double as a prompt-injection defense: text a user cannot
 * see is never matched or extracted. Layout checks run only where the browser
 * provides layout (checkVisibility); jsdom tests exercise them with stubs.
 */
export function isVisible(element: Element): boolean {
  const view = element.ownerDocument.defaultView;
  const layout = element as LayoutElement;
  if (typeof layout.checkVisibility === "function" && !layout.checkVisibility({ opacityProperty: true, visibilityProperty: true, contentVisibilityAuto: true })) {
    return false;
  }
  for (let el: Element | null = element; el; el = el.parentElement) {
    if (el.getAttribute("data-tabpilot-ui") === "true") return false;
    if (el.hasAttribute("hidden") || el.hasAttribute("inert") || el.getAttribute("aria-hidden") === "true") return false;
    if (el.localName === "input" && (el.getAttribute("type") ?? "").toLowerCase() === "hidden") return false;
    const style = view?.getComputedStyle(el);
    if (!style) continue;
    if (style.display === "none" || style.opacity === "0" || style.getPropertyValue("content-visibility") === "hidden") return false;
    // visibility and font-size inherit, so the element's own computed value decides.
    if (el === element && (style.visibility === "hidden" || parseFloat(style.fontSize) === 0)) return false;
  }
  return true;
}

/** With real layout: false for text whose box is empty or entirely off the page. */
function rendersText(el: Element): boolean {
  if (typeof (el as LayoutElement).checkVisibility !== "function") return true;
  const rect = el.getBoundingClientRect();
  const view = el.ownerDocument.defaultView;
  if (rect.width === 0 && rect.height === 0) return false;
  return rect.right + (view?.scrollX ?? 0) > 0 && rect.bottom + (view?.scrollY ?? 0) > 0;
}

/** Visible text: skips script/style/template and hidden elements (no hidden-text injection). */
export function visibleText(node: Node): string {
  if (node.nodeType === 3) {
    const text = node.nodeValue ?? "";
    const parent = node.parentElement;
    return parent && text.trim() && !rendersText(parent) ? "" : text;
  }
  if (node.nodeType !== 1 && node.nodeType !== 9 && node.nodeType !== 11) return "";
  if (node.nodeType === 1) {
    const el = node as Element;
    if (SKIPPED_TAGS.has(el.localName) || !isVisible(el)) return "";
    // A closed select only shows its selected option.
    if (el.localName === "select") {
      return Array.from((el as HTMLSelectElement).selectedOptions, (o) => o.textContent ?? "").join(" ");
    }
  }
  let text = "";
  for (const child of Array.from(node.childNodes)) text += visibleText(child);
  return text;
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

function labelledByText(el: Element): string | undefined {
  const ids = el.getAttribute("aria-labelledby")?.trim();
  if (!ids) return undefined;
  const text = ids
    .split(/\s+/)
    .map((id) => el.ownerDocument.getElementById(id))
    .map((ref) => (ref ? visibleText(ref) : ""))
    .join(" ");
  return normalize(text) || undefined;
}

function labelElementsText(el: Element): string[] {
  const labels = (el as HTMLInputElement).labels;
  return labels ? Array.from(labels).map((l) => normalize(visibleText(l))).filter(Boolean) : [];
}

/** Every label text attached to a control: aria-labelledby, aria-label and <label>s. */
export function labelTexts(el: Element): string[] {
  const texts = [labelledByText(el), normalize(el.getAttribute("aria-label") ?? "") || undefined, ...labelElementsText(el)];
  return texts.filter((t): t is string => !!t);
}

/** A pragmatic subset of the accessible name computation. */
export function accessibleName(el: Element): string {
  const fromLabels = labelledByText(el) ?? (normalize(el.getAttribute("aria-label") ?? "") || labelElementsText(el)[0]);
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
    const text = normalize(visibleText(el));
    if (text) return text;
  }
  return normalize(el.getAttribute("title") ?? el.getAttribute("placeholder") ?? "");
}

function querySafe(root: Document | Element, selector: string): Element[] {
  try {
    return Array.from(root.querySelectorAll(selector));
  } catch {
    return [];
  }
}

/** Every visible element matching one locator, in document order. */
export function findAllElements(doc: Document, locator: Locator): Element[] {
  if ("css" in locator) return querySafe(doc, locator.css).filter(isVisible);
  if ("placeholder" in locator) {
    return querySafe(doc, "[placeholder]").filter((el) => same(el.getAttribute("placeholder")!, locator.placeholder) && isVisible(el));
  }
  if ("label" in locator) {
    return querySafe(doc, "input, select, textarea, [contenteditable], [role]").filter(
      (el) => isVisible(el) && labelTexts(el).some((t) => same(t, locator.label)),
    );
  }
  if ("role" in locator) {
    return querySafe(doc, "*").filter(
      (el) => roleOf(el) === locator.role && isVisible(el) && (locator.name === undefined || same(accessibleName(el), locator.name)),
    );
  }
  // text: the innermost visible elements whose own visible text matches.
  const body = doc.body ?? doc.documentElement;
  const matches = querySafe(body, "*").filter(
    (el) => !SKIPPED_TAGS.has(el.localName) && isVisible(el) && same(visibleText(el), locator.text),
  );
  return matches.filter((el) => !matches.some((other) => other !== el && el.contains(other)));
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
