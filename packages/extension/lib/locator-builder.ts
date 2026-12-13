import type { Extract, Locator, Target } from "@tabpilot/shared";
import { accessibleName, findAllElements, isVisible, labelTexts, normalize, roleOf, visibleText } from "./locate.js";

const RECORDER_UI_SELECTOR = '[data-tabpilot-ui="true"]';
const MAX_TEXT_LOCATOR_CHARS = 80;
const MAX_CONTEXT_CHARS = 120;

const FORM_CONTROL_ROLES = new Set([
  "textbox",
  "searchbox",
  "combobox",
  "listbox",
  "spinbutton",
  "slider",
  "checkbox",
  "radio",
  "switch",
]);

const SKIPPED_FIELD_TAGS = new Set(["script", "style", "noscript", "template", "datalist", "svg", "path", "br", "hr"]);
const INLINE_FORMATTING_TAGS = new Set(["b", "strong", "i", "em", "u", "s", "small", "mark", "sub", "sup", "br", "wbr"]);
const SEMANTIC_FIELD_TAGS = new Set(["h1", "h2", "h3", "h4", "h5", "h6", "time", "a"]);
const LANDMARK_TAGS = new Set(["form", "section", "article", "dialog", "nav", "main", "aside"]);
const LANDMARK_ROLES = new Set(["dialog", "region", "form", "navigation", "main", "search"]);
const DYNAMIC_STATE_CLASSES = new Set(["hover", "focus", "focus-visible", "focus-within"]);
const TEST_ID_ATTRS = ["data-testid", "data-test-id", "data-test", "data-cy"] as const;
const FIELD_NAME_ATTRS = ["data-field", "data-name", "data-testid", "data-test-id", "data-test"] as const;

export function isRecorderUi(el: Element | null): boolean {
  return Boolean(el?.closest?.(RECORDER_UI_SELECTOR));
}

/** Pure CSSOM-compliant CSS identifier escaper (works in both Firefox and jsdom). */
function cssEscape(value: string): string {
  if (typeof globalThis.CSS?.escape === "function") {
    return globalThis.CSS.escape(value);
  }
  const str = String(value);
  const length = str.length;
  let result = "";
  for (let i = 0; i < length; i++) {
    const codeUnit = str.charCodeAt(i);
    if (codeUnit === 0x0000) {
      result += "\uFFFD";
      continue;
    }
    if (
      (codeUnit >= 0x0001 && codeUnit <= 0x001f) ||
      codeUnit === 0x007f ||
      (i === 0 && codeUnit >= 0x0030 && codeUnit <= 0x0039) ||
      (i === 1 && codeUnit >= 0x0030 && codeUnit <= 0x0039 && str.charCodeAt(0) === 0x002d)
    ) {
      result += `\\${codeUnit.toString(16)} `;
      continue;
    }
    if (i === 0 && length === 1 && codeUnit === 0x002d) {
      result += `\\${str.charAt(i)}`;
      continue;
    }
    if (
      codeUnit >= 0x0080 ||
      codeUnit === 0x002d ||
      codeUnit === 0x005f ||
      (codeUnit >= 0x0030 && codeUnit <= 0x0039) ||
      (codeUnit >= 0x0041 && codeUnit <= 0x005a) ||
      (codeUnit >= 0x0061 && codeUnit <= 0x007a)
    ) {
      result += str.charAt(i);
      continue;
    }
    result += `\\${str.charAt(i)}`;
  }
  return result;
}

function escapeAttrValue(value: string): string {
  return value
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\n/g, "\\a ")
    .replace(/\r/g, "\\d ");
}

function querySafe(root: Document | Element, selector: string): Element[] {
  try {
    return Array.from(root.querySelectorAll(selector));
  } catch {
    return [];
  }
}

function isRandomLookingId(id: string): boolean {
  const trimmed = id.trim();
  if (!trimmed) return true;
  if (/^\d+$/.test(trimmed)) return true;
  // React useId() style: :r1:, :R1a2:
  if (/^:[a-zA-Z0-9_-]+:$/.test(trimmed)) return true;
  // UUID v4 or similar
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(trimmed)) return true;
  // Framework-generated prefix + 4+ hex/digits
  if (/^(?:ember|radix|react|mui|headlessui|uid|el|id)[-_:]?[0-9a-f]{4,}$/i.test(trimmed)) return true;
  // 5+ consecutive digits
  if (/\d{5,}/.test(trimmed)) return true;
  // 8+ char hex segment containing both letters and digits
  const tokens = trimmed.split(/[-_:]/);
  for (const token of tokens) {
    if (token.length >= 8 && /^[0-9a-f]+$/i.test(token) && /\d/.test(token) && /[a-f]/i.test(token)) {
      return true;
    }
  }
  return false;
}

function isStableClass(cls: string): boolean {
  if (!cls || cls.length > 60) return false;
  if (cls.startsWith("tabpilot-")) return false;
  if (DYNAMIC_STATE_CLASSES.has(cls)) return false;
  if (/^\d/.test(cls)) return false;
  if (/[:[\]/]/.test(cls)) return false;
  // Common CSS-in-JS / hashed class patterns
  if (/^(?:css|sc|emotion|jss|styled)[-_][a-zA-Z0-9]{4,}$/i.test(cls)) return false;
  if (/^_[a-zA-Z0-9]{5,}$/.test(cls)) return false;
  if (/__[a-zA-Z0-9_-]{5,}$/.test(cls)) return false;
  if (/\d{4,}/.test(cls)) return false;
  return true;
}

function stableClasses(el: Element): string[] {
  return Array.from(el.classList).filter(isStableClass);
}

function isFormControl(el: Element): boolean {
  const tag = el.localName;
  if (tag === "input" || tag === "select" || tag === "textarea") return true;
  if (el.hasAttribute("contenteditable")) return true;
  const role = roleOf(el);
  return role !== null && FORM_CONTROL_ROLES.has(role);
}

function resolvesFirst(doc: Document, locator: Locator, el: Element): boolean {
  const matches = findAllElements(doc, locator);
  return matches.length > 0 && matches[0] === el;
}

function resolvesUniqueCss(doc: Document, css: string, el: Element, visible: boolean): boolean {
  const matches = visible ? findAllElements(doc, { css }) : querySafe(doc, css);
  return matches.length === 1 && matches[0] === el;
}

function nthOfTypeIndex(el: Element): number {
  let index = 1;
  for (let sib = el.previousElementSibling; sib; sib = sib.previousElementSibling) {
    if (sib.localName === el.localName) index++;
  }
  return index;
}

function sameTagSiblingCount(el: Element): number {
  const parent = el.parentElement;
  if (!parent) return 1;
  let count = 0;
  for (const child of Array.from(parent.children)) {
    if (child.localName === el.localName) count++;
  }
  return count;
}

function nodeSegment(el: Element, doc: Document, visible: boolean): { segment: string; anchor: boolean } {
  const id = el.getAttribute("id")?.trim();
  if (id && !isRandomLookingId(id)) {
    const sel = `#${cssEscape(id)}`;
    if (resolvesUniqueCss(doc, sel, el, visible)) return { segment: sel, anchor: true };
  }

  for (const attr of TEST_ID_ATTRS) {
    const val = el.getAttribute(attr)?.trim();
    if (val) {
      const sel = `[${attr}="${escapeAttrValue(val)}"]`;
      if (resolvesUniqueCss(doc, sel, el, visible)) return { segment: sel, anchor: true };
    }
  }

  const tag = el.localName;
  const classes = stableClasses(el);
  if (classes.length > 0) {
    const base = `${tag}.${cssEscape(classes[0]!)}`;
    const parent = el.parentElement;
    if (parent) {
      const sameMatching = Array.from(parent.children).filter(
        (c) => !isRecorderUi(c) && c.localName === tag && c.classList.contains(classes[0]!),
      );
      if (sameMatching.length === 1) return { segment: base, anchor: false };
    }
    return { segment: `${base}:nth-of-type(${nthOfTypeIndex(el)})`, anchor: false };
  }

  if (sameTagSiblingCount(el) > 1) {
    return { segment: `${tag}:nth-of-type(${nthOfTypeIndex(el)})`, anchor: false };
  }
  return { segment: tag, anchor: false };
}

function buildCssSelector(el: Element, doc: Document): string {
  const visible = isVisible(el);
  const tag = el.localName;

  // 1. Stable unique #id
  const id = el.getAttribute("id")?.trim();
  if (id && !isRandomLookingId(id)) {
    const sel = `#${cssEscape(id)}`;
    if (resolvesUniqueCss(doc, sel, el, visible)) return sel;
  }

  // 2. Test ID attributes
  for (const attr of TEST_ID_ATTRS) {
    const val = el.getAttribute(attr)?.trim();
    if (!val) continue;
    const bare = `[${attr}="${escapeAttrValue(val)}"]`;
    if (resolvesUniqueCss(doc, bare, el, visible)) return bare;
    const scoped = `${tag}${bare}`;
    if (resolvesUniqueCss(doc, scoped, el, visible)) return scoped;
  }

  // 3. [name="..."] scoped with tag (and type if needed)
  const name = el.getAttribute("name")?.trim();
  if (name) {
    const byName = `${tag}[name="${escapeAttrValue(name)}"]`;
    if (resolvesUniqueCss(doc, byName, el, visible)) return byName;
    const type = el.getAttribute("type")?.trim();
    if (tag === "input" && type) {
      const byNameType = `${byName}[type="${escapeAttrValue(type)}"]`;
      if (resolvesUniqueCss(doc, byNameType, el, visible)) return byNameType;
    }
  }

  // 4. Short unique link href
  if (tag === "a") {
    const href = el.getAttribute("href")?.trim();
    if (href && href.length <= 80) {
      const byHref = `a[href="${escapeAttrValue(href)}"]`;
      if (resolvesUniqueCss(doc, byHref, el, visible)) return byHref;
    }
  }

  // 5. Stable class combinations on the element itself
  const classes = stableClasses(el);
  if (classes.length > 0) {
    for (const cls of classes) {
      const bare = `.${cssEscape(cls)}`;
      if (resolvesUniqueCss(doc, bare, el, visible)) return bare;
      const tagged = `${tag}${bare}`;
      if (resolvesUniqueCss(doc, tagged, el, visible)) return tagged;
    }
    if (classes.length >= 2) {
      const pair = `${tag}.${cssEscape(classes[0]!)}.${cssEscape(classes[1]!)}`;
      if (resolvesUniqueCss(doc, pair, el, visible)) return pair;
    }
  }

  // 6. Minimal ancestor chain climbing up until unique
  const parts: string[] = [];
  let cur: Element | null = el;
  while (cur && cur.localName !== "html") {
    const { segment, anchor } = nodeSegment(cur, doc, isVisible(cur));
    parts.unshift(segment);
    const childPath = parts.join(" > ");
    if (resolvesUniqueCss(doc, childPath, el, visible)) return childPath;
    if (parts.length === 2) {
      const descPath = parts.join(" ");
      if (resolvesUniqueCss(doc, descPath, el, visible)) return descPath;
    }
    if (anchor || cur.localName === "body") break;
    cur = cur.parentElement;
  }

  // 7. Guaranteed fallback: strict :nth-of-type() path from body/root
  const strictParts: string[] = [];
  let node: Element | null = el;
  while (node && node.localName !== "html") {
    if (node.localName === "body") {
      strictParts.unshift("body");
      break;
    }
    strictParts.unshift(`${node.localName}:nth-of-type(${nthOfTypeIndex(node)})`);
    const candidate = strictParts.join(" > ");
    if (resolvesUniqueCss(doc, candidate, el, visible)) return candidate;
    node = node.parentElement;
  }
  return strictParts.join(" > ") || tag;
}

function locatorDedupKey(locator: Locator): string {
  if ("role" in locator) {
    return `role:${locator.role}:${locator.name ? normalize(locator.name).toLowerCase() : ""}`;
  }
  if ("label" in locator) return `label:${normalize(locator.label).toLowerCase()}`;
  if ("placeholder" in locator) return `placeholder:${normalize(locator.placeholder).toLowerCase()}`;
  if ("text" in locator) return `text:${normalize(locator.text).toLowerCase()}`;
  return `css:${locator.css}`;
}

function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max - 1).trimEnd()}…`;
}

function headingTextInside(container: Element, exclude: Element): string | undefined {
  for (const h of querySafe(container, "h1, h2, h3, h4, h5, h6")) {
    if (isRecorderUi(h) || h === exclude || h.contains(exclude) || !isVisible(h)) continue;
    const text = normalize(visibleText(h));
    if (text) return text;
  }
  return undefined;
}

function precedingHeadingText(node: Element): string | undefined {
  for (let sib = node.previousElementSibling; sib; sib = sib.previousElementSibling) {
    if (isRecorderUi(sib) || !isVisible(sib)) continue;
    if (/^h[1-6]$/.test(sib.localName)) {
      const text = normalize(visibleText(sib));
      if (text) return text;
    }
  }
  return undefined;
}

function labelledByRefText(el: Element): string | undefined {
  const ids = el.getAttribute("aria-labelledby")?.trim();
  if (!ids) return undefined;
  const text = ids
    .split(/\s+/)
    .map((id) => el.ownerDocument.getElementById(id))
    .filter((ref): ref is HTMLElement => ref !== null && !isRecorderUi(ref))
    .map((ref) => visibleText(ref))
    .join(" ");
  return normalize(text) || undefined;
}

function buildContext(el: Element, doc: Document): string | undefined {
  const ownName = normalize(accessibleName(el) || visibleText(el)).toLowerCase();
  const candidates: string[] = [];

  const push = (raw: string | undefined) => {
    if (!raw) return;
    const clean = normalize(raw);
    if (!clean) return;
    if (clean.toLowerCase() === ownName) return;
    if (!candidates.some((c) => c.toLowerCase() === clean.toLowerCase())) {
      candidates.push(clean);
    }
  };

  for (let cur = el.parentElement; cur && cur.localName !== "html"; cur = cur.parentElement) {
    if (isRecorderUi(cur)) continue;

    if (cur.localName === "fieldset") {
      const legend = cur.querySelector(":scope > legend");
      if (legend && !isRecorderUi(legend) && isVisible(legend)) {
        push(visibleText(legend));
      }
    }

    const role = cur.getAttribute("role")?.trim().split(/\s+/)[0] ?? "";
    if (LANDMARK_TAGS.has(cur.localName) || LANDMARK_ROLES.has(role)) {
      push(labelledByRefText(cur) ?? cur.getAttribute("aria-label") ?? undefined);
      push(headingTextInside(cur, el));
      if (cur.localName === "form") {
        push(precedingHeadingText(cur));
      }
      if (candidates.length > 0) break;
    }

    const prevHeading = precedingHeadingText(cur);
    if (prevHeading) {
      push(prevHeading);
      break;
    }
  }

  // Fallback: preceding sibling heading directly before `el`, or document-level heading if inside main/body
  if (candidates.length === 0) {
    push(precedingHeadingText(el));
  }
  if (candidates.length === 0 && doc.body) {
    const prevEl = el.previousElementSibling;
    if (prevEl && !isRecorderUi(prevEl) && isVisible(prevEl)) {
      const siblingText = normalize(visibleText(prevEl));
      if (siblingText && siblingText.length <= 80) {
        push(siblingText);
      }
    }
  }

  if (candidates.length === 0) return undefined;
  return truncate(candidates.slice(0, 2).join(" — "), MAX_CONTEXT_CHARS);
}

/**
 * Synthesizes a multi-locator Target in S1 priority order:
 * 1. { role, name }
 * 2. { label } (form controls)
 * 3. { placeholder }
 * 4. { text } (non-input elements with short visible text <= 80 chars)
 * 5. { css } (always included as last resort)
 */
export function buildTarget(el: Element, doc: Document): Target {
  const locators: Locator[] = [];
  const seen = new Set<string>();
  const visible = isVisible(el);

  const add = (locator: Locator, requireFirstMatch = true) => {
    const key = locatorDedupKey(locator);
    if (seen.has(key)) return;
    if (visible && requireFirstMatch && !resolvesFirst(doc, locator, el)) return;
    seen.add(key);
    locators.push(locator);
  };

  // 1. { role, name }
  const role = roleOf(el);
  const name = normalize(accessibleName(el));
  if (role && name) {
    add({ role, name });
  }

  // 2. { label } for form controls
  if (isFormControl(el)) {
    for (const label of labelTexts(el)) {
      const cleanLabel = normalize(label);
      if (cleanLabel) add({ label: cleanLabel });
    }
  }

  // 3. { placeholder }
  const placeholder = normalize(el.getAttribute("placeholder") ?? "");
  if (placeholder) {
    add({ placeholder });
  }

  // 4. { text } for clickable / non-input elements with short visible text
  const tag = el.localName;
  if (tag !== "input" && tag !== "textarea" && tag !== "select") {
    const text = normalize(visibleText(el));
    if (text.length > 0 && text.length <= MAX_TEXT_LOCATOR_CHARS) {
      add({ text });
    }
  }

  // 5. { css } as last resort (always included)
  const css = buildCssSelector(el, doc);
  add({ css }, false);

  const context = buildContext(el, doc);
  return context ? { locators, context } : { locators };
}

function toSnakeCase(raw: string): string {
  const normalized = raw
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/[^a-zA-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .toLowerCase();
  if (!normalized) return "field";
  return /^[a-z]/.test(normalized) ? normalized : `field_${normalized}`;
}

interface RepeatingMatch {
  items: Element[];
  css: string;
}

function sameElementSet(a: Element[], b: Element[]): boolean {
  if (a.length !== b.length) return false;
  const setB = new Set(b);
  return a.every((el) => setB.has(el));
}

function detectRepeatingItems(el: Element, doc: Document): RepeatingMatch | null {
  const parent = el.parentElement;
  if (!parent || isRecorderUi(parent)) return null;

  const tag = el.localName;
  const role = el.getAttribute("role")?.trim().split(/\s+/)[0] ?? "";
  const visibleChildren = Array.from(parent.children).filter((c) => !isRecorderUi(c) && isVisible(c));

  // Heuristic 1: same tagName + shared non-empty stable class(es)
  const elClasses = stableClasses(el);
  let bestClass: string | null = null;
  let bestClassGroup: Element[] = [];
  for (const cls of elClasses) {
    const group = visibleChildren.filter((c) => c.localName === tag && c.classList.contains(cls));
    if (group.length >= 2 && group.length > bestClassGroup.length) {
      bestClass = cls;
      bestClassGroup = group;
    }
  }

  let items: Element[] = [];
  let itemSelectors: string[] = [];

  if (bestClass && bestClassGroup.length >= 2) {
    items = bestClassGroup;
    const escaped = cssEscape(bestClass);
    itemSelectors = [`.${escaped}`, `${tag}.${escaped}`];
  } else {
    // Heuristic 2: li / tr / [role="listitem"] / [role="row"] with >= 2 visible siblings of the same kind
    const isListTag = tag === "li" || tag === "tr";
    const isListRole = role === "listitem" || role === "row";
    if (!isListTag && !isListRole) return null;

    if (isListTag) {
      let group = visibleChildren.filter((c) => c.localName === tag);
      // For table rows, don't mix data rows (td) with header-only rows (th).
      if (tag === "tr" && el.querySelector(":scope > td")) {
        group = group.filter((c) => c.querySelector(":scope > td") !== null);
      }
      if (group.length < 2) return null;
      items = group;
      itemSelectors = [tag];
    } else {
      const group = visibleChildren.filter((c) => c.getAttribute("role")?.trim().split(/\s+/)[0] === role);
      if (group.length < 2) return null;
      items = group;
      itemSelectors = [`[role="${escapeAttrValue(role)}"]`, `${tag}[role="${escapeAttrValue(role)}"]`];
    }
  }

  // Build parent + item CSS selector that matches all repeating items cleanly.
  const parentCandidates: string[] = [];
  const parentId = parent.getAttribute("id")?.trim();
  if (parentId && !isRandomLookingId(parentId)) {
    parentCandidates.push(`#${cssEscape(parentId)}`);
  }
  for (const cls of stableClasses(parent)) {
    parentCandidates.push(`.${cssEscape(cls)}`);
    parentCandidates.push(`${parent.localName}.${cssEscape(cls)}`);
  }
  parentCandidates.push(buildCssSelector(parent, doc));

  for (const pSel of parentCandidates) {
    for (const iSel of itemSelectors) {
      for (const combinator of [" ", " > "] as const) {
        const candidate = `${pSel}${combinator}${iSel}`;
        const found = findAllElements(doc, { css: candidate });
        if (sameElementSet(found, items)) {
          return { items, css: candidate };
        }
      }
    }
  }

  // Also try bare item selector if unique to this group in the document
  for (const iSel of itemSelectors) {
    const found = findAllElements(doc, { css: iSel });
    if (sameElementSet(found, items)) {
      return { items, css: iSel };
    }
  }

  const fallbackParent = buildCssSelector(parent, doc);
  return { items, css: `${fallbackParent} > ${itemSelectors[itemSelectors.length - 1]!}` };
}

function tableHeadersForRow(row: Element): string[] {
  const table = row.closest("table");
  if (!table || isRecorderUi(table)) return [];
  const headerRow =
    table.querySelector("thead tr") ??
    Array.from(table.querySelectorAll("tr")).find((tr) => tr !== row && tr.querySelector(":scope > th") !== null);
  if (!headerRow || !isVisible(headerRow)) return [];
  return Array.from(headerRow.children)
    .filter((c) => (c.localName === "th" || c.localName === "td") && !isRecorderUi(c))
    .map((c) => normalize(visibleText(c)));
}

function isEffectiveLeaf(el: Element): boolean {
  const visibleKids = Array.from(el.children).filter(
    (c) => !SKIPPED_FIELD_TAGS.has(c.localName) && !isRecorderUi(c) && isVisible(c),
  );
  if (visibleKids.length === 0) return true;
  // Treat element with only plain inline formatting children (no classes/attrs) as one leaf value.
  return visibleKids.every(
    (c) =>
      INLINE_FORMATTING_TAGS.has(c.localName) &&
      stableClasses(c).length === 0 &&
      !c.hasAttribute("aria-label") &&
      !FIELD_NAME_ATTRS.some((a) => c.hasAttribute(a)) &&
      isEffectiveLeaf(c),
  );
}

function hasFieldCue(el: Element, insideRepeating: boolean): boolean {
  if (FIELD_NAME_ATTRS.some((a) => Boolean(el.getAttribute(a)?.trim()))) return true;
  if (el.getAttribute("aria-label")?.trim()) return true;
  if (stableClasses(el).length > 0) return true;
  if (el.localName === "td" || el.localName === "th") return true;
  if (insideRepeating && SEMANTIC_FIELD_TAGS.has(el.localName)) return true;
  return false;
}

function relativeSelectorInItem(item: Element, sub: Element): string | null {
  const isUniqueInItem = (sel: string) => {
    const matches = querySafe(item, sel).filter((m) => !isRecorderUi(m) && isVisible(m));
    return matches.length === 1 && matches[0] === sub;
  };

  for (const attr of FIELD_NAME_ATTRS) {
    const val = sub.getAttribute(attr)?.trim();
    if (val) {
      const sel = `[${attr}="${escapeAttrValue(val)}"]`;
      if (isUniqueInItem(sel)) return sel;
    }
  }

  for (const cls of stableClasses(sub)) {
    const bare = `.${cssEscape(cls)}`;
    if (isUniqueInItem(bare)) return bare;
    const tagged = `${sub.localName}${bare}`;
    if (isUniqueInItem(tagged)) return tagged;
  }

  const ariaLabel = sub.getAttribute("aria-label")?.trim();
  if (ariaLabel) {
    const sel = `[aria-label="${escapeAttrValue(ariaLabel)}"]`;
    if (isUniqueInItem(sel)) return sel;
  }

  if (sub.localName === "td" || sub.localName === "th") {
    const idx = nthOfTypeIndex(sub);
    const sel = `${sub.localName}:nth-of-type(${idx})`;
    if (isUniqueInItem(sel)) return sel;
  }

  if (isUniqueInItem(sub.localName)) return sub.localName;

  // Relative ancestor chain from item down to sub
  const parts: string[] = [];
  let cur: Element | null = sub;
  while (cur && cur !== item) {
    const classes = stableClasses(cur);
    const base = classes.length > 0 ? `${cur.localName}.${cssEscape(classes[0]!)}` : cur.localName;
    const seg = sameTagSiblingCount(cur) > 1 ? `${base}:nth-of-type(${nthOfTypeIndex(cur)})` : base;
    parts.unshift(seg);
    const candidate = parts.join(" > ");
    if (isUniqueInItem(candidate)) return candidate;
    cur = cur.parentElement;
  }
  return parts.length > 0 ? parts.join(" > ") : null;
}

function fieldBaseName(sub: Element, headers: string[], index: number): string {
  for (const attr of FIELD_NAME_ATTRS) {
    const val = sub.getAttribute(attr)?.trim();
    if (val) return toSnakeCase(val);
  }
  const ariaLabel = sub.getAttribute("aria-label")?.trim();
  if (ariaLabel) return toSnakeCase(ariaLabel);

  const classes = stableClasses(sub);
  if (classes.length > 0) return toSnakeCase(classes[0]!);

  if (sub.localName === "td" || sub.localName === "th") {
    const colIdx = nthOfTypeIndex(sub) - 1;
    const header = headers[colIdx];
    if (header) return toSnakeCase(header);
    return `col_${colIdx + 1}`;
  }

  if (/^h[1-6]$/.test(sub.localName)) return "heading";
  if (sub.localName === "a") return "link";
  if (sub.localName === "time") return "time";
  return `field_${index}`;
}

function collectLeafCandidates(root: Element, insideRepeating: boolean): Element[] {
  const out: Element[] = [];
  const walk = (node: Element) => {
    for (const child of Array.from(node.children)) {
      if (SKIPPED_FIELD_TAGS.has(child.localName) || isRecorderUi(child) || !isVisible(child)) continue;
      if (isEffectiveLeaf(child)) {
        if (normalize(visibleText(child)) && hasFieldCue(child, insideRepeating)) {
          out.push(child);
        }
      } else {
        walk(child);
      }
    }
  };
  walk(root);
  return out;
}

function hasSignificantDirectText(el: Element): boolean {
  for (const node of Array.from(el.childNodes)) {
    if (node.nodeType === 3 && normalize(node.nodeValue ?? "").length > 0) {
      return true;
    }
  }
  return false;
}

function detectFields(items: Element[], insideRepeating: boolean): Record<string, string> | undefined {
  const fields: Record<string, string> = {};
  const seenSelectors = new Set<string>();
  const usedKeys = new Set<string>();
  const headers = items[0]?.localName === "tr" ? tableHeadersForRow(items[0]) : [];
  let fieldCounter = 1;

  for (const item of items) {
    if (!insideRepeating && hasSignificantDirectText(item)) {
      // Mixed prose like <p>Need <b>help</b>? <span>Call us</span></p> should extract as text unless children have explicit cues.
      const kids = Array.from(item.children).filter((c) => !SKIPPED_FIELD_TAGS.has(c.localName) && !isRecorderUi(c) && isVisible(c));
      if (!kids.some((c) => FIELD_NAME_ATTRS.some((a) => c.hasAttribute(a)) || stableClasses(c).length > 0 || c.hasAttribute("aria-label"))) {
        return undefined;
      }
    }

    const candidates = collectLeafCandidates(item, insideRepeating);
    for (const sub of candidates) {
      const selector = relativeSelectorInItem(item, sub);
      if (!selector || seenSelectors.has(selector)) continue;
      seenSelectors.add(selector);

      const base = fieldBaseName(sub, headers, fieldCounter++);
      let key = base;
      let suffix = 2;
      while (usedKeys.has(key)) {
        key = `${base}_${suffix++}`;
      }
      usedKeys.add(key);
      fields[key] = selector;
    }
  }

  const count = Object.keys(fields).length;
  if (insideRepeating ? count < 1 : count < 2) return undefined;
  return fields;
}

/**
 * Given a user-picked element, produces a schema-valid Extract specification
 * detecting repeating items (`many: true`) and structured sub-fields (`fields`).
 */
export function buildExtractSpec(el: Element, doc: Document): Extract {
  const repeating = detectRepeatingItems(el, doc);

  if (repeating) {
    const context = buildContext(el, doc);
    const target: Target = context ? { locators: [{ css: repeating.css }], context } : { locators: [{ css: repeating.css }] };
    const fields = detectFields(repeating.items, true);
    return fields ? { target, many: true, fields } : { target, many: true };
  }

  const css = buildCssSelector(el, doc);
  const context = buildContext(el, doc);
  const target: Target = context ? { locators: [{ css }], context } : { locators: [{ css }] };
  const fields = detectFields([el], false);
  return fields ? { target, many: false, fields } : { target, many: false };
}
