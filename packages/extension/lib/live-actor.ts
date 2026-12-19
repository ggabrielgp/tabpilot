import {
  httpUrlProblem,
  type BridgeErrorCode,
  type LiveAction,
  type SnapshotAfter,
  type Locator,
  type Step,
  type Target,
} from "@tabpilot/shared";
import { getStrings, normalizeLocale, type Locale } from "./i18n.js";
import { isVisible, normalize, resolveTarget } from "./locate.js";
import { buildTarget } from "./locator-builder.js";
import {
  createLiveOverlay,
  normalizePillCorner,
  type LiveOverlay,
  type PillCorner,
} from "./live-overlay.js";
import type { ConnectionState } from "./native-bridge.js";
import {
  createPageActivity,
  createRefRegistry,
  isNonOverlayMutation,
  isPasswordInput,
  isTabPilotUi,
  snapshotPageText,
  snapshotShapeKey,
  takeSnapshot,
  visiblePageText,
  type PageSnapshot,
  type SnapshotOptions,
} from "./live-snapshot.js";
import { diffSnapshots, isDiffWorthSending, type SnapshotBaseRef, type SnapshotDiff } from "./snapshot-diff.js";

/**
 * Live page batch actor (S1, S2, S3, S4).
 * Pure DOM TypeScript: owns a RefRegistry and LiveOverlay, executes multi-step
 * batches with visual feedback, reactive SPA DOM-settle, live step tracing,
 * Pause/Takeover, password refusal, and goto handoff.
 */

export type LiveActionInput = LiveAction;

export interface BatchStepInfo {
  index: number;
  op: LiveActionInput["op"];
  locatorsTried: Locator[];
}

export interface BatchSuccess {
  ok: true;
  completedSteps: number;
  navigateTo?: string;
  nextIndex?: number;
  remainingActions?: LiveActionInput[];
  /**
   * Set by the browser adapter (never by the content script) when a click or key press
   * navigated the page and unloaded the content script mid-batch: `completedSteps` actions
   * ran and `remainingActions` still have to run on the new page.
   */
  navigated?: true;
  /**
   * Set by the content script when the last action it ran (a click on a link or submit button, or
   * Enter in a form field) may have started a full-page navigation that the page did not cancel.
   * The browser adapter then waits a short, bounded window for the navigation to show up before it
   * answers. When actions were left over, the batch stops right after this one and they come back
   * in `remainingActions`, so they never run on the page that is about to be replaced.
   */
  navigationLikely?: true;
  /** A diff against `snapshotBase` when one applies, otherwise a full snapshot. */
  snapshot?: PageSnapshot | SnapshotDiff;
  recordedSteps?: Step[];
}

export interface BatchFailure {
  ok: false;
  code: BridgeErrorCode;
  message: string;
  completedSteps: number;
  paused?: true;
  /**
   * Set by the browser adapter when the page navigated mid-batch but the remaining actions
   * could not be resumed on the new page (load timeout, unknown progress). `completedSteps`
   * is the number of actions confirmed to have run; the rest did not.
   */
  navigationInterrupted?: true;
  step?: BatchStepInfo;
  recordedSteps?: Step[];
}

export type BatchResult = BatchSuccess | BatchFailure;

export type HumanWaitResult =
  | { ok: true; resumed: true; url: string; title: string }
  | { ok: false; code: "timeout"; message: string };

export interface LiveActorOptions {
  animationMs?: number;
  pollMs?: number;
  locale?: Locale;
  corner?: PillCorner;
  settleQuietMs?: number;
  settleMaxMs?: number;
  /** DOM quiet window of the `loading` flag and of the page-settled wait (default 300 ms). */
  pageQuietMs?: number;
  /** How long a `beforeunload` keeps the page-settled wait from resolving (default 2000 ms). */
  navigationGraceMs?: number;
  onPause?: () => void;
  onRelease?: () => void;
  onCornerChange?: (corner: PillCorner) => void;
  connectionState?: ConnectionState;
  onToggleConnection?: (action: "connect" | "disconnect") => void;
}

export interface BatchProgress {
  completedSteps: number;
  recordedSteps: Step[];
}

export interface RunBatchOptions {
  visual?: boolean;
  snapshotAfter?: SnapshotAfter;
  /** Shapes the snapshot taken after the batch (compact by default). */
  snapshotOptions?: SnapshotOptions;
  /**
   * The snapshot the agent already holds. A diff is only produced when it is exactly the last
   * snapshot this actor made, for this document and with the same options; otherwise the reply
   * is a full snapshot.
   */
  snapshotBase?: SnapshotBaseRef;
  onGoto?: (url: string) => Promise<void>;
  /**
   * Called synchronously right after a click or key press ran, before the page settles.
   * Such an action may start a full-page navigation that unloads the script before the
   * batch can reply, so this is the only way to learn how many actions already ran.
   */
  onProgress?: (progress: BatchProgress) => void;
}

export interface LiveActor {
  snapshot(opts?: SnapshotOptions): PageSnapshot;
  setLocale(locale: Locale): void;
  setCorner(corner: PillCorner): void;
  setConnectionState(state: ConnectionState): void;
  setStandby(text?: string): void;
  hideOverlay(): void;
  startHandoff(reason: string, onResume?: () => void): void;
  pause(): void;
  isPaused(): boolean;
  waitForHuman(reason: string, timeoutMs?: number): Promise<HumanWaitResult>;
  resumeHuman(): void;
  /** Waits until DOM is quiet for quietMs and two animation frames paint, or until timeoutMs expires (S6). */
  waitForPaint(quietMs: number, timeoutMs: number): Promise<{ ok: true; painted: boolean }>;
  runBatch(actions: LiveActionInput[], options?: RunBatchOptions): Promise<BatchResult>;
  destroy(): void;
}

const DEFAULT_SCROLL_AMOUNT = 500;
/** Default timeouts of `waitFor`: for an element/text, and for the page-settled wait. The schema caps both at 30 s. */
const DEFAULT_WAIT_FOR_TIMEOUT_MS = 5_000;
const DEFAULT_SETTLED_TIMEOUT_MS = 10_000;
/** Minimum gap between two re-checks of a wait condition woken by DOM changes. */
const DEFAULT_POLL_MS = 50;
/** Safety re-check of a wait: catches what observers cannot see (open shadow roots, iframes, layout). */
const WAIT_RESCAN_MS = 250;
/**
 * DOM-settle: a click/Enter returns once the DOM was quiet for DEFAULT_SETTLE_QUIET_MS (at most
 * DEFAULT_SETTLE_MAX_MS). Known limit (A2): an element a click renders later than that, e.g. after a
 * slow network request, is missing from the diff of that reply and shows up in the next snapshot.
 * Raising the quiet window would make every non-navigating click slower (it replaced a fixed 150 ms
 * wait), so callers that expect a late render add a `waitFor` after the click or call `browser_snapshot`.
 */
const DEFAULT_SETTLE_QUIET_MS = 100;
const DEFAULT_SETTLE_MAX_MS = 500;
const NON_FILLABLE_INPUT_TYPES = new Set([
  "button",
  "submit",
  "reset",
  "image",
  "checkbox",
  "radio",
  "file",
  "hidden",
]);


function isDisabled(el: Element): boolean {
  return (el as HTMLButtonElement).disabled === true || el.getAttribute("aria-disabled") === "true";
}

function isEditableContent(el: Element): boolean {
  const attr = el.getAttribute("contenteditable");
  if ((el as HTMLElement).isContentEditable) return true;
  if (attr === null) return false;
  const normalized = attr.trim().toLowerCase();
  return normalized === "" || normalized === "true";
}

function dispatchEvent(el: Element, type: string) {
  const view = el.ownerDocument.defaultView!;
  el.dispatchEvent(new view.Event(type, { bubbles: true }));
}

/** Sets value with the prototype setter so React/Vue input trackers observe the update. */
function setNativeValue(el: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement, value: string) {
  const proto = Object.getPrototypeOf(el);
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  if (setter) setter.call(el, value);
  else el.value = value;
}

/** Input types that never submit their form on Enter (they are buttons or have no text to commit). */
const NO_IMPLICIT_SUBMIT_INPUT_TYPES = new Set(["button", "submit", "reset", "image", "file", "hidden"]);
/** Input types that block implicit submission when a form has no submit button (HTML spec). */
const BLOCKING_FIELD_TYPES = new Set([
  "text",
  "search",
  "url",
  "tel",
  "email",
  "password",
  "date",
  "month",
  "week",
  "time",
  "datetime-local",
  "number",
]);

const inputType = (el: Element): string => ((el as HTMLInputElement).type || el.getAttribute("type") || "text").toLowerCase();

/** A control that submits its form when activated: <button> (default type submit), input submit/image. */
function isSubmitButton(el: Element): boolean {
  const tag = el.tagName.toLowerCase();
  if (tag === "button") return inputType(el) === "submit";
  if (tag === "input") return inputType(el) === "submit" || inputType(el) === "image";
  return false;
}

/**
 * Implicit submission as a browser does it when Enter is pressed in a form field: the form's default
 * button (its first submit button) is clicked unless it is disabled; a form without one only submits
 * when it has at most one field that blocks implicit submission. Synthetic key events never trigger
 * this by themselves, so the actor performs it. Returns whether a submission was started.
 */
function submitImplicitly(form: HTMLFormElement, view: Window & typeof globalThis): boolean {
  const controls = Array.from(form.elements) as Element[];
  const defaultButton = controls.find(isSubmitButton);
  if (defaultButton) {
    if ((defaultButton as HTMLButtonElement).disabled) return false;
    (defaultButton as HTMLElement).click();
    return true;
  }
  const blocking = controls.filter(
    (c) => c.tagName.toLowerCase() === "input" && BLOCKING_FIELD_TYPES.has(inputType(c)),
  ).length;
  if (blocking > 1) return false;
  requestSubmit(form, view);
  return true;
}

function requestSubmit(form: HTMLFormElement, view: Window & typeof globalThis): void {
  try {
    if (typeof form.requestSubmit === "function") {
      form.requestSubmit();
      return;
    }
  } catch {
    // Fall through to a plain submit event.
  }
  form.dispatchEvent(new view.Event("submit", { bubbles: true, cancelable: true }));
}

/**
 * Whether activating `el` would start a full-page navigation of this tab, judged before the click:
 * a link to another document, or a submit button of a form that targets this tab. A click on anything
 * else (a plain button, a link to a fragment, a mailto: link, a link that opens a new tab) is not.
 */
function isNavigationCandidate(el: Element, doc: Document): boolean {
  const link = el.closest?.("a[href], area[href]");
  if (link) {
    const target = (link.getAttribute("target") ?? "").trim().toLowerCase();
    if (target !== "" && target !== "_self" && target !== "_top" && target !== "_parent") return false;
    if (link.hasAttribute("download")) return false;
    try {
      const url = new URL(link.getAttribute("href") ?? "", doc.baseURI);
      if (url.protocol !== "http:" && url.protocol !== "https:") return false;
      const here = doc.URL.split("#")[0];
      return !(url.hash !== "" && url.href.split("#")[0] === here);
    } catch {
      return false;
    }
  }
  const button = el.closest?.("button, input");
  if (button && isSubmitButton(button)) {
    const form = (button as HTMLButtonElement).form;
    if (!form || (button as HTMLButtonElement).disabled) return false;
    const target = (button.getAttribute("formtarget") ?? form.getAttribute("target") ?? "").trim().toLowerCase();
    if (target !== "" && target !== "_self" && target !== "_top" && target !== "_parent") return false;
    return (button.getAttribute("formmethod") ?? form.getAttribute("method") ?? "").toLowerCase() !== "dialog";
  }
  return false;
}

/**
 * Watches the default actions the page lets through while an action runs: whether a click or a
 * form submission was cancelled by the page (a script that handles it itself, such as client-side
 * routing). The listeners sit on the document, so they run after the page's own handlers.
 */
function watchDefaultActions(doc: Document) {
  let cancelled = false;
  const onEvent = (event: Event) => {
    if (event.defaultPrevented) cancelled = true;
  };
  doc.addEventListener("click", onEvent);
  doc.addEventListener("submit", onEvent);
  return {
    /** True when the page cancelled the click or the submission. */
    stop(): boolean {
      doc.removeEventListener("click", onEvent);
      doc.removeEventListener("submit", onEvent);
      return cancelled;
    },
  };
}

interface DomSettler {
  wait(): Promise<void>;
  cancel(): void;
}

const NOOP_SETTLER: DomSettler = {
  wait: () => Promise.resolve(),
  cancel: () => {},
};

/**
 * Reactive SPA DOM-settle observer (S1): attaches BEFORE click / Enter fires,
 * ignores mutations inside `[data-tabpilot-ui="true"]`, resolves once mutations
 * stay quiet for `quietMs` (or immediately after `quietMs` if none occur),
 * capped strictly at `maxMs`.
 */
function createDomSettler(
  doc: Document,
  quietMs: number,
  maxMs: number,
  activeCancels: Set<() => void>,
): DomSettler {
  if (quietMs <= 0 || maxMs <= 0) return NOOP_SETTLER;
  const root = doc.body ?? doc.documentElement;
  const ObserverCtor = doc.defaultView?.MutationObserver ?? globalThis.MutationObserver;
  if (!root || typeof ObserverCtor !== "function") return NOOP_SETTLER;

  let done = false;
  let waiting = false;
  let quietTimer: ReturnType<typeof setTimeout> | null = null;
  let maxTimer: ReturnType<typeof setTimeout> | null = null;
  let resolveWait: (() => void) | null = null;

  const finish = () => {
    if (done) return;
    done = true;
    activeCancels.delete(finish);
    observer.disconnect();
    if (quietTimer !== null) {
      clearTimeout(quietTimer);
      quietTimer = null;
    }
    if (maxTimer !== null) {
      clearTimeout(maxTimer);
      maxTimer = null;
    }
    const resolve = resolveWait;
    resolveWait = null;
    resolve?.();
  };

  const resetQuietTimer = () => {
    if (done || !waiting) return;
    if (quietTimer !== null) clearTimeout(quietTimer);
    quietTimer = setTimeout(finish, quietMs);
  };

  const observer = new ObserverCtor((records) => {
    if (done) return;
    if (records.some(isNonOverlayMutation)) {
      resetQuietTimer();
    }
  });

  observer.observe(root, {
    childList: true,
    subtree: true,
  });
  activeCancels.add(finish);

  return {
    wait(): Promise<void> {
      if (done) return Promise.resolve();
      waiting = true;
      return new Promise((resolve) => {
        resolveWait = resolve;
        maxTimer = setTimeout(finish, maxMs);
        resetQuietTimer();
      });
    },
    cancel: finish,
  };
}

type WaitCheck = { met: true } | { met: false; retryInMs?: number };
type WaitOutcome = "met" | "timeout" | "paused";

interface WaitOptions {
  timeoutMs: number;
  /** Minimum gap between re-checks woken by DOM changes. */
  minGapMs: number;
  isPaused: () => boolean;
  /** Cancel hooks of active waits; Pause/Release resolve them as "paused". */
  cancels: Set<() => void>;
}

/**
 * Event-driven wait (S2): checks `check` now, then again whenever the DOM changes (MutationObserver,
 * throttled to one check per `minGapMs`), when the document finishes loading, at the moment `check`
 * says to retry (`retryInMs`) and at a slow safety interval; never in a tight loop. A last check runs
 * at the deadline. Overlay-only mutations are ignored.
 */
function waitUntil(doc: Document, check: () => WaitCheck, opts: WaitOptions): Promise<WaitOutcome> {
  return new Promise((resolve) => {
    const view = doc.defaultView;
    const ObserverCtor = view?.MutationObserver ?? globalThis.MutationObserver;
    const root = doc.documentElement;
    let done = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let timerAt = Number.POSITIVE_INFINITY;
    let lastRunAt = Number.NEGATIVE_INFINITY;

    const schedule = (delayMs: number) => {
      const at = Date.now() + Math.max(0, delayMs);
      if (timer !== null) {
        if (timerAt <= at) return;
        clearTimeout(timer);
      }
      timerAt = at;
      timer = setTimeout(run, Math.max(0, delayMs));
    };
    const wake = () => {
      if (!done) schedule(lastRunAt + opts.minGapMs - Date.now());
    };
    const observer =
      root && typeof ObserverCtor === "function"
        ? new ObserverCtor((records) => {
            if (records.some(isNonOverlayMutation)) wake();
          })
        : null;
    observer?.observe(root, { childList: true, subtree: true, attributes: true, characterData: true });
    doc.addEventListener("readystatechange", wake);
    view?.addEventListener("load", wake);

    const finish = (outcome: WaitOutcome) => {
      if (done) return;
      done = true;
      opts.cancels.delete(cancel);
      observer?.disconnect();
      doc.removeEventListener("readystatechange", wake);
      view?.removeEventListener("load", wake);
      if (timer !== null) clearTimeout(timer);
      clearTimeout(deadlineTimer);
      resolve(outcome);
    };
    const cancel = () => finish("paused");
    opts.cancels.add(cancel);

    const deadlineTimer = setTimeout(() => {
      if (done) return;
      if (opts.isPaused()) return finish("paused");
      finish(check().met ? "met" : "timeout");
    }, opts.timeoutMs);

    function run() {
      timer = null;
      timerAt = Number.POSITIVE_INFINITY;
      if (done) return;
      if (opts.isPaused()) return finish("paused");
      lastRunAt = Date.now();
      const result = check();
      if (result.met) return finish("met");
      schedule(Math.min(result.retryInMs ?? WAIT_RESCAN_MS, WAIT_RESCAN_MS));
    }
    run();
  });
}

export function createLiveActor(doc: Document, options: LiveActorOptions = {}): LiveActor {
  const pollMs = options.pollMs ?? DEFAULT_POLL_MS;
  const settleQuietMs =
    options.settleQuietMs !== undefined
      ? Math.max(0, options.settleQuietMs)
      : options.animationMs === 0
        ? 0
        : DEFAULT_SETTLE_QUIET_MS;
  const settleMaxMs =
    options.settleMaxMs !== undefined
      ? Math.max(0, options.settleMaxMs)
      : options.animationMs === 0
        ? 0
        : DEFAULT_SETTLE_MAX_MS;

  let locale: Locale = normalizeLocale(options.locale);
  const registry = createRefRegistry();
  /** Observes the page from now on: feeds the snapshots' `loading` flag and the page-settled wait (S2, S7). */
  const activity = createPageActivity(doc, {
    ...(options.pageQuietMs !== undefined ? { quietMs: options.pageQuietMs } : {}),
    ...(options.navigationGraceMs !== undefined ? { navigationGraceMs: options.navigationGraceMs } : {}),
  });
  /** The last snapshot made in this document: the only valid base for a diff. */
  let lastSnapshot: { snapshot: PageSnapshot; shape: string } | null = null;
  const activeSettleCancels = new Set<() => void>();
  let paused = false;
  let bannerHandoffActive = false;

  const cancelActiveSettles = () => {
    for (const cancel of Array.from(activeSettleCancels)) {
      cancel();
    }
    activeSettleCancels.clear();
  };

  const overlay: LiveOverlay = createLiveOverlay(doc, {
    animationMs: options.animationMs,
    locale,
    corner: options.corner,
    connectionState: options.connectionState,
    onPause: () => {
      paused = true;
      bannerHandoffActive = false;
      cancelActiveSettles();
      overlay.hide();
      options.onPause?.();
    },
    onRelease: () => {
      paused = true;
      bannerHandoffActive = false;
      cancelActiveSettles();
      overlay.hide();
      options.onRelease?.();
    },
    onCornerChange: (corner) => {
      options.onCornerChange?.(corner);
    },
    onToggleConnection: (action) => {
      options.onToggleConnection?.(action);
    },
  });

  const dismissBannerHandoff = () => {
    if (!bannerHandoffActive) return;
    bannerHandoffActive = false;
    overlay.hideHandoff();
  };

  const pausedFailure = (completedSteps: number, recordedSteps: Step[]): BatchFailure => ({
    ok: false,
    code: "paused_by_user",
    paused: true,
    completedSteps,
    message: "Paused by user — waiting for human takeover",
    recordedSteps,
  });

  const stepFailure = (
    index: number,
    op: LiveActionInput["op"],
    completedSteps: number,
    message: string,
    locatorsTried: Locator[] = [],
    code: BridgeErrorCode = "step_failed",
    recordedSteps: Step[] = [],
  ): BatchFailure => ({
    ok: false,
    code,
    completedSteps,
    step: { index, op, locatorsTried },
    message,
    recordedSteps,
  });

  /** Full snapshot; becomes the new diff base. */
  const captureFull = (opts?: SnapshotOptions): PageSnapshot => {
    const snapshot = takeSnapshot(doc, registry, opts, activity);
    lastSnapshot = { snapshot, shape: snapshotShapeKey(opts) };
    return snapshot;
  };

  /**
   * Snapshot after a batch. Returns a diff when the agent's base is exactly the last snapshot of
   * this document with the same shape and the change is small; otherwise a full snapshot.
   */
  const captureAfterBatch = (
    delivery: "diff" | "full",
    opts: SnapshotOptions = {},
    base?: SnapshotBaseRef,
  ): PageSnapshot | SnapshotDiff => {
    const previous = lastSnapshot;
    const shape = snapshotShapeKey(opts);
    const diffable =
      delivery === "diff" &&
      previous !== null &&
      base !== undefined &&
      previous.shape === shape &&
      base.documentId === registry.documentId() &&
      base.revision === previous.snapshot.revision;
    if (!diffable) return captureFull(opts);

    // Diffs carry no page text unless asked for; full snapshots keep it (read it via browser_snapshot).
    const next = takeSnapshot(doc, registry, { ...opts, includeText: opts.includeText === true }, activity);
    lastSnapshot = { snapshot: next, shape };
    const diff = diffSnapshots(previous.snapshot, next);
    if (isDiffWorthSending(diff, previous.snapshot, next)) {
      if (next.text !== undefined) diff.text = next.text;
      return diff;
    }
    if (opts.includeText !== false && next.text === undefined) next.text = snapshotPageText(doc);
    return next;
  };

  type ResolveResult =
    | { ok: true; element: Element; locatorsTried: Locator[] }
    | { ok: false; failure: BatchFailure };

  const resolveActionElement = (
    index: number,
    op: LiveActionInput["op"],
    completedSteps: number,
    recordedSteps: Step[],
    ref?: string,
    target?: Target,
  ): ResolveResult => {
    if (ref !== undefined) {
      const el = registry.get(ref);
      if (!el) {
        return {
          ok: false,
          failure: stepFailure(
            index,
            op,
            completedSteps,
            `element ref ${ref} is no longer on the page; take a fresh snapshot`,
            [],
            "step_failed",
            recordedSteps,
          ),
        };
      }
      return { ok: true, element: el, locatorsTried: [] };
    }
    if (target !== undefined) {
      const found = resolveTarget(doc, target);
      if (!found || isTabPilotUi(found.element)) {
        return {
          ok: false,
          failure: stepFailure(
            index,
            op,
            completedSteps,
            "no element matched target",
            target.locators,
            "step_failed",
            recordedSteps,
          ),
        };
      }
      return { ok: true, element: found.element, locatorsTried: found.tried };
    }
    return {
      ok: false,
      failure: stepFailure(index, op, completedSteps, `${op} requires a ref or target`, [], "step_failed", recordedSteps),
    };
  };

  return {
    snapshot(opts?: SnapshotOptions): PageSnapshot {
      dismissBannerHandoff();
      return captureFull(opts);
    },

    setLocale(nextLocale: Locale): void {
      locale = normalizeLocale(nextLocale);
      overlay.setLocale(locale);
    },

    setCorner(nextCorner: PillCorner): void {
      overlay.setCorner(normalizePillCorner(nextCorner));
    },

    setConnectionState(state: ConnectionState): void {
      overlay.setConnectionState(state);
    },

    setStandby(text?: string): void {
      overlay.setStandby(text);
    },

    hideOverlay(): void {
      bannerHandoffActive = false;
      overlay.hide();
    },

    startHandoff(reason: string, onResume?: () => void): void {
      bannerHandoffActive = true;
      overlay.showHandoffBanner(reason, () => {
        bannerHandoffActive = false;
        onResume?.();
      });
    },

    pause(): void {
      paused = true;
      bannerHandoffActive = false;
      cancelActiveSettles();
      overlay.hide();
    },

    isPaused(): boolean {
      return paused;
    },

    resumeHuman(): void {
      bannerHandoffActive = false;
      overlay.resumeHandoff();
    },

    waitForPaint(quietMs: number, timeoutMs: number): Promise<{ ok: true; painted: boolean }> {
      const clampedTimeout = Math.max(1, Math.min(timeoutMs, 10_000));
      const clampedQuiet = Math.max(0, Math.min(quietMs, clampedTimeout));
      const root = doc.body ?? doc.documentElement;
      const ObserverCtor = doc.defaultView?.MutationObserver ?? globalThis.MutationObserver;
      const raf =
        doc.defaultView?.requestAnimationFrame?.bind(doc.defaultView) ??
        (typeof globalThis.requestAnimationFrame === "function"
          ? globalThis.requestAnimationFrame.bind(globalThis)
          : (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 16) as unknown as number);
      const cancelRaf =
        doc.defaultView?.cancelAnimationFrame?.bind(doc.defaultView) ??
        (typeof globalThis.cancelAnimationFrame === "function"
          ? globalThis.cancelAnimationFrame.bind(globalThis)
          : (id: number) => clearTimeout(id as unknown as ReturnType<typeof setTimeout>));

      return new Promise((resolve) => {
        let done = false;
        let quietTimer: ReturnType<typeof setTimeout> | null = null;
        let maxTimer: ReturnType<typeof setTimeout> | null = null;
        let raf1: number | null = null;
        let raf2: number | null = null;
        let observer: MutationObserver | null = null;

        const cancelFrames = () => {
          if (raf1 !== null) {
            cancelRaf(raf1);
            raf1 = null;
          }
          if (raf2 !== null) {
            cancelRaf(raf2);
            raf2 = null;
          }
        };

        const finish = (painted: boolean) => {
          if (done) return;
          done = true;
          observer?.disconnect();
          observer = null;
          if (quietTimer !== null) {
            clearTimeout(quietTimer);
            quietTimer = null;
          }
          if (maxTimer !== null) {
            clearTimeout(maxTimer);
            maxTimer = null;
          }
          cancelFrames();
          resolve({ ok: true, painted });
        };

        const scheduleFrames = () => {
          if (done) return;
          cancelFrames();
          raf1 = raf(() => {
            raf1 = null;
            if (done) return;
            raf2 = raf(() => {
              raf2 = null;
              finish(true);
            });
          });
        };

        const resetQuiet = () => {
          if (done) return;
          cancelFrames();
          if (quietTimer !== null) clearTimeout(quietTimer);
          quietTimer = setTimeout(() => {
            quietTimer = null;
            scheduleFrames();
          }, clampedQuiet);
        };

        maxTimer = setTimeout(() => finish(false), clampedTimeout);

        if (root && typeof ObserverCtor === "function") {
          observer = new ObserverCtor((records) => {
            if (done) return;
            if (records.some(isNonOverlayMutation)) {
              resetQuiet();
            }
          });
          observer.observe(root, { childList: true, subtree: true, characterData: true, attributes: true });
        }

        resetQuiet();
      });
    },

    async waitForHuman(reason: string, timeoutMs?: number): Promise<HumanWaitResult> {
      const handoffPromise = overlay.showHandoff(reason).then(
        (): HumanWaitResult => ({
          ok: true,
          resumed: true,
          url: doc.location?.href ?? "",
          title: doc.title ?? "",
        }),
      );

      if (timeoutMs === undefined || timeoutMs <= 0) {
        return handoffPromise;
      }

      let timerId: ReturnType<typeof setTimeout> | undefined;
      const timeoutPromise = new Promise<HumanWaitResult>((resolve) => {
        timerId = setTimeout(() => {
          overlay.hideHandoff();
          resolve({
            ok: false,
            code: "timeout",
            message: `Timed out waiting for human after ${timeoutMs} ms`,
          });
        }, timeoutMs);
      });

      const result = await Promise.race([handoffPromise, timeoutPromise]);
      if (timerId !== undefined) clearTimeout(timerId);
      return result;
    },

    async runBatch(actions: LiveActionInput[], runOptions: RunBatchOptions = {}): Promise<BatchResult> {
      paused = false;
      dismissBannerHandoff();
      const visual = runOptions.visual !== false;
      const snapshotAfter = runOptions.snapshotAfter !== false;
      let completedSteps = 0;
      let navigationLikely = false;
      const recordedSteps: Step[] = [];

      /**
       * Stops the batch right after an action that may have started a navigation, so the actions
       * left over never run on the page that is about to be replaced; the adapter resumes them.
       */
      const handOffAfterNavigation = (done: number, rest: LiveActionInput[], steps: Step[]): BatchSuccess => ({
        ok: true,
        completedSteps: done,
        navigationLikely: true,
        remainingActions: rest,
        recordedSteps: steps,
      });

      try {
        for (let index = 0; index < actions.length; index++) {
          if (paused) return pausedFailure(completedSteps, recordedSteps);
          const action = actions[index]!;
          if (visual) {
            const detail = action.op === "press" ? action.key : undefined;
            overlay.showStatus(getStrings(locale).stepLabel(index + 1, actions.length, action.op, detail));
          }

          switch (action.op) {
            case "goto": {
              const problem = httpUrlProblem(action.url);
              if (problem) {
                return stepFailure(index, "goto", completedSteps, problem, [], "invalid_request", recordedSteps);
              }
              if (runOptions.onGoto) {
                await runOptions.onGoto(action.url);
                recordedSteps.push({ op: "goto", url: action.url });
                completedSteps++;
                break;
              }
              return {
                ok: true,
                completedSteps,
                navigateTo: action.url,
                nextIndex: index + 1,
                remainingActions: actions.slice(index + 1),
                recordedSteps,
              };
            }

            case "fill": {
              const resolved = resolveActionElement(
                index,
                "fill",
                completedSteps,
                recordedSteps,
                action.ref,
                action.target,
              );
              if (!resolved.ok) return resolved.failure;
              const el = resolved.element;

              // Security (S4): never fill, mutate, or record password inputs
              if (isPasswordInput(el)) {
                return stepFailure(
                  index,
                  "fill",
                  completedSteps,
                  "Refused to fill password field; call browser_wait_for_human so the user can enter credentials directly.",
                  resolved.locatorsTried,
                  "handoff_required",
                  recordedSteps,
                );
              }

              const view = doc.defaultView!;
              const isTextControl =
                (el instanceof view.HTMLInputElement &&
                  !NON_FILLABLE_INPUT_TYPES.has((el.getAttribute("type") ?? "text").trim().toLowerCase())) ||
                el instanceof view.HTMLTextAreaElement;
              const editable = isEditableContent(el);

              if (!isTextControl && !editable) {
                return stepFailure(
                  index,
                  "fill",
                  completedSteps,
                  "target element cannot be filled",
                  resolved.locatorsTried,
                  "step_failed",
                  recordedSteps,
                );
              }
              if (isDisabled(el) || (el as HTMLInputElement).readOnly) {
                return stepFailure(
                  index,
                  "fill",
                  completedSteps,
                  "target element is disabled or read-only",
                  resolved.locatorsTried,
                  "step_failed",
                  recordedSteps,
                );
              }

              if (visual) {
                await overlay.moveTo(el);
                overlay.highlight(el);
                if (paused) return pausedFailure(completedSteps, recordedSteps);
              }

              const recordedTarget = buildTarget(el, doc);
              (el as HTMLElement).focus?.();
              if (isTextControl) {
                setNativeValue(el as HTMLInputElement | HTMLTextAreaElement, action.value);
              } else {
                el.textContent = action.value;
              }
              dispatchEvent(el, "input");
              dispatchEvent(el, "change");
              if (!isPasswordInput(el)) {
                recordedSteps.push({ op: "fill", target: recordedTarget, value: action.value });
              }
              completedSteps++;
              break;
            }

            case "select": {
              const resolved = resolveActionElement(
                index,
                "select",
                completedSteps,
                recordedSteps,
                action.ref,
                action.target,
              );
              if (!resolved.ok) return resolved.failure;
              const el = resolved.element;
              const view = doc.defaultView!;
              if (!(el instanceof view.HTMLSelectElement)) {
                return stepFailure(
                  index,
                  "select",
                  completedSteps,
                  "target element cannot be selected",
                  resolved.locatorsTried,
                  "step_failed",
                  recordedSteps,
                );
              }
              if (isDisabled(el)) {
                return stepFailure(
                  index,
                  "select",
                  completedSteps,
                  "target element is disabled",
                  resolved.locatorsTried,
                  "step_failed",
                  recordedSteps,
                );
              }
              const options = Array.from(el.options);
              const option =
                options.find((o) => o.value === action.value) ??
                options.find(
                  (o) => normalize(o.textContent ?? "").toLowerCase() === normalize(action.value).toLowerCase(),
                );
              if (!option) {
                return stepFailure(
                  index,
                  "select",
                  completedSteps,
                  `no option ${JSON.stringify(action.value)} in target select`,
                  resolved.locatorsTried,
                  "step_failed",
                  recordedSteps,
                );
              }

              if (visual) {
                await overlay.moveTo(el);
                overlay.highlight(el);
                if (paused) return pausedFailure(completedSteps, recordedSteps);
              }

              const recordedTarget = buildTarget(el, doc);
              el.focus?.();
              setNativeValue(el, option.value);
              dispatchEvent(el, "input");
              dispatchEvent(el, "change");
              recordedSteps.push({ op: "select", target: recordedTarget, value: action.value });
              completedSteps++;
              break;
            }

            case "click": {
              const resolved = resolveActionElement(
                index,
                "click",
                completedSteps,
                recordedSteps,
                action.ref,
                action.target,
              );
              if (!resolved.ok) return resolved.failure;
              const el = resolved.element;
              if (isDisabled(el)) {
                return stepFailure(
                  index,
                  "click",
                  completedSteps,
                  "target element is disabled",
                  resolved.locatorsTried,
                  "step_failed",
                  recordedSteps,
                );
              }

              if (visual) {
                const ownRect = el.getBoundingClientRect();
                const visualTarget =
                  ownRect.width > 0 || ownRect.height > 0
                    ? el
                    : (el.closest("label") ?? el.parentElement ?? el);
                await overlay.moveTo(visualTarget);
                overlay.highlight(visualTarget);
                if (paused) return pausedFailure(completedSteps, recordedSteps);
                void overlay.pulseClick(visualTarget);
              }

              // Capture multi-locator target before click in case SPA unmounts the element immediately
              const recordedTarget = buildTarget(el, doc);
              const shouldSettle = index < actions.length - 1 || snapshotAfter;
              const settler = shouldSettle
                ? createDomSettler(doc, settleQuietMs, settleMaxMs, activeSettleCancels)
                : NOOP_SETTLER;

              const view = doc.defaultView!;
              const candidate = isNavigationCandidate(el, doc);
              const watch = candidate ? watchDefaultActions(doc) : null;
              (el as HTMLElement).scrollIntoView?.({ block: "center" });
              const Pointer = view.PointerEvent ?? view.MouseEvent;
              const init = { bubbles: true, cancelable: true, composed: true, view };
              el.dispatchEvent(new Pointer("pointerdown", init));
              el.dispatchEvent(new view.MouseEvent("mousedown", init));
              el.dispatchEvent(new Pointer("pointerup", init));
              el.dispatchEvent(new view.MouseEvent("mouseup", init));
              (el as HTMLElement).click();
              const navigationStarted = candidate && watch !== null && !watch.stop();
              recordedSteps.push({ op: "click", target: recordedTarget });
              completedSteps++;
              runOptions.onProgress?.({ completedSteps, recordedSteps: [...recordedSteps] });

              if (paused) {
                settler.cancel();
                return pausedFailure(completedSteps, recordedSteps);
              }
              if (navigationStarted && index < actions.length - 1) {
                settler.cancel();
                return handOffAfterNavigation(completedSteps, actions.slice(index + 1), recordedSteps);
              }
              navigationLikely = navigationStarted;
              await settler.wait();
              break;
            }

            case "press": {
              let targetEl: Element | null = null;
              if (action.ref !== undefined || action.target !== undefined) {
                const resolved = resolveActionElement(
                  index,
                  "press",
                  completedSteps,
                  recordedSteps,
                  action.ref,
                  action.target,
                );
                if (!resolved.ok) return resolved.failure;
                targetEl = resolved.element;
                if (visual) {
                  await overlay.moveTo(targetEl);
                  overlay.highlight(targetEl);
                  if (paused) return pausedFailure(completedSteps, recordedSteps);
                }
                (targetEl as HTMLElement).focus?.();
              } else {
                targetEl = doc.activeElement ?? doc.body ?? doc.documentElement;
              }

              if (!targetEl) {
                return stepFailure(
                  index,
                  "press",
                  completedSteps,
                  "no active element available for key press",
                  [],
                  "step_failed",
                  recordedSteps,
                );
              }

              const shouldSettle = action.key === "Enter" && (index < actions.length - 1 || snapshotAfter);
              const settler = shouldSettle
                ? createDomSettler(doc, settleQuietMs, settleMaxMs, activeSettleCancels)
                : NOOP_SETTLER;

              const view = doc.defaultView!;
              const keyInit = { key: action.key, bubbles: true, cancelable: true, view };
              const keyDown = new view.KeyboardEvent("keydown", keyInit);
              const watch = action.key === "Enter" ? watchDefaultActions(doc) : null;
              targetEl.dispatchEvent(keyDown);
              targetEl.dispatchEvent(new view.KeyboardEvent("keypress", keyInit));
              targetEl.dispatchEvent(new view.KeyboardEvent("keyup", keyInit));

              // Synthetic key events never trigger the browser's own implicit submission, so Enter in a
              // form field submits the form here, unless the page cancelled the key press itself.
              let submissionStarted = false;
              if (action.key === "Enter" && !keyDown.defaultPrevented) {
                const form = (targetEl as HTMLInputElement).form ?? targetEl.closest?.("form");
                if (form) {
                  const isField =
                    targetEl.tagName.toLowerCase() === "input" && !NO_IMPLICIT_SUBMIT_INPUT_TYPES.has(inputType(targetEl));
                  if (isField) {
                    submissionStarted = submitImplicitly(form, view);
                  } else {
                    requestSubmit(form, view);
                    submissionStarted = true;
                  }
                }
              }
              const navigationStarted = !(watch?.stop() ?? false) && submissionStarted;

              completedSteps++;
              runOptions.onProgress?.({ completedSteps, recordedSteps: [...recordedSteps] });
              if (paused) {
                settler.cancel();
                return pausedFailure(completedSteps, recordedSteps);
              }
              if (navigationStarted && index < actions.length - 1) {
                settler.cancel();
                return handOffAfterNavigation(completedSteps, actions.slice(index + 1), recordedSteps);
              }
              navigationLikely = navigationStarted;
              await settler.wait();
              break;
            }

            case "scroll": {
              const amount = action.amount ?? DEFAULT_SCROLL_AMOUNT;
              if (action.ref !== undefined) {
                const resolved = resolveActionElement(index, "scroll", completedSteps, recordedSteps, action.ref);
                if (!resolved.ok) return resolved.failure;
                const el = resolved.element as HTMLElement;
                el.scrollIntoView?.({ block: "center" });
                if (el.scrollHeight > el.clientHeight) {
                  if (action.direction === "down") el.scrollBy?.(0, amount);
                  else if (action.direction === "up") el.scrollBy?.(0, -amount);
                  else if (action.direction === "top") el.scrollTo?.(0, 0);
                  else if (action.direction === "bottom") el.scrollTo?.(0, el.scrollHeight);
                }
              } else {
                const view = doc.defaultView;
                if (view) {
                  if (action.direction === "down") view.scrollBy?.(0, amount);
                  else if (action.direction === "up") view.scrollBy?.(0, -amount);
                  else if (action.direction === "top") view.scrollTo?.(0, 0);
                  else if (action.direction === "bottom") {
                    const maxHeight = doc.documentElement?.scrollHeight ?? doc.body?.scrollHeight ?? 100_000;
                    view.scrollTo?.(0, maxHeight);
                  }
                }
              }
              completedSteps++;
              break;
            }

            case "waitFor": {
              const settledMode = action.settled === true;
              const gone = action.gone === true;
              const timeoutMs =
                action.timeoutMs ?? (settledMode ? DEFAULT_SETTLED_TIMEOUT_MS : DEFAULT_WAIT_FOR_TIMEOUT_MS);
              const needle = action.text ? normalize(action.text).toLowerCase() : null;
              const textIn = (node: Node) => normalize(visiblePageText(node)).toLowerCase().includes(needle ?? "");
              /** All visible text of the page (not the capped snapshot text), incl. open shadow roots and same-origin iframes. */
              const pageHasText = () => {
                const root = doc.body ?? doc.documentElement;
                return root ? textIn(root) : false;
              };

              let matchedElement: Element | undefined;
              /** Met when the awaited element/text is visible (or, with `gone`, no longer is). */
              const conditionMet = (): boolean => {
                if (action.ref !== undefined) {
                  const el = registry.get(action.ref);
                  const present = !!el && !isTabPilotUi(el) && isVisible(el) && (needle === null || textIn(el));
                  if (present) matchedElement = el!;
                  return gone ? !present : present;
                }
                if (action.target !== undefined) {
                  const found = resolveTarget(doc, action.target);
                  const el = found && !isTabPilotUi(found.element) ? found.element : null;
                  const present = el !== null && (needle === null || textIn(el));
                  if (present) matchedElement = el!;
                  return gone ? !present : present;
                }
                const present = needle !== null && pageHasText();
                return gone ? !present : present;
              };
              const settledCheck = (): WaitCheck => {
                if (doc.readyState !== "complete" || activity.isNavigationPending()) return { met: false };
                const quiet = activity.quietForMs();
                return quiet >= activity.quietMs ? { met: true } : { met: false, retryInMs: activity.quietMs - quiet + 1 };
              };

              const outcome = await waitUntil(
                doc,
                () => (settledMode ? settledCheck() : conditionMet() ? { met: true } : { met: false }),
                { timeoutMs, minGapMs: pollMs, isPaused: () => paused, cancels: activeSettleCancels },
              );
              if (outcome === "paused") return pausedFailure(completedSteps, recordedSteps);
              const matched = outcome === "met";

              if (!matched) {
                const subject =
                  action.ref !== undefined
                    ? `ref ${action.ref}`
                    : action.target !== undefined
                      ? `element ${action.target.locators.map((l) => JSON.stringify(l)).join(" | ")}`
                      : `text ${JSON.stringify(action.text)}`;
                const withText =
                  action.text && (action.ref !== undefined || action.target !== undefined)
                    ? ` containing ${JSON.stringify(action.text)}`
                    : "";
                const quiet = activity.quietForMs();
                const what = settledMode
                  ? `page did not settle (readyState=${doc.readyState}, last DOM change ${
                      Number.isFinite(quiet) ? `${Math.round(quiet)} ms ago` : "none seen"
                    }, ${activity.quietMs} ms of quiet needed${activity.isNavigationPending() ? ", navigation pending" : ""})`
                    : gone
                      ? `${subject}${withText} did not disappear (still visible)`
                      : `${subject}${withText} did not appear (not visible on the page)`;
                return stepFailure(
                  index,
                  "waitFor",
                  completedSteps,
                  `waitFor timed out after ${timeoutMs} ms: ${what}`,
                  action.target?.locators ?? [],
                  "step_failed",
                  recordedSteps,
                );
              }
              if (matchedElement && !gone) {
                recordedSteps.push({
                  op: "waitFor",
                  target: buildTarget(matchedElement, doc),
                  ...(action.timeoutMs !== undefined ? { timeoutMs: action.timeoutMs } : {}),
                });
              }
              completedSteps++;
              break;
            }
          }
        }

        if (visual) {
          if (paused) overlay.hide();
          else overlay.setStandby();
        }

        const result: BatchSuccess = { ok: true, completedSteps, recordedSteps };
        if (navigationLikely) result.navigationLikely = true;
        if (snapshotAfter) {
          result.snapshot = captureAfterBatch(
            runOptions.snapshotAfter === "full" ? "full" : "diff",
            runOptions.snapshotOptions,
            runOptions.snapshotBase,
          );
        }
        return result;
      } finally {
        if (visual) {
          if (paused) overlay.hide();
          else overlay.setStandby();
        }
      }
    },

    destroy(): void {
      cancelActiveSettles();
      activity.dispose();
      overlay.destroy();
      registry.clear();
      lastSnapshot = null;
    },
  };
}
