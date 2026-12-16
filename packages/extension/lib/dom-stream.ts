/**
 * Continuous DOM push stream with debounce/maxWait coalescing and ChangeGate deduplication (S2, S5).
 * Pure DOM TypeScript: runs identically inside extension content scripts and Vitest/jsdom.
 */

export interface DomStreamOptions {
  debounceMs?: number;
  maxWaitMs?: number;
  ignoreRootId?: string;
}

export interface DomStream {
  start(): void;
  stop(): void;
  pushNow(): void;
}

const DEFAULT_DEBOUNCE_MS = 80;
const DEFAULT_MAX_WAIT_MS = 250;
const DEFAULT_IGNORE_ROOT_ID = "tabpilot-live-overlay";

const OBSERVED_ATTRIBUTES = [
  "value",
  "checked",
  "selected",
  "disabled",
  "aria-disabled",
  "aria-expanded",
  "aria-selected",
  "aria-checked",
  "aria-busy",
  "hidden",
  "style",
  "class",
] as const;

function isIgnoredElement(el: Element | null, ignoreRootId: string): boolean {
  let current: Element | null = el;
  while (current) {
    if ((ignoreRootId !== "" && current.id === ignoreRootId) || current.getAttribute("data-tabpilot-ui") === "true") {
      return true;
    }
    current = current.parentElement;
  }
  return false;
}

function isIgnoredNode(node: Node | null, ignoreRootId: string): boolean {
  if (!node) return false;
  // nodeType 1 === ELEMENT_NODE
  const el = node.nodeType === 1 ? (node as Element) : node.parentElement;
  return isIgnoredElement(el, ignoreRootId);
}

function isIgnoredMutation(record: MutationRecord, ignoreRootId: string): boolean {
  if (isIgnoredNode(record.target, ignoreRootId)) {
    return true;
  }
  if (record.type === "childList") {
    const total = record.addedNodes.length + record.removedNodes.length;
    if (total > 0) {
      let allIgnored = true;
      for (let i = 0; i < record.addedNodes.length; i++) {
        const node = record.addedNodes[i]!;
        if (node.nodeType !== 1 || !isIgnoredElement(node as Element, ignoreRootId)) {
          allIgnored = false;
          break;
        }
      }
      if (allIgnored) {
        for (let i = 0; i < record.removedNodes.length; i++) {
          const node = record.removedNodes[i]!;
          if (node.nodeType !== 1 || !isIgnoredElement(node as Element, ignoreRootId)) {
            allIgnored = false;
            break;
          }
        }
      }
      if (allIgnored) return true;
    }
  }
  return false;
}

/**
 * Fast, deterministic structural fingerprint for ChangeGate deduplication (S5).
 * Covers URL, loading state, elementCount, key element attributes, and page text.
 * Non-structural noise (revision numbers, documentId, CSS/animation attributes) is ignored.
 */
export function computeSnapshotFingerprint(snapshot: Record<string, unknown>): string {
  const url = typeof snapshot.url === "string" ? snapshot.url : "";
  const loading = Boolean(snapshot.loading);
  const elementCount = typeof snapshot.elementCount === "number" ? snapshot.elementCount : 0;
  const text = typeof snapshot.text === "string" ? snapshot.text : "";

  const elements: unknown[] = [];
  if (Array.isArray(snapshot.elements)) {
    for (const raw of snapshot.elements) {
      if (!raw || typeof raw !== "object") continue;
      const el = raw as Record<string, unknown>;
      elements.push([
        typeof el.ref === "string" ? el.ref : "",
        typeof el.role === "string" ? el.role : "",
        typeof el.name === "string" ? el.name : "",
        typeof el.value === "string" ? el.value : "",
        el.checked === undefined ? null : Boolean(el.checked),
        el.disabled === undefined ? null : Boolean(el.disabled),
      ]);
    }
  }

  return JSON.stringify([url, loading, elementCount, elements, text]);
}

export function createDomStream(
  doc: Document,
  capture: () => Record<string, unknown>,
  onPush: (snapshot: Record<string, unknown>) => void,
  options: DomStreamOptions = {},
): DomStream {
  const debounceMs = Math.max(0, options.debounceMs ?? DEFAULT_DEBOUNCE_MS);
  const maxWaitMs = Math.max(0, options.maxWaitMs ?? DEFAULT_MAX_WAIT_MS);
  const ignoreRootId = options.ignoreRootId ?? DEFAULT_IGNORE_ROOT_ID;

  let running = false;
  let observer: MutationObserver | null = null;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let maxWaitTimer: ReturnType<typeof setTimeout> | null = null;
  let lastFingerprint: string | null = null;

  const clearTimers = () => {
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    if (maxWaitTimer !== null) {
      clearTimeout(maxWaitTimer);
      maxWaitTimer = null;
    }
  };

  const pushNow = () => {
    clearTimers();
    const snapshot = capture();
    const fingerprint = computeSnapshotFingerprint(snapshot);
    if (fingerprint === lastFingerprint) return;
    lastFingerprint = fingerprint;
    onPush(snapshot);
  };

  const schedule = () => {
    if (!running) return;
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer);
    }
    debounceTimer = setTimeout(pushNow, debounceMs);
    if (maxWaitTimer === null && maxWaitMs > 0) {
      maxWaitTimer = setTimeout(pushNow, maxWaitMs);
    }
  };

  const onDocEvent = (event: Event) => {
    if (isIgnoredNode(event.target as Node | null, ignoreRootId)) return;
    schedule();
  };

  const onWinEvent = () => {
    schedule();
  };

  const start = () => {
    if (running) return;
    running = true;

    const ObserverCtor = doc.defaultView?.MutationObserver ?? globalThis.MutationObserver;
    const observeTarget = doc.documentElement ?? doc;
    if (typeof ObserverCtor === "function" && observeTarget) {
      observer = new ObserverCtor((records) => {
        if (!running) return;
        for (let i = 0; i < records.length; i++) {
          if (!isIgnoredMutation(records[i]!, ignoreRootId)) {
            schedule();
            return;
          }
        }
      });
      observer.observe(observeTarget, {
        childList: true,
        subtree: true,
        characterData: true,
        attributes: true,
        attributeFilter: [...OBSERVED_ATTRIBUTES],
      });
    }

    doc.addEventListener("input", onDocEvent, { capture: true, passive: true });
    doc.addEventListener("change", onDocEvent, { capture: true, passive: true });

    const win = doc.defaultView;
    if (win) {
      win.addEventListener("popstate", onWinEvent, { passive: true });
      win.addEventListener("hashchange", onWinEvent, { passive: true });
      win.addEventListener("load", onWinEvent, { passive: true });
    }

    pushNow();
  };

  const stop = () => {
    if (!running) return;
    running = false;
    clearTimers();

    if (observer) {
      observer.disconnect();
      observer = null;
    }

    doc.removeEventListener("input", onDocEvent, { capture: true });
    doc.removeEventListener("change", onDocEvent, { capture: true });

    const win = doc.defaultView;
    if (win) {
      win.removeEventListener("popstate", onWinEvent);
      win.removeEventListener("hashchange", onWinEvent);
      win.removeEventListener("load", onWinEvent);
    }
  };

  return { start, stop, pushNow };
}
