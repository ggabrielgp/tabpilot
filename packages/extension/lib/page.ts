import { isHostInDomain, type Extract, type Locator, type Target } from "@tabpilot/shared";
import { normalize, resolveTarget, visibleText, type Resolved } from "./locate.js";

/** One DOM action, with params already substituted. Runs inside the page. */
export type PageCommand =
  | { kind: "fill"; target: Target; value: string }
  | { kind: "select"; target: Target; value: string }
  | { kind: "click"; target: Target }
  | { kind: "waitFor"; target: Target; timeoutMs?: number }
  | { kind: "extract"; extract: Extract };

export type PageResult =
  | { ok: true; value?: unknown }
  | { ok: false; message: string; locatorsTried: Locator[]; offDomain?: true };

export interface PageOptions {
  /** How long fill/select/click/extract wait for their target. */
  timeoutMs?: number;
  pollMs?: number;
  /** The recipe domain: the command refuses to touch a page outside it. */
  domain?: string;
}

export const DEFAULT_TARGET_TIMEOUT_MS = 5_000;
export const DEFAULT_WAIT_FOR_TIMEOUT_MS = 10_000;
/** Result caps: only extracted fields reach the agent, and only this much of them. */
export const MAX_ITEMS = 100;
export const MAX_TEXT_CHARS = 2_000;
export const MAX_TOTAL_CHARS = 100_000;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitForTarget(doc: Document, target: Target, timeoutMs: number, pollMs: number): Promise<Resolved | null> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const found = resolveTarget(doc, target);
    if (found || Date.now() >= deadline) return found;
    await sleep(Math.min(pollMs, Math.max(0, deadline - Date.now())));
  }
}

const describe = (locator: Locator) => JSON.stringify(locator);
const fail = (message: string, locatorsTried: Locator[]): PageResult => ({ ok: false, message, locatorsTried });

function textOf(el: Element): string {
  const text = normalize(visibleText(el));
  return text.length > MAX_TEXT_CHARS ? `${text.slice(0, MAX_TEXT_CHARS)}…` : text;
}

function isDisabled(el: Element): boolean {
  return (el as HTMLButtonElement).disabled === true || el.getAttribute("aria-disabled") === "true";
}

function dispatch(el: Element, type: string) {
  el.dispatchEvent(new (el.ownerDocument.defaultView!.Event)(type, { bubbles: true }));
}

/** Sets value with the prototype setter, bypassing framework instance overrides (React's tracker). */
function setNativeValue(el: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement, value: string) {
  const proto = Object.getPrototypeOf(el);
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  if (setter) setter.call(el, value);
  else el.value = value;
}

function fill(found: Resolved, value: string): PageResult {
  const { element: el, locator, tried } = found;
  const view = el.ownerDocument.defaultView!;
  const isText =
    (el instanceof view.HTMLInputElement && !["button", "submit", "reset", "image", "checkbox", "radio", "file", "hidden"].includes(el.type)) ||
    el instanceof view.HTMLTextAreaElement;
  if (!isText && !(el as HTMLElement).isContentEditable && el.getAttribute("contenteditable") !== "true") {
    return fail(`element matched by ${describe(locator)} cannot be filled`, tried);
  }
  if (isDisabled(el) || (el as HTMLInputElement).readOnly) return fail(`element matched by ${describe(locator)} is disabled`, tried);
  (el as HTMLElement).focus?.();
  if (isText) setNativeValue(el as HTMLInputElement, value);
  else el.textContent = value;
  dispatch(el, "input");
  dispatch(el, "change");
  return { ok: true };
}

function select(found: Resolved, value: string): PageResult {
  const { element: el, locator, tried } = found;
  const view = el.ownerDocument.defaultView!;
  if (!(el instanceof view.HTMLSelectElement)) return fail(`element matched by ${describe(locator)} cannot be selected`, tried);
  if (isDisabled(el)) return fail(`element matched by ${describe(locator)} is disabled`, tried);
  const options = Array.from(el.options);
  const option =
    options.find((o) => o.value === value) ?? options.find((o) => normalize(o.textContent ?? "").toLowerCase() === normalize(value).toLowerCase());
  if (!option) return fail(`no option ${JSON.stringify(value)} in the select matched by ${describe(locator)}`, tried);
  el.focus?.();
  setNativeValue(el, option.value);
  dispatch(el, "input");
  dispatch(el, "change");
  return { ok: true };
}

function click(found: Resolved): PageResult {
  const { element: el, locator, tried } = found;
  if (isDisabled(el)) return fail(`element matched by ${describe(locator)} is disabled`, tried);
  const view = el.ownerDocument.defaultView!;
  (el as HTMLElement).scrollIntoView?.({ block: "center" });
  const Pointer = view.PointerEvent ?? view.MouseEvent;
  const init = { bubbles: true, cancelable: true, composed: true, view };
  el.dispatchEvent(new Pointer("pointerdown", init));
  el.dispatchEvent(new view.MouseEvent("mousedown", init));
  el.dispatchEvent(new Pointer("pointerup", init));
  el.dispatchEvent(new view.MouseEvent("mouseup", init));
  (el as HTMLElement).click();
  return { ok: true };
}

function extractValue(found: Resolved | null, extract: Extract): unknown {
  const elements = found ? (extract.many ? found.elements : [found.element]) : [];
  const read = (el: Element) => {
    if (!extract.fields) return textOf(el);
    return Object.fromEntries(
      Object.entries(extract.fields).map(([field, selector]) => {
        let match: Element | null = null;
        try {
          match = el.querySelector(selector);
        } catch {
          match = null;
        }
        return [field, match ? textOf(match) : null];
      }),
    );
  };
  if (!extract.many) return read(elements[0]!);
  const items: unknown[] = [];
  let total = 0;
  for (const el of elements.slice(0, MAX_ITEMS)) {
    const item = read(el);
    total += JSON.stringify(item).length;
    if (total > MAX_TOTAL_CHARS) break;
    items.push(item);
  }
  return items;
}

export async function runPageCommand(doc: Document, command: PageCommand, options: PageOptions = {}): Promise<PageResult> {
  if (options.domain !== undefined) {
    // Checked in the page itself: a redirect may land between the background's
    // URL check and this command.
    const host = doc.location?.hostname ?? "";
    if (!host || !isHostInDomain(host, options.domain)) {
      return { ok: false, offDomain: true, message: `page host "${host}" is outside the recipe domain "${options.domain}"`, locatorsTried: [] };
    }
  }
  const pollMs = options.pollMs ?? 100;
  const targetTimeout = options.timeoutMs ?? DEFAULT_TARGET_TIMEOUT_MS;

  if (command.kind === "extract") {
    const { extract } = command;
    // A list may legitimately be empty: look once. A single value waits for its target.
    const found = extract.many ? resolveTarget(doc, extract.target) : await waitForTarget(doc, extract.target, targetTimeout, pollMs);
    if (!found && !extract.many) return fail(`no element matched within ${targetTimeout} ms`, extract.target.locators);
    return { ok: true, value: extractValue(found, extract) };
  }

  const timeout = command.kind === "waitFor" ? (command.timeoutMs ?? DEFAULT_WAIT_FOR_TIMEOUT_MS) : targetTimeout;
  const found = await waitForTarget(doc, command.target, timeout, pollMs);
  if (!found) return fail(`no element matched within ${timeout} ms`, command.target.locators);

  switch (command.kind) {
    case "waitFor":
      return { ok: true };
    case "fill":
      return fill(found, command.value);
    case "select":
      return select(found, command.value);
    case "click":
      return click(found);
  }
}
