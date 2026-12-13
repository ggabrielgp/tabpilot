import type { Extract, Step } from "@tabpilot/shared";
import { normalize } from "./locate.js";
import { buildExtractSpec, buildTarget, isRecorderUi } from "./locator-builder.js";
import { runPageCommand } from "./page.js";

const INTERACTIVE_SELECTOR = [
  "button",
  "a[href]",
  '[role="button"]',
  '[role="link"]',
  '[role="tab"]',
  '[role="menuitem"]',
  'input[type="submit"]',
  'input[type="button"]',
  'input[type="checkbox"]',
  'input[type="radio"]',
].join(", ");

const NON_FILLABLE_INPUT_TYPES = new Set([
  "button",
  "submit",
  "reset",
  "image",
  "checkbox",
  "radio",
  "file",
  "hidden",
  "range",
  "color",
]);

const PASSWORD_WARNING = "Skipped password field: TabPilot does not record passwords.";

export interface PickResult {
  extract: Extract;
  preview: unknown;
}

export interface RecorderCallbacks {
  onStep(step: Step): void;
  onWarning(warning: string): void;
  onPick(result: PickResult): void;
  onPickCancel?: () => void;
}

export interface RecorderController {
  startRecording(): void;
  stopRecording(): void;
  isRecording(): boolean;
  startPicker(): void;
  stopPicker(): void;
  isPicking(): boolean;
  destroy(): void;
}

function eventElement(event: Event): Element | null {
  const raw = event.target;
  if (!raw || typeof raw !== "object") return null;
  const node = raw as Node;
  const el = node.nodeType === 1 ? (node as Element) : node.nodeType === 3 ? node.parentElement : null;
  if (!el || isRecorderUi(el)) return null;
  return el;
}

function inputType(el: Element): string {
  return (el.getAttribute("type") ?? "text").trim().toLowerCase() || "text";
}

function isPasswordInput(el: Element): boolean {
  return el.localName === "input" && inputType(el) === "password";
}

function isFillableElement(el: Element): boolean {
  if (el.localName === "textarea") return true;
  if (el.localName === "input") return !NON_FILLABLE_INPUT_TYPES.has(inputType(el));
  return false;
}

function shouldSkipClick(el: Element): boolean {
  if (isFillableElement(el)) return true;
  if (el.localName === "select" || el.localName === "option") return true;
  if ((el as HTMLElement).isContentEditable || el.getAttribute("contenteditable") === "true") return true;
  return false;
}

function createHighlightOverlay(doc: Document): HTMLElement {
  const overlay = doc.createElement("div");
  overlay.setAttribute("data-tabpilot-ui", "true");
  overlay.style.position = "fixed";
  overlay.style.pointerEvents = "none";
  overlay.style.zIndex = "2147483647";
  overlay.style.boxSizing = "border-box";
  overlay.style.border = "2px solid #2563eb";
  overlay.style.background = "rgba(37, 99, 235, 0.12)";
  overlay.style.borderRadius = "2px";
  overlay.style.display = "none";
  (doc.body ?? doc.documentElement).appendChild(overlay);
  return overlay;
}

function positionOverlay(overlay: HTMLElement, target: Element): void {
  const rect = target.getBoundingClientRect();
  overlay.style.top = `${rect.top}px`;
  overlay.style.left = `${rect.left}px`;
  overlay.style.width = `${rect.width}px`;
  overlay.style.height = `${rect.height}px`;
  overlay.style.display = "block";
}

/**
 * Pure DOM recorder & element picker controller (no browser.* APIs).
 * Runs identically inside content scripts and jsdom unit tests.
 */
export function createRecorder(doc: Document, callbacks: RecorderCallbacks): RecorderController {
  let recording = false;
  let picking = false;
  let destroyed = false;
  let overlay: HTMLElement | null = null;
  let lastFill: { el: Element; value: string } | null = null;
  let warnedPasswordEls = new WeakSet<Element>();

  const emitStep = (step: Step) => {
    if (destroyed) return;
    callbacks.onStep(step);
  };

  const handleRecordClick = (event: Event) => {
    if (!recording || picking || destroyed) return;
    const raw = eventElement(event);
    if (!raw) return;

    const targetEl = raw.closest(INTERACTIVE_SELECTOR) ?? raw;
    if (isRecorderUi(targetEl)) return;
    if (shouldSkipClick(targetEl)) return;

    lastFill = null;
    emitStep({ op: "click", target: buildTarget(targetEl, doc) });
  };

  const handleFillEvent = (event: Event, isChange: boolean) => {
    if (!recording || picking || destroyed) return;
    const el = eventElement(event);
    if (!el || !isFillableElement(el)) return;

    // Security (S4): never capture password values; warn instead.
    if (isPasswordInput(el)) {
      if (!warnedPasswordEls.has(el)) {
        warnedPasswordEls.add(el);
        callbacks.onWarning(PASSWORD_WARNING);
      }
      return;
    }

    const value = (el as HTMLInputElement | HTMLTextAreaElement).value;
    if (isChange && lastFill && lastFill.el === el && lastFill.value === value) {
      return;
    }
    lastFill = { el, value };
    emitStep({ op: "fill", target: buildTarget(el, doc), value });
  };

  const handleRecordInput = (event: Event) => {
    handleFillEvent(event, false);
  };

  const handleRecordChange = (event: Event) => {
    if (!recording || picking || destroyed) return;
    const el = eventElement(event);
    if (!el) return;

    if (el.localName === "select") {
      const selectEl = el as HTMLSelectElement;
      const selected = selectEl.selectedOptions?.[0] ?? selectEl.options[selectEl.selectedIndex];
      const label = selected ? normalize(selected.textContent ?? "") : "";
      const value = label || selectEl.value;
      lastFill = null;
      emitStep({ op: "select", target: buildTarget(selectEl, doc), value });
      return;
    }

    handleFillEvent(event, true);
  };

  const removeOverlay = () => {
    overlay?.remove();
    overlay = null;
  };

  const handlePickerHover = (event: Event) => {
    if (!picking || !overlay || destroyed) return;
    const target = eventElement(event);
    if (!target) return;
    positionOverlay(overlay, target);
  };

  const handlePickerClick = (event: Event) => {
    if (!picking || destroyed) return;
    const target = eventElement(event);
    if (!target) return;

    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();

    stopPicker();

    const extract = buildExtractSpec(target, doc);
    const host = doc.location?.hostname || undefined;
    const options = host ? { domain: host, timeoutMs: 0, pollMs: 0 } : { timeoutMs: 0, pollMs: 0 };

    void runPageCommand(doc, { kind: "extract", extract }, options).then((res) => {
      if (destroyed) return;
      callbacks.onPick({ extract, preview: res.ok ? res.value : null });
    });
  };

  const handlePickerKeydown = (event: Event) => {
    if (!picking || destroyed) return;
    const keyEvent = event as KeyboardEvent;
    if (keyEvent.key !== "Escape") return;

    event.preventDefault();
    event.stopPropagation();
    stopPicker();
    callbacks.onPickCancel?.();
  };

  const startRecording = () => {
    if (destroyed || recording) return;
    recording = true;
    lastFill = null;
    warnedPasswordEls = new WeakSet<Element>();
    doc.addEventListener("click", handleRecordClick, true);
    doc.addEventListener("input", handleRecordInput, true);
    doc.addEventListener("change", handleRecordChange, true);
  };

  const stopRecording = () => {
    if (!recording) return;
    recording = false;
    lastFill = null;
    doc.removeEventListener("click", handleRecordClick, true);
    doc.removeEventListener("input", handleRecordInput, true);
    doc.removeEventListener("change", handleRecordChange, true);
  };

  const startPicker = () => {
    if (destroyed || picking) return;
    picking = true;
    overlay = createHighlightOverlay(doc);
    doc.addEventListener("mouseover", handlePickerHover, true);
    doc.addEventListener("mousemove", handlePickerHover, true);
    doc.addEventListener("click", handlePickerClick, true);
    doc.addEventListener("keydown", handlePickerKeydown, true);
  };

  const stopPicker = () => {
    if (!picking) return;
    picking = false;
    removeOverlay();
    doc.removeEventListener("mouseover", handlePickerHover, true);
    doc.removeEventListener("mousemove", handlePickerHover, true);
    doc.removeEventListener("click", handlePickerClick, true);
    doc.removeEventListener("keydown", handlePickerKeydown, true);
  };

  const destroy = () => {
    destroyed = true;
    stopRecording();
    stopPicker();
    removeOverlay();
  };

  return {
    startRecording,
    stopRecording,
    isRecording: () => recording,
    startPicker,
    stopPicker,
    isPicking: () => picking,
    destroy,
  };
}
