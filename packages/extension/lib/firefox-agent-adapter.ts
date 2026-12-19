import { LIVE_PROGRESS_MESSAGE_TYPE, LiveProgressMessageSchema, type Step } from "@tabpilot/shared";
import type { AgentBrowserAdapter, AgentTabInfo, LiveContentMessage } from "./agent-space.js";
import type { BatchResult, LiveActionInput } from "./live-actor.js";
import type { PageSnapshot } from "./live-snapshot.js";
import { pickSnapshotOptions } from "./snapshot-diff.js";
import { installPermissionHook } from "./permission-watcher.js";

const LOAD_TIMEOUT_MS = 30_000;
/** Bounded readiness budget for opening a new tab; slow subresources must not stall open. */
const OPEN_LOAD_TIMEOUT_MS = 15_000;
/** Short bounded wait before injecting scripts into a tab that may still be transitioning. */
const INJECT_READY_TIMEOUT_MS = 3_000;
/** Per-call timeout for control/setup messages so a transitioning tab cannot hang callers. */
const CONTROL_MESSAGE_TIMEOUT_MS = 3_000;
/** Per-probe timeout so a busy main thread cannot stall readiness polling indefinitely. */
const PROBE_TIMEOUT_MS = 2_000;
const INTERACTIVE_PROBE_INTERVAL_MS = 150;
/**
 * How long to wait, after a click on a link or submit button (or Enter in a form field) that the
 * page did not cancel, for the browser to announce the navigation it started. The browser reports a
 * navigation (`tabs.onUpdated` status `loading`) separately from, and not before, the click that
 * caused it, so a reply built right away can describe the old page. Measured on the Firefox installed
 * for development (localhost and wikipedia.org): the event arrives 0-4 ms after the click, so this
 * window is a safety margin, not the expected cost. Only actions the content script flags as likely
 * to navigate can pay for it, and only when the page then does not navigate after all (for example a
 * link whose click handler stops propagation before the content script can see it was cancelled).
 */
const NAVIGATION_START_WINDOW_MS = 400;
/**
 * Longer window when trailing actions remain in the same batch: resuming them on the old document
 * while a delayed navigation is about to start would execute them against the wrong page.
 */
const NAVIGATION_START_WINDOW_WITH_TRAILING_MS = 1_000;
/**
 * How long a navigation that turned out not to replace the document (cancelled, download) may take
 * before the old script's reply is given up on and the batch is reported as interrupted.
 */
const LATE_REPLY_TIMEOUT_MS = 10_000;
/** How often, and how long apart, a snapshot of another page than the tab's is asked for again. */
const SNAPSHOT_URL_RETRIES = 6;
const SNAPSHOT_URL_RETRY_MS = 100;
const LIVE_SCRIPT = "/content-scripts/live.js";
const DATA_URI_RE = /^data:([^;]+);base64,(.*)$/s;
const DISCONNECT_RE = /Receiving end does not exist|Could not establish connection|Message manager disconnected|channel closed/i;
/**
 * The browser found no listener in the tab at send time, so the message was never delivered and
 * sending it again cannot run anything twice. The other disconnect errors ("Message manager
 * disconnected", "channel closed") happen after delivery, when the page went away mid-handler.
 */
const MISSING_RECEIVER_RE = /Receiving end does not exist|Could not establish connection/i;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Screenshot readiness (S6): how long a capture waits for the tab to stop loading. */
const CAPTURE_LOAD_WAIT_MS = 1_200;
/** A page must keep its DOM quiet this long, and then paint two frames, before it is captured. */
const PAINT_QUIET_MS = 100;
/** Longest the page may take to become quiet and painted before the capture goes ahead anyway. */
const PAINT_TIMEOUT_MS = 1_200;
/** Extra wait for the page's reply to the paint request (message round trip). */
const PAINT_REPLY_SLACK_MS = 300;
/** Settle delay used when the page cannot answer the paint request (no script, or an older one). */
const PAINT_FALLBACK_MS = 150;
/** Time for the browser to show a tab that was just activated. */
const ACTIVATE_SETTLE_MS = 50;
/** A tab that cannot be read may be mid-swap (Chrome `tabs.onReplaced`): look once more after this. */
const REPLACEMENT_GRACE_MS = 100;

/**
 * Chrome swaps a tab for another one (prerender, instant navigation): `tabs.onReplaced` names the new
 * id, and the old one stops existing. Callers keep the id they were given, so every call follows it.
 */
const replacedTabs = new Map<number, number>();
function currentTabId(tabId: number): number {
  let current = tabId;
  for (let hops = 0; hops < 8 && replacedTabs.has(current); hops++) current = replacedTabs.get(current)!;
  return current;
}

function isRealHttpUrl(url: string | undefined): boolean {
  return typeof url === "string" && (url.startsWith("http://") || url.startsWith("https://"));
}

/** Whether two urls name the same page, ignoring the fragment; an unknown url (empty) never disagrees. */
function sameDocumentUrl(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return true;
  return a.split("#")[0] === b.split("#")[0];
}

/** What a readiness probe saw in the tab's current document. */
interface DocumentProbe {
  /** `document.readyState` */
  state: string;
  /** Whether the live content script runs in this document (it may have been loaded at any time). */
  live: boolean;
  /** The id of the `act` batch this document's live script is running or ran last, if any. */
  batch: string | null;
}

/**
 * Looks at the tab's current document. It runs in the extension's content-script world, the same
 * one the live script's flags (entrypoints/live.content.ts) are set in. `live` alone cannot tell the
 * document a batch ran on from a new one: the background loads the live script into every new
 * document of an owned tab as soon as it finishes loading, so a new document answers `live: true` too.
 * `batch` can: the script stamps the id of the batch it runs on its own document, so only that
 * document reports it. The function is serialized into the page, so it must not reference anything
 * outside itself.
 */
async function probeDocument(tabId: number): Promise<DocumentProbe | null> {
  const outcome = await settleWithin(
    browser.scripting.executeScript({
      target: { tabId },
      func: () => {
        const scope = globalThis as Record<string, unknown>;
        return {
          state: document.readyState,
          live: Boolean(scope.__tabpilotLive),
          batch: typeof scope.__tabpilotBatch === "string" ? scope.__tabpilotBatch : null,
        };
      },
    }),
    PROBE_TIMEOUT_MS,
  );
  if (outcome.status !== "value") return null;
  const probe = outcome.value?.[0]?.result as DocumentProbe | undefined;
  return probe && typeof probe === "object" && typeof probe.state === "string" ? probe : null;
}

/** Which document a successful `waitForReady` settled on. */
type ReadyDocument = "fresh" | "live";

/**
 * Resolves as soon as the tab's DOM is interactive (DOMContentLoaded) or complete,
 * avoiding 10-17s stalls waiting for third-party ad trackers and lazy assets.
 *
 * While a navigation is under way the browser keeps the OLD document (and its readyState, its
 * answers to pings and probes) until the new one commits, so "the page is ready" can be the page we
 * are leaving. With `replaceLiveDocument`, the document is therefore identified, not guessed from
 * whether it runs the live script (a new document may run it too): the one whose script runs the batch
 * `batchId` is the old document, and it is never accepted until `loadSettled()` says the navigation
 * has finished without replacing it (cancelled, download). Any other document is a new one: without
 * the script it counts as ready by itself, with it once the load has finished.
 * Resolves `"live"` for the old document and `"fresh"` for a new one.
 */
async function waitForReady(
  tabId: number,
  {
    requireRealUrl = false,
    timeoutMs = LOAD_TIMEOUT_MS,
    replaceLiveDocument,
  }: {
    requireRealUrl?: boolean;
    timeoutMs?: number;
    replaceLiveDocument?: { batchId: string; loadSettled: () => boolean };
  } = {},
): Promise<ReadyDocument> {
  const deadline = Date.now() + timeoutMs;
  let lastProbeAt = 0;
  while (Date.now() < deadline) {
    const id = currentTabId(tabId);
    const tab = await browser.tabs.get(id);
    const hasRealUrl = !requireRealUrl || (Boolean(tab.url) && tab.url !== "about:blank");
    if (!replaceLiveDocument) {
      if (tab.status === "complete" && hasRealUrl) return "fresh";
      if (hasRealUrl && isRealHttpUrl(tab.url) && Date.now() - lastProbeAt >= INTERACTIVE_PROBE_INTERVAL_MS) {
        lastProbeAt = Date.now();
        const probe = await probeDocument(id);
        if (probe && (probe.state === "interactive" || probe.state === "complete")) return "fresh";
      }
    } else if (hasRealUrl) {
      // The tab status alone cannot be trusted here (it still says "complete" until the browser
      // announces the navigation), so every check looks at the document itself.
      const probe = isRealHttpUrl(tab.url) ? await probeDocument(id) : null;
      if (probe) {
        if (!probe.live) {
          if (probe.state === "interactive" || probe.state === "complete") return "fresh";
        } else if (replaceLiveDocument.loadSettled()) {
          return probe.batch === replaceLiveDocument.batchId ? "live" : "fresh";
        }
      } else if (tab.status === "complete" && replaceLiveDocument.loadSettled()) {
        // A page the script cannot run in (an error page, a non-http page) that finished loading.
        return "fresh";
      }
    }
    await sleep(50);
  }
  throw new Error(`page did not finish loading within ${timeoutMs} ms`);
}

type SettledWithin<T> = { status: "value"; value: T } | { status: "error"; error: unknown } | { status: "timeout" };

/** Waits for `promise` for at most `ms`; never throws and leaves `promise` unhandled-rejection safe. */
function settleWithin<T>(promise: Promise<T>, ms: number): Promise<SettledWithin<T>> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve({ status: "timeout" }), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve({ status: "value", value });
      },
      (error) => {
        clearTimeout(timer);
        resolve({ status: "error", error });
      },
    );
  });
}

/**
 * Collects the progress a content script reports while it runs an `act` batch (S4).
 * A click or key press can start a full-page navigation that unloads the script before
 * it can reply, so the progress message is the only proof of how many actions ran.
 */
function trackBatchProgress(tabId: number) {
  const progressId = crypto.randomUUID();
  let completedSteps: number | undefined;
  let recordedSteps: Step[] = [];
  const listener = (raw: unknown, sender?: { tab?: { id?: number } }) => {
    if (sender?.tab?.id !== tabId) return undefined;
    const parsed = LiveProgressMessageSchema.safeParse(raw);
    if (!parsed.success || parsed.data.progressId !== progressId) return undefined;
    if (completedSteps === undefined || parsed.data.completedSteps >= completedSteps) {
      completedSteps = parsed.data.completedSteps;
      recordedSteps = parsed.data.recordedSteps ?? recordedSteps;
    }
    return undefined;
  };
  browser.runtime.onMessage.addListener(listener);
  return {
    progressId,
    completedSteps: () => completedSteps,
    recordedSteps: () => recordedSteps,
    dispose: () => browser.runtime.onMessage.removeListener(listener),
  };
}

function toTabInfo(tab: { id?: number; url?: string; title?: string; windowId?: number }, fallbackUrl = ""): AgentTabInfo {
  return {
    tabId: tab.id!,
    url: tab.url ?? fallbackUrl,
    title: tab.title ?? "",
    ...(tab.windowId !== undefined ? { windowId: tab.windowId } : {}),
  };
}

/**
 * Firefox MV3 (and Chromium-compatible) browser adapter for the dedicated Agent Space.
 * Keeps agent tabs in one separate Agent Window so user tabs and window focus stay undisturbed.
 */
export function createFirefoxAgentAdapter(): AgentBrowserAdapter {
  let agentWindowId: number | null = null;

  // --- Live content script liveness, per tab + document (S5) ---------------------------------
  // "alive": the script answered or was injected into the current document, so messages go out
  //          directly. "dead": the document is known to be gone or going (loading, removed, a
  //          missing receiver), so the next use injects without probing. Absent: never seen, probe
  //          once with a ping. A tab's generation changes on every invalidation, so a probe or an
  //          injection that raced with a navigation cannot mark the new document alive.
  const liveState = new Map<number, "alive" | "dead">();
  const generations = new Map<number, number>();
  let tracking = false;

  // --- Load events, in the order the browser reported them ----------------------------------------
  // `tabs.onUpdated` says a navigation started (status "loading") and finished ("complete") some
  // time after the page acted; the tab's status read at one instant cannot tell "not started yet"
  // from "finished". Each event gets a sequence number so "a navigation started since I sent X" and
  // "the load that started has finished" are exact questions.
  let eventSeq = 0;
  const loadingAt = new Map<number, number>();
  const completeAt = new Map<number, number>();
  const loadingWaiters = new Set<(tabId: number) => void>();
  /**
   * Pending navigation-likely click/Enter whose settle window expired while trailing actions still
   * remain. Carried into the next round so a delayed navigation arriving during handoff or round 1
   * still waits for the new document instead of running trailing actions on the dying old one.
   */
  const pendingNav = new Map<number, { since: number; batchId: string }>();

  const loadingSince = (tabId: number, since: number): boolean => (loadingAt.get(tabId) ?? -1) > since;
  /** Whether a navigation that started after `since` (a `loading` event) has finished (a `complete` event after it). */
  const loadSettled = (tabId: number, since: number): boolean => {
    const started = loadingAt.get(tabId) ?? -1;
    return started > since && (completeAt.get(tabId) ?? -1) > started;
  };
  /**
   * Whether the load the tab is in has finished, for a navigation the browser announced only through
   * the tab status: no `loading` event has been seen since `since`, so only a `complete` event after
   * it proves the load is over (an earlier finished load proves nothing). Once the `loading` event
   * does arrive the exact check applies.
   */
  const loadSettledSince = (tabId: number, since: number): boolean =>
    loadingSince(tabId, since) ? loadSettled(tabId, since) : (completeAt.get(tabId) ?? -1) > since;
  /**
   * Resolves true when a navigation started after `since` (right away if one already did), false
   * after `windowMs` (when given) or once cancelled. Holds no browser listener.
   */
  const awaitLoading = (tabId: number, since: number, windowMs?: number) => {
    let finish!: (started: boolean) => void;
    const done = new Promise<boolean>((resolve) => {
      finish = resolve;
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const waiter = (id: number) => {
      if (id === tabId) end(true);
    };
    const end = (started: boolean) => {
      loadingWaiters.delete(waiter);
      if (timer !== undefined) clearTimeout(timer);
      finish(started);
    };
    if (loadingSince(tabId, since)) {
      end(true);
    } else {
      loadingWaiters.add(waiter);
      if (windowMs !== undefined) timer = setTimeout(() => end(false), windowMs);
    }
    return { done, cancel: () => end(false) };
  };

  const generationOf = (tabId: number): number => generations.get(tabId) ?? 0;
  const markAlive = (tabId: number, generation: number): void => {
    if (generationOf(tabId) === generation) liveState.set(tabId, "alive");
  };
  const invalidate = (tabId: number): void => {
    liveState.set(tabId, "dead");
    generations.set(tabId, generationOf(tabId) + 1);
  };
  const forget = (tabId: number): void => {
    liveState.delete(tabId);
    generations.delete(tabId);
    loadingAt.delete(tabId);
    completeAt.delete(tabId);
    pendingNav.delete(tabId);
  };

  const ensureTracking = (): void => {
    if (tracking) return;
    const tabs = browser.tabs;
    if (!tabs?.onUpdated?.addListener) return;
    tracking = true;
    // A new document (load, reload, navigation) or a URL change drops the content script.
    tabs.onUpdated.addListener((tabId, info) => {
      if (info.status === "loading" || info.url !== undefined) invalidate(tabId);
      if (info.status === "loading") {
        loadingAt.set(tabId, ++eventSeq);
        for (const waiter of [...loadingWaiters]) waiter(tabId);
      } else if (info.status === "complete") {
        completeAt.set(tabId, ++eventSeq);
      }
    });
    tabs.onRemoved?.addListener((tabId) => forget(tabId));
    tabs.onReplaced?.addListener((addedTabId, removedTabId) => {
      replacedTabs.set(removedTabId, addedTabId);
      forget(removedTabId);
      forget(addedTabId);
    });
  };

  /** The only place that talks to the live script; keeps liveness in step with what the browser says. */
  const send = async (tabId: number, message: unknown): Promise<unknown> => {
    const generation = generationOf(tabId);
    try {
      const reply = await browser.tabs.sendMessage(tabId, message);
      markAlive(tabId, generation);
      return reply;
    } catch (err) {
      if (DISCONNECT_RE.test(String(err))) invalidate(tabId);
      throw err;
    }
  };

  /** Loads the live script into the current document (a no-op if it already runs there). */
  const injectNow = async (tabId: number): Promise<void> => {
    const generation = generationOf(tabId);
    await browser.scripting.executeScript({ target: { tabId }, files: [LIVE_SCRIPT] });
    markAlive(tabId, generation);
  };

  /** Sends a non-blocking control/setup message with a bounded timeout. */
  const sendControl = async (tabId: number, message: LiveContentMessage): Promise<unknown> => {
    const outcome = await settleWithin(send(tabId, message), CONTROL_MESSAGE_TIMEOUT_MS);
    if (outcome.status === "value") return outcome.value;
    if (outcome.status === "error") throw outcome.error;
    throw new Error(`control message "${message.action}" timed out after ${CONTROL_MESSAGE_TIMEOUT_MS} ms`);
  };

  const reinject = async (tabId: number, timeoutMs = LOAD_TIMEOUT_MS): Promise<void> => {
    await waitForReady(tabId, { timeoutMs });
    await injectNow(tabId);
  };

  const pingAlive = (tabId: number): Promise<boolean> =>
    sendControl(tabId, { type: "tabpilot:live", action: "ping" }).then(
      (pong) => Boolean((pong as { ok?: boolean } | undefined)?.ok),
      () => false,
    );

  /**
   * Sends `message`; if the receiver is missing (so the message was not delivered) injects the
   * script and sends it exactly once more. With `idempotent`, any disconnect is retried too.
   */
  const sendWithReinject = async (tabId: number, message: unknown, idempotent = false): Promise<unknown> => {
    try {
      return await send(tabId, message);
    } catch (err) {
      const text = String(err);
      if (!MISSING_RECEIVER_RE.test(text) && !(idempotent && DISCONNECT_RE.test(text))) throw err;
      await reinject(tabId);
      return send(tabId, message);
    }
  };

  /** Waits (bounded) until the tab is no longer loading; a page that keeps loading is captured as it is. */
  const waitForLoadEnd = async (tabId: number): Promise<void> => {
    const deadline = Date.now() + CAPTURE_LOAD_WAIT_MS;
    while ((await browser.tabs.get(tabId)).status === "loading" && Date.now() < deadline) await sleep(50);
  };

  /**
   * Waits until the page has shown its latest changes: the content script answers
   * `wait_for_paint` once the DOM was quiet for `PAINT_QUIET_MS` and two frames were painted. Without
   * an answer (no script in the page, or one that does not know the message) a fixed settle delay is
   * the fallback. Bounded either way.
   */
  const waitForPaint = async (tabId: number): Promise<void> => {
    const outcome = await settleWithin(
      send(tabId, { type: "tabpilot:live", action: "wait_for_paint", quietMs: PAINT_QUIET_MS, timeoutMs: PAINT_TIMEOUT_MS }),
      PAINT_TIMEOUT_MS + PAINT_REPLY_SLACK_MS,
    );
    const reply = outcome.status === "value" ? (outcome.value as { painted?: unknown } | undefined) : undefined;
    if (reply?.painted === true) return;
    await sleep(PAINT_FALLBACK_MS);
  };

  const hasValidAgentWindow = async (): Promise<boolean> => {
    if (agentWindowId === null) return false;
    try {
      await browser.windows.get(agentWindowId);
      return true;
    } catch {
      agentWindowId = null;
      return false;
    }
  };

  const waitForOpenedTab = async (tabId: number, fallbackUrl: string): Promise<AgentTabInfo> => {
    try {
      await waitForReady(tabId, { requireRealUrl: true, timeoutMs: OPEN_LOAD_TIMEOUT_MS });
    } catch (err) {
      const current = await browser.tabs.get(currentTabId(tabId)).catch(() => null);
      if (current && isRealHttpUrl(current.url)) {
        // The tab already navigated to a real HTTP(S) URL; return it rather than discarding a
        // page that is only slow to finish loading subresources.
        return toTabInfo(current, fallbackUrl);
      }
      await browser.tabs.remove(currentTabId(tabId)).catch(() => {});
      throw err;
    }
    const info = await browser.tabs.get(currentTabId(tabId));
    return toTabInfo(info, fallbackUrl);
  };

  return {
    async hasHostAccess(url: string): Promise<boolean> {
      let parsed: URL;
      try {
        parsed = new URL(url);
      } catch {
        return false;
      }
      if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || !parsed.hostname) {
        return false;
      }
      const host = parsed.hostname;
      if (await browser.permissions.contains({ origins: [`${parsed.protocol}//${host}/*`] })) {
        return true;
      }
      if (await browser.permissions.contains({ origins: [`https://${host}/*`, `http://${host}/*`] })) {
        return true;
      }
      return browser.permissions.contains({ origins: ["<all_urls>"] });
    },

    async openTab(url: string): Promise<AgentTabInfo> {
      ensureTracking();
      if (await hasValidAgentWindow()) {
        const tab = await browser.tabs.create({ windowId: agentWindowId!, url, active: true });
        if (tab.id === undefined) throw new Error("browser did not return a tab id");
        invalidate(tab.id);
        return waitForOpenedTab(tab.id, url);
      }

      let win: { id?: number; tabs?: Array<{ id?: number }> } | undefined;
      try {
        win = await browser.windows.create({ url, type: "normal", focused: false });
      } catch {
        win = await browser.windows.create({ url, type: "normal" });
      }

      if (!win) {
        throw new Error("browser did not create an Agent Space window");
      }

      agentWindowId = win.id ?? null;
      let tabId = win.tabs?.[0]?.id;
      if (tabId === undefined && agentWindowId !== null) {
        const tabs = await browser.tabs.query({ windowId: agentWindowId });
        tabId = tabs[0]?.id;
      }
      if (tabId === undefined) {
        throw new Error("browser did not return an initial Agent Space tab id");
      }
      invalidate(tabId);
      return waitForOpenedTab(tabId, url);
    },

    async navigate(tabId: number, url: string): Promise<AgentTabInfo> {
      ensureTracking();
      tabId = currentTabId(tabId);
      pendingNav.delete(tabId);
      invalidate(tabId);
      const started = new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          browser.tabs.onUpdated.removeListener(listener);
          resolve();
        }, 500);
        const listener = (id: number, info: { status?: string; url?: string }) => {
          if (id !== tabId || (info.status !== "loading" && !info.url)) return;
          clearTimeout(timer);
          browser.tabs.onUpdated.removeListener(listener);
          resolve();
        };
        browser.tabs.onUpdated.addListener(listener);
      });
      await browser.tabs.update(tabId, { url });
      await started;
      await waitForReady(tabId, { requireRealUrl: true });
      // The tab may have been swapped for another one while it loaded: report whichever id it has now.
      const info = await browser.tabs.get(currentTabId(tabId));
      return toTabInfo(info, url);
    },

    async getTab(tabId: number): Promise<AgentTabInfo | null> {
      ensureTracking();
      // A tab that cannot be read for an instant may be mid-swap (the old id is gone, `onReplaced` has
      // not fired yet): only a tab that is still unreadable after a second look is reported as gone.
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const info = await browser.tabs.get(currentTabId(tabId));
          return info.id === undefined ? null : toTabInfo(info);
        } catch {
          if (attempt === 0) await sleep(REPLACEMENT_GRACE_MS);
        }
      }
      return null;
    },

    async closeTab(tabId: number): Promise<void> {
      tabId = currentTabId(tabId);
      pendingNav.delete(tabId);
      await browser.tabs.remove(tabId);
      forget(tabId);
    },

    async injectLiveScript(tabId: number): Promise<void> {
      ensureTracking();
      tabId = currentTabId(tabId);
      const pending = pendingNav.get(tabId);
      if (pending && (loadingSince(tabId, pending.since) || (await browser.tabs.get(tabId)).status === "loading")) {
        pendingNav.delete(tabId);
        const kind = await waitForReady(tabId, {
          replaceLiveDocument: {
            batchId: pending.batchId,
            loadSettled: () => loadSettledSince(tabId, pending.since),
          },
        });
        if (kind === "fresh") {
          await injectNow(tabId);
          return;
        }
      }
      const state = liveState.get(tabId);
      // Known alive in this document: nothing to probe or inject (the common case after the first action).
      if (state === "alive") return;
      // Never seen: probe once. A known-dead document is not probed; it is going away or already gone.
      if (state === undefined && (await pingAlive(tabId))) return;
      await reinject(tabId, INJECT_READY_TIMEOUT_MS);
    },

    async injectPermissionHook(tabId: number, channelToken: string): Promise<void> {
      tabId = currentTabId(tabId);
      const runHook = () =>
        browser.scripting.executeScript({
          target: { tabId },
          world: "MAIN",
          func: installPermissionHook,
          args: [channelToken],
        });
      try {
        const tab = await browser.tabs.get(tabId);
        if (isRealHttpUrl(tab.url)) {
          const direct = await settleWithin(runHook(), INJECT_READY_TIMEOUT_MS);
          if (direct.status === "value" || direct.status === "timeout") return;
        }
        await waitForReady(tabId, { timeoutMs: INJECT_READY_TIMEOUT_MS });
        await settleWithin(runHook(), INJECT_READY_TIMEOUT_MS);
      } catch {
        // Fail open safely if world: "MAIN" injection is unsupported or blocked on a transitional page.
      }
    },

    async sendLiveMessage(tabId: number, message: LiveContentMessage): Promise<unknown> {
      ensureTracking();
      tabId = currentTabId(tabId);
      // Control signals must not block waiting for page loads or hang on transitioning tabs.
      if (
        message.action === "ping" ||
        message.action === "pause" ||
        message.action === "resume_human" ||
        message.action === "hide_overlay" ||
        message.action === "set_corner" ||
        message.action === "set_locale" ||
        message.action === "set_standby" ||
        message.action === "init_permission_bridge" ||
        message.action === "check_pending_prompt"
      ) {
        return sendControl(tabId, message);
      }

      // A snapshot only reads the page, so any disconnect can be retried safely.
      if (message.action === "snapshot") return sendWithReinject(tabId, message, true);

      if (message.action === "act") {
        const carriedNav = message.afterPendingNavigation ? pendingNav.get(tabId) : undefined;
        pendingNav.delete(tabId);
        if (
          carriedNav &&
          (loadingSince(tabId, carriedNav.since) || (await browser.tabs.get(tabId)).status === "loading")
        ) {
          const kind = await waitForReady(tabId, {
            replaceLiveDocument: {
              batchId: carriedNav.batchId,
              loadSettled: () => loadSettledSince(tabId, carriedNav.since),
            },
          });
          if (kind === "fresh") await injectNow(tabId);
        }

        const mayNavigate = Boolean(carriedNav) || message.actions.some((a) => a.op === "click" || a.op === "press");
        // Only waitFor never changes the page, so only a batch of waitFors may be re-sent after a
        // disconnect that happened once the message had been delivered.
        const onlyWaits = message.actions.every((a) => a.op === "waitFor");

        // Clicks and key presses can unload the content script mid-batch; track how far it got.
        const progress = mayNavigate ? trackBatchProgress(tabId) : null;
        const outgoing: LiveContentMessage = progress ? { ...message, progressId: progress.progressId } : message;

        // The snapshot has to describe the page the tab shows now, because the reply names that page's
        // url next to it. The script answering could still be the old document's while the new one is
        // being put in place, so a snapshot of another url than the tab's is asked for again, briefly.
        const freshSnapshot = async (): Promise<PageSnapshot> => {
          await injectNow(tabId);
          let snapshot: PageSnapshot;
          for (let attempt = 0; ; attempt++) {
            // After a navigation the page is a new document, so this is always a full snapshot.
            snapshot = (await send(tabId, {
              type: "tabpilot:live",
              action: "snapshot",
              ...pickSnapshotOptions(message),
            })) as PageSnapshot;
            const tab = await browser.tabs.get(tabId);
            if (sameDocumentUrl(snapshot.url, tab.url) || attempt >= SNAPSHOT_URL_RETRIES) return snapshot;
            await sleep(SNAPSHOT_URL_RETRY_MS);
          }
        };

        const interrupted = (completedSteps: number, reason: string): BatchResult => ({
          ok: false,
          code: "step_failed",
          message: `A click or key press navigated the page but the remaining actions could not be resumed: ${reason}.`,
          completedSteps,
          navigationInterrupted: true,
        });

        // A navigation started while the batch was running: wait for the new document and resume what
        // did not run there. Never report an action done that was not confirmed.
        //
        // The old document stays current, answering pings and probes, until the new one commits, and
        // the script that ran the click may never get its reply out once it is gone, so nothing here
        // trusts the old document or waits on its reply without a bound: `waitForReady` tells the old
        // document (the one whose script runs this batch, by the stamp the script leaves) from a new one
        // (which may run the live script too: the background loads it into every new document), and
        // only accepts the old one once the load that started has finished without replacing it
        // (`pending`, the old script's reply, then has a bounded time to arrive). `since` is the event
        // sequence at send time: the navigation must be seen to start after it (the message failed after
        // delivery, so the document is going). `redeliver` re-sends a batch that provably never reached
        // the page (missing receiver).
        const resumeAfterNav = async (
          since: number,
          pending?: Promise<unknown>,
          redeliver?: () => Promise<unknown> | undefined,
        ): Promise<unknown> => {
          // The document that ran the click is gone (or going): the next use must inject.
          invalidate(tabId);
          let kind: ReadyDocument;
          try {
            kind = await waitForReady(tabId, {
              replaceLiveDocument: { batchId: progress!.progressId, loadSettled: () => loadSettled(tabId, since) },
            });
          } catch (err) {
            return interrupted(progress?.completedSteps() ?? 0, err instanceof Error ? err.message : String(err));
          }
          if (kind === "live" && pending) {
            // The navigation did not replace the document (cancelled, a download): the script that ran
            // the batch is still there and owns it, so let it finish instead of running anything twice.
            const late = await settleWithin(pending, LATE_REPLY_TIMEOUT_MS);
            if (late.status === "value") return settleReply(late.value, since);
            if (late.status === "timeout") {
              return interrupted(
                progress?.completedSteps() ?? 0,
                "the page did not report back after the navigation was cancelled",
              );
            }
          }
          const done = progress?.completedSteps();
          if (done === undefined) {
            const again = redeliver?.();
            if (again) return again;
            return interrupted(0, "the page did not report how many actions ran before it unloaded");
          }
          const recordedSteps = progress!.recordedSteps();
          const rest: LiveActionInput[] = message.actions.slice(done);
          if (rest.length > 0) {
            return { ok: true, completedSteps: done, navigated: true, remainingActions: rest, recordedSteps };
          }
          if (message.snapshotAfter === false) return { ok: true, completedSteps: done, recordedSteps };
          return { ok: true, completedSteps: done, recordedSteps, snapshot: await freshSnapshot() };
        };

        // Reply from a content script that survived the batch. A navigation the batch started may be
        // announced by the browser only after this reply was built: a navigation already under way
        // (a `loading` event since `since`, or the tab status) is waited for, and so is one that may be
        // coming, within a short bounded window, when the last action was a click on a link or submit
        // button (or Enter in a form field) that the content script flags `navigationLikely`. Any other
        // click answers right away: a navigation it starts later is picked up by the next action,
        // because the tab-tracking listener marks the document dead on `loading`.
        const settleReply = async (raw: unknown, since: number): Promise<unknown> => {
          const reply = raw as
            | {
                ok?: boolean;
                completedSteps?: number;
                navigateTo?: string;
                navigationLikely?: boolean;
                remainingActions?: LiveActionInput[];
                recordedSteps?: Step[];
              }
            | undefined;
          if (!reply?.ok || reply.navigateTo || !mayNavigate) return reply;

          const hasTrailing = (reply.remainingActions?.length ?? 0) > 0;
          let navigating = loadingSince(tabId, since) || (await browser.tabs.get(tabId)).status === "loading";
          if (!navigating && reply.navigationLikely) {
            const windowMs = hasTrailing ? NAVIGATION_START_WINDOW_WITH_TRAILING_MS : NAVIGATION_START_WINDOW_MS;
            navigating = await awaitLoading(tabId, since, windowMs).done;
          }
          if (!navigating) {
            if (reply.navigationLikely && hasTrailing && progress) {
              pendingNav.set(tabId, { since, batchId: progress.progressId });
            }
            return reply;
          }

          let kind: ReadyDocument;
          try {
            kind = await waitForReady(tabId, {
              replaceLiveDocument: { batchId: progress!.progressId, loadSettled: () => loadSettledSince(tabId, since) },
            });
          } catch (err) {
            return interrupted(reply.completedSteps ?? 0, err instanceof Error ? err.message : String(err));
          }
          // The load finished without replacing the document: the reply describes the current page.
          if (kind === "live") return reply;

          const rest = reply.remainingActions ?? [];
          if (rest.length > 0) {
            // The batch stopped after the navigating action: the rest runs on the new page.
            return {
              ok: true,
              completedSteps: reply.completedSteps ?? 0,
              navigated: true,
              remainingActions: rest,
              recordedSteps: reply.recordedSteps ?? [],
            };
          }
          if (message.snapshotAfter !== false) return { ...reply, snapshot: await freshSnapshot() };
          return reply;
        };

        // One delivery attempt. `retried` is true on the single re-send after a missing receiver.
        const attempt = async (retried: boolean): Promise<unknown> => {
          // Race sendMessage against full-page navigation start so Firefox never hangs
          // when a click/Enter unloads the content script before replying.
          const since = eventSeq;
          const watcher = mayNavigate ? awaitLoading(tabId, since) : null;
          const navStarted = watcher
            ? new Promise<{ __navStarted: true }>((resolve) => {
                void watcher.done.then((started) => {
                  if (started) resolve({ __navStarted: true });
                });
              })
            : null;
          const removeNavListener = () => watcher?.cancel();

          // The message was never delivered: the browser found no receiver and no progress arrived.
          const undelivered = (err: unknown) =>
            MISSING_RECEIVER_RE.test(String(err)) && progress?.completedSteps() === undefined;
          const redeliver = async (): Promise<unknown> => {
            await reinject(tabId);
            return attempt(true);
          };

          let sendFailure: unknown;
          try {
            const msgPromise = send(tabId, outgoing);
            msgPromise.catch((err) => {
              sendFailure = err;
            });
            const raced = navStarted ? await Promise.race([msgPromise, navStarted]) : await msgPromise;
            removeNavListener();

            if (raced && typeof raced === "object" && "__navStarted" in raced) {
              return await resumeAfterNav(since, msgPromise, () =>
                !retried && sendFailure !== undefined && undelivered(sendFailure) ? redeliver() : undefined,
              );
            }
            return await settleReply(raced, since);
          } catch (err) {
            removeNavListener();
            if (!retried && undelivered(err)) {
              if (mayNavigate && loadingSince(tabId, since)) {
                return resumeAfterNav(since, undefined, redeliver);
              }
              return redeliver();
            }
            if (DISCONNECT_RE.test(String(err))) {
              if (mayNavigate) {
                return resumeAfterNav(since);
              }
              if (onlyWaits && !retried) {
                await reinject(tabId);
                return send(tabId, message);
              }
            }
            throw err;
          }
        };

        try {
          return await attempt(false);
        } finally {
          progress?.dispose();
        }
      }

      return sendWithReinject(tabId, message);
    },

    /**
     * Captures the tab itself, never another one (S6): it is made the active tab of its window (the
     * browser can only capture the active tab), waits until the tab has stopped loading and the page
     * has had a quiet DOM and painted frames since the latest change, captures, and then checks that
     * the tab was still active in the same window, so the image cannot belong to another tab.
     * Any doubt throws; the caller decides about retrying.
     */
    async captureTab(tabId: number, quality = 80): Promise<{ data: string; mimeType?: string }> {
      ensureTracking();
      tabId = currentTabId(tabId);
      let tab = await browser.tabs.get(tabId);
      if (!tab.active) {
        // Activate inside the Agent Window without focusing that window over the user's main window.
        await browser.tabs.update(tabId, { active: true });
        await sleep(ACTIVATE_SETTLE_MS);
        tab = await browser.tabs.get(tabId);
        if (!tab.active) throw new Error(`tab ${tabId} could not be made the active tab of its window`);
      }
      await waitForLoadEnd(tabId);
      await waitForPaint(tabId);

      const ready = await browser.tabs.get(tabId);
      if (!ready.active) throw new Error(`tab ${tabId} stopped being the active tab of its window before the capture`);
      const raw = await browser.tabs.captureVisibleTab(ready.windowId, { format: "jpeg", quality });
      const after = await browser.tabs.get(tabId);
      if (!after.active || after.windowId !== ready.windowId) {
        throw new Error(`tab ${tabId} was not the active tab of its window during the capture`);
      }
      const match = DATA_URI_RE.exec(raw);
      return {
        data: match ? match[2]! : raw,
        mimeType: match?.[1] || "image/jpeg",
      };
    },

    async focusTab(tabId: number): Promise<void> {
      tabId = currentTabId(tabId);
      const tab = await browser.tabs.get(tabId);
      await browser.tabs.update(tabId, { active: true });
      if (tab.windowId !== undefined) {
        try {
          await browser.windows.update(tab.windowId, { focused: true, drawAttention: true });
        } catch {
          await browser.windows.update(tab.windowId, { focused: true }).catch(() => {});
        }
      }
    },
  };
}

export const firefoxAgentAdapter: AgentBrowserAdapter = createFirefoxAgentAdapter();
