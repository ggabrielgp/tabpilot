import { LIVE_PROGRESS_MESSAGE_TYPE, LiveProgressMessageSchema, type Step } from "@tabpilot/shared";
import type { AgentBrowserAdapter, AgentTabInfo, LiveContentMessage } from "./agent-space.js";
import type { BatchResult, LiveActionInput } from "./live-actor.js";
import type { PageSnapshot } from "./live-snapshot.js";
import { pickSnapshotOptions } from "./snapshot-diff.js";
import { installPermissionHook } from "./permission-watcher.js";

const LOAD_TIMEOUT_MS = 30_000;
const INTERACTIVE_PROBE_INTERVAL_MS = 150;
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

function isRealHttpUrl(url: string | undefined): boolean {
  return typeof url === "string" && (url.startsWith("http://") || url.startsWith("https://"));
}

/**
 * Resolves as soon as the tab's DOM is interactive (DOMContentLoaded) or complete,
 * avoiding 10-17s stalls waiting for third-party ad trackers and lazy assets.
 */
async function waitForReady(
  tabId: number,
  { requireRealUrl = false, timeoutMs = LOAD_TIMEOUT_MS }: { requireRealUrl?: boolean; timeoutMs?: number } = {},
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastProbeAt = 0;
  while (Date.now() < deadline) {
    const tab = await browser.tabs.get(tabId);
    const hasRealUrl = !requireRealUrl || (Boolean(tab.url) && tab.url !== "about:blank");
    if (tab.status === "complete" && hasRealUrl) return;
    if (hasRealUrl && isRealHttpUrl(tab.url) && Date.now() - lastProbeAt >= INTERACTIVE_PROBE_INTERVAL_MS) {
      lastProbeAt = Date.now();
      try {
        const res = await browser.scripting.executeScript({
          target: { tabId },
          func: () => document.readyState,
        });
        const state = res?.[0]?.result;
        if (state === "interactive" || state === "complete") return;
      } catch {
        // Still navigating / not injectable yet; retry on next poll.
      }
    }
    await sleep(50);
  }
  throw new Error(`page did not finish loading within ${timeoutMs} ms`);
}

/**
 * Waits for the page to become ready when the tab is already navigating; returns true if it was.
 *
 * There is deliberately no fixed "did a navigation start?" window after a click (it used to be a
 * 150 ms SETTLE_MS paid by every non-navigating click). A click that returns a snapshot has already
 * waited for the page's DOM to go quiet inside the content script (`createDomSettler`, at least
 * DEFAULT_SETTLE_QUIET_MS), so a navigation the click started is under way by the time the reply
 * arrives and shows up either as a `loading` event during the request (the race in `act`) or as
 * `tab.status === "loading"` here. A click that is the last action of a `snapshotAfter: false` batch
 * returns nothing to refresh; a navigation it starts later is picked up by the next action, because
 * the tab-tracking listener marks the document dead on `loading`.
 */
async function waitIfNavigating(tabId: number): Promise<boolean> {
  const current = await browser.tabs.get(tabId);
  if (current.status !== "loading") return false;
  await waitForReady(tabId);
  return true;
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
  };

  const ensureTracking = (): void => {
    if (tracking) return;
    const tabs = browser.tabs;
    if (!tabs?.onUpdated?.addListener) return;
    tracking = true;
    // A new document (load, reload, navigation) or a URL change drops the content script.
    tabs.onUpdated.addListener((tabId, info) => {
      if (info.status === "loading" || info.url !== undefined) invalidate(tabId);
    });
    tabs.onRemoved?.addListener((tabId) => forget(tabId));
    tabs.onReplaced?.addListener((addedTabId, removedTabId) => {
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

  const reinject = async (tabId: number): Promise<void> => {
    await waitForReady(tabId);
    await injectNow(tabId);
  };

  const pingAlive = (tabId: number): Promise<boolean> =>
    send(tabId, { type: "tabpilot:live", action: "ping" }).then(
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
        try {
          await waitForReady(tab.id, { requireRealUrl: true });
        } catch (err) {
          await browser.tabs.remove(tab.id).catch(() => {});
          throw err;
        }
        const info = await browser.tabs.get(tab.id);
        return toTabInfo(info, url);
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

      try {
        await waitForReady(tabId, { requireRealUrl: true });
      } catch (err) {
        await browser.tabs.remove(tabId).catch(() => {});
        throw err;
      }
      const info = await browser.tabs.get(tabId);
      return toTabInfo(info, url);
    },

    async navigate(tabId: number, url: string): Promise<AgentTabInfo> {
      ensureTracking();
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
      const info = await browser.tabs.get(tabId);
      return toTabInfo(info, url);
    },

    async getTab(tabId: number): Promise<AgentTabInfo | null> {
      try {
        const info = await browser.tabs.get(tabId);
        if (info.id === undefined) return null;
        return toTabInfo(info);
      } catch {
        return null;
      }
    },

    async closeTab(tabId: number): Promise<void> {
      await browser.tabs.remove(tabId);
      forget(tabId);
    },

    async injectLiveScript(tabId: number): Promise<void> {
      ensureTracking();
      const state = liveState.get(tabId);
      // Known alive in this document: nothing to probe or inject (the common case after the first action).
      if (state === "alive") return;
      // Never seen: probe once. A known-dead document is not probed; it is going away or already gone.
      if (state === undefined && (await pingAlive(tabId))) return;
      await reinject(tabId);
    },

    async injectPermissionHook(tabId: number, channelToken: string): Promise<void> {
      try {
        await waitForReady(tabId);
        await browser.scripting.executeScript({
          target: { tabId },
          world: "MAIN",
          func: installPermissionHook,
          args: [channelToken],
        });
      } catch {
        // Fail open safely if world: "MAIN" injection is unsupported or blocked on a transitional page.
      }
    },

    async sendLiveMessage(tabId: number, message: LiveContentMessage): Promise<unknown> {
      ensureTracking();
      // Control signals must not block waiting for page loads.
      if (
        message.action === "ping" ||
        message.action === "pause" ||
        message.action === "resume_human" ||
        message.action === "hide_overlay" ||
        message.action === "set_corner" ||
        message.action === "set_locale" ||
        message.action === "init_permission_bridge" ||
        message.action === "check_pending_prompt"
      ) {
        return send(tabId, message);
      }

      // A snapshot only reads the page, so any disconnect can be retried safely.
      if (message.action === "snapshot") return sendWithReinject(tabId, message, true);

      if (message.action === "act") {
        const mayNavigate = message.actions.some((a) => a.op === "click" || a.op === "press");
        // Only waitFor never changes the page, so only a batch of waitFors may be re-sent after a
        // disconnect that happened once the message had been delivered.
        const onlyWaits = message.actions.every((a) => a.op === "waitFor");

        // Clicks and key presses can unload the content script mid-batch; track how far it got.
        const progress = mayNavigate ? trackBatchProgress(tabId) : null;
        const outgoing: LiveContentMessage = progress ? { ...message, progressId: progress.progressId } : message;

        const freshSnapshot = async () => {
          await injectNow(tabId);
          // After a navigation the page is a new document, so this is always a full snapshot.
          return (await send(tabId, {
            type: "tabpilot:live",
            action: "snapshot",
            ...pickSnapshotOptions(message),
          })) as PageSnapshot;
        };

        const interrupted = (completedSteps: number, reason: string): BatchResult => ({
          ok: false,
          code: "step_failed",
          message: `A click or key press navigated the page but the remaining actions could not be resumed: ${reason}.`,
          completedSteps,
          navigationInterrupted: true,
        });

        // The content script was unloaded by a navigation it started: wait for the new page and
        // resume what did not run there. Never report an action done that was not confirmed.
        // `ifStillRunning` handles a navigation that did not unload the script (e.g. it was aborted).
        // `redeliver` re-sends a batch that provably never reached the page (missing receiver).
        const resumeAfterNav = async (
          ifStillRunning?: () => Promise<unknown>,
          redeliver?: () => Promise<unknown> | undefined,
        ): Promise<unknown> => {
          // The document that ran the click is gone (or going): the next use must inject.
          invalidate(tabId);
          try {
            await waitForReady(tabId);
          } catch (err) {
            return interrupted(progress?.completedSteps() ?? 0, err instanceof Error ? err.message : String(err));
          }
          if (ifStillRunning && (await pingAlive(tabId))) return ifStillRunning();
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

        // Normal reply from a content script that survived the whole batch.
        const settleReply = async (raw: unknown) => {
          const reply = raw as
            | { ok?: boolean; completedSteps?: number; navigateTo?: string; snapshot?: unknown }
            | undefined;
          if (reply?.ok && !reply.navigateTo && mayNavigate) {
            const navigated = await waitIfNavigating(tabId);
            if (navigated && message.snapshotAfter !== false) {
              return { ...reply, snapshot: await freshSnapshot() };
            }
          }
          return reply;
        };

        // One delivery attempt. `retried` is true on the single re-send after a missing receiver.
        const attempt = async (retried: boolean): Promise<unknown> => {
          // Race sendMessage against full-page navigation start so Firefox never hangs
          // when a click/Enter unloads the content script before replying.
          let removeNavListener: (() => void) | undefined;
          const navStarted = mayNavigate
            ? new Promise<{ __navStarted: true }>((resolve) => {
                const listener = (id: number, info: { status?: string }) => {
                  if (id !== tabId || info.status !== "loading") return;
                  browser.tabs.onUpdated.removeListener(listener);
                  resolve({ __navStarted: true });
                };
                browser.tabs.onUpdated.addListener(listener);
                removeNavListener = () => browser.tabs.onUpdated.removeListener(listener);
              })
            : null;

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
            removeNavListener?.();

            if (raced && typeof raced === "object" && "__navStarted" in raced) {
              return await resumeAfterNav(
                async () => settleReply(await msgPromise),
                () => (!retried && sendFailure !== undefined && undelivered(sendFailure) ? redeliver() : undefined),
              );
            }
            return await settleReply(raced);
          } catch (err) {
            removeNavListener?.();
            if (!retried && undelivered(err)) return redeliver();
            if (DISCONNECT_RE.test(String(err))) {
              if (mayNavigate) {
                return resumeAfterNav();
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

    async captureTab(tabId: number, quality = 80): Promise<{ data: string; mimeType?: string }> {
      const tab = await browser.tabs.get(tabId);
      if (!tab.active) {
        // Activate inside the Agent Window without focusing that window over the user's main window.
        await browser.tabs.update(tabId, { active: true });
        await sleep(50);
      }
      const raw = await browser.tabs.captureVisibleTab(tab.windowId, { format: "jpeg", quality });
      const match = DATA_URI_RE.exec(raw);
      return {
        data: match ? match[2]! : raw,
        mimeType: match?.[1] || "image/jpeg",
      };
    },

    async focusTab(tabId: number): Promise<void> {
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
