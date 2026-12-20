import {
  UserConfigSchema,
  httpUrlProblem,
  type BridgeError,
  type BrowserCommand,
  type LiveAction,
  type SnapshotAfter,
  type Step,
  type UserConfig,
  type UserConfigInput,
} from "@tabpilot/shared";
import { DEFAULT_LOCALE, getStrings, normalizeLocale, type Locale } from "./i18n.js";
import type { BatchResult, HumanWaitResult } from "./live-actor.js";
import { DEFAULT_PILL_CORNER, normalizePillCorner, type PillCorner } from "./live-overlay.js";
import type { PendingBrowserPrompt, PermissionBridgeEvent } from "./permission-watcher.js";
import type { RunOutcome } from "./run.js";
import type { SnapshotOptions } from "./live-snapshot.js";
import { pickSnapshotOptions, type SnapshotBaseRef } from "./snapshot-diff.js";

/**
 * Pure Agent Space tab/window coordinator (S1, S3, S4).
 * Uses zero direct browser.* APIs so every security boundary and batch flow
 * is deterministic and testable with a fake AgentBrowserAdapter.
 */

export interface AgentSpaceStatus {
  status: "idle" | "running" | "paused" | "waiting_for_human";
  tabCount: number;
  activeTabId: number | null;
  detail?: string;
}

export interface AgentTabInfo {
  tabId: number;
  url: string;
  title: string;
  windowId?: number;
}

export type LiveContentMessage =
  | { type: "tabpilot:live"; action: "ping" }
  | ({ type: "tabpilot:live"; action: "snapshot" } & SnapshotOptions)
  | ({
      type: "tabpilot:live";
      action: "act";
      actions: LiveAction[];
      visual?: boolean;
      snapshotAfter?: SnapshotAfter;
      /** The last snapshot delivered to the agent for this tab; lets the page answer with a diff (S6). */
      snapshotBase?: SnapshotBaseRef;
      locale?: Locale;
      /** Set by the browser adapter so the content script can report progress before a navigation unloads it. */
      progressId?: string;
      /** Set when continuing a batch after a navigation-likely action timed out without navigating yet. */
      afterPendingNavigation?: boolean;
    } & SnapshotOptions)
  | { type: "tabpilot:live"; action: "pause" }
  | { type: "tabpilot:live"; action: "set_standby"; text?: string; locale?: Locale }
  | { type: "tabpilot:live"; action: "hide_overlay" }
  | { type: "tabpilot:live"; action: "start_handoff"; reason: string; locale?: Locale }
  | { type: "tabpilot:live"; action: "wait_for_human"; reason: string; timeoutMs?: number; locale?: Locale }
  | { type: "tabpilot:live"; action: "resume_human" }
  | { type: "tabpilot:live"; action: "set_locale"; locale: Locale }
  | { type: "tabpilot:live"; action: "set_corner"; corner: PillCorner }
  | { type: "tabpilot:live"; action: "init_permission_bridge"; channelToken: string }
  | { type: "tabpilot:live"; action: "check_pending_prompt" }
  /**
   * Screenshot readiness (S6). The page replies `{ ok: true, painted: true }` once its DOM has been quiet
   * for `quietMs` and two animation frames have been painted, or `{ ok: true, painted: false }` when
   * `timeoutMs` ran out first. A content script that does not know this action never sets
   * `painted: true`, and the adapter falls back to a fixed settle delay.
   */
  | { type: "tabpilot:live"; action: "wait_for_paint"; quietMs: number; timeoutMs: number };

export interface AgentBrowserAdapter {
  hasHostAccess(url: string): Promise<boolean>;
  openTab(url: string): Promise<AgentTabInfo>;
  navigate(tabId: number, url: string): Promise<AgentTabInfo>;
  getTab(tabId: number): Promise<AgentTabInfo | null>;
  closeTab(tabId: number): Promise<void>;
  /**
   * Makes sure the live content script runs in the tab's current document. Implementations track this
   * per tab + document, so calling it before every action is free once the script is known alive:
   * it must not send a probe message in that case.
   */
  injectLiveScript(tabId: number): Promise<void>;
  injectPermissionHook?(tabId: number, channelToken: string): Promise<void>;
  sendLiveMessage(tabId: number, message: LiveContentMessage): Promise<unknown>;
  captureTab(tabId: number, quality?: number): Promise<{ data: string; mimeType?: string }>;
  focusTab(tabId: number): Promise<void>;
}

export interface AgentSpaceOptions {
  onStatusChange?: (status: AgentSpaceStatus) => void;
  onTabReleasedOrClosed?: (tabId: number) => void;
  locale?: Locale;
  config?: UserConfigInput;
}

export interface AgentSpace {
  execute(command: BrowserCommand): Promise<RunOutcome>;
  isTabOwned(tabId: number): boolean;
  getOwnedTabIds(): number[];
  pause(): Promise<void>;
  resumeHuman(): Promise<void>;
  releaseTab(tabId: number): Promise<void>;
  releaseAll(): Promise<void>;
  closeAll(): Promise<void>;
  onTabUpdated(tabId: number, url: string): Promise<void>;
  onTabPaused(tabId: number): Promise<void>;
  onHandoffResumed(tabId: number): Promise<void>;
  onBrowserPromptEvent(tabId: number, event: PermissionBridgeEvent): Promise<void>;
  onTabRemoved(tabId: number): void;
  /** Chrome `tabs.onReplaced(addedTabId, removedTabId)`: the same Agent Space tab now has another id. */
  onTabReplaced(addedTabId: number, removedTabId: number): void;
  getStatus(): AgentSpaceStatus;
  getLocale(): Locale;
  setLocale(locale: Locale): Promise<void>;
  getPillCorner(): PillCorner;
  setPillCorner(corner: PillCorner): Promise<void>;
  getConfig(): UserConfig;
  setConfig(next: Partial<UserConfig>): Promise<void>;
}

/** Total time one screenshot may take, retries included (S6). */
const SCREENSHOT_BUDGET_MS = 5_000;
/** Maximum time best-effort overlay and permission-bridge setup may delay open or tab updates. */
const STANDBY_AURA_TIMEOUT_MS = 5_000;
/** Attempts per screenshot: the first one plus a single retry after a readback failure (S6). */
const SCREENSHOT_ATTEMPTS = 2;

/**
 * Failure codes the Agent Space sets. `tab_lost` and `screenshot_failed` are not in the shared
 * `BridgeErrorCode` enum yet; `failure()` widens the type until they are.
 */
export type AgentFailureCode = BridgeError["code"] | "tab_lost" | "screenshot_failed";

const DATA_URI_RE = /^data:([^;]+);base64,(.*)$/s;
const MAX_TRACE_STEPS = 200;

function deriveHttpDomain(url: string): string {
  if (httpUrlProblem(url)) return "";
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return "";
  }
}

function failure(code: AgentFailureCode, message: string, step?: BridgeError["step"]): RunOutcome {
  return {
    ok: false,
    error: (step ? { code, message, step } : { code, message }) as BridgeError,
  };
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function generateChannelToken(): string {
  const cryptoObj = globalThis.crypto;
  if (cryptoObj && typeof cryptoObj.randomUUID === "function") {
    return cryptoObj.randomUUID();
  }
  if (cryptoObj && typeof cryptoObj.getRandomValues === "function") {
    const bytes = new Uint8Array(16);
    cryptoObj.getRandomValues(bytes);
    return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`;
}

export function createAgentSpace(adapter: AgentBrowserAdapter, options: AgentSpaceOptions = {}): AgentSpace {
  const ownedTabs = new Set<number>();
  const runningTabIds = new Set<number>();
  /** Chrome swaps a tab for another one (prerender, instant): old id -> id that replaced it. */
  const replacedTabs = new Map<number, number>();
  /** The last owned tab that disappeared on its own (closed by the user), for a precise `tab_lost`. */
  let lostTabId: number | null = null;
  const traces = new Map<number, Step[]>();
  const pendingPrompts = new Map<number, PendingBrowserPrompt>();
  let config: UserConfig = UserConfigSchema.parse({
    ...(options.locale ? { locale: normalizeLocale(options.locale) } : { locale: DEFAULT_LOCALE }),
    ...(options.config ?? {}),
  });
  let activeTabId: number | null = null;
  let windowId: number | null = null;
  let status: AgentSpaceStatus["status"] = "idle";
  let detail: string | undefined;
  let waitingTabId: number | null = null;
  let waitingMode: "notify" | "block" | null = null;
  let waitingSource: "manual" | "browser_prompt" | null = null;
  let pauseRequested = false;
  let pillCorner: PillCorner = DEFAULT_PILL_CORNER;

  const appendTraceSteps = (tabId: number, steps: readonly Step[] | undefined) => {
    if (!steps || steps.length === 0) return;
    let trace = traces.get(tabId);
    if (!trace) {
      trace = [];
      traces.set(tabId, trace);
    }
    for (const step of steps) {
      const prev = trace[trace.length - 1];
      if (step.op === "goto" && prev?.op === "goto" && prev.url === step.url) {
        continue;
      }
      if (trace.length >= MAX_TRACE_STEPS) break;
      trace.push(step);
    }
  };

  const getStatus = (): AgentSpaceStatus => ({
    status,
    tabCount: ownedTabs.size,
    activeTabId,
    ...(detail !== undefined ? { detail } : {}),
  });

  const emitStatus = () => {
    options.onStatusChange?.(getStatus());
  };

  const setStatus = (nextStatus: AgentSpaceStatus["status"], nextDetail?: string) => {
    status = nextStatus;
    detail = nextDetail;
    emitStatus();
  };

  const lastOwnedTabId = (): number | null => {
    let last: number | null = null;
    for (const id of ownedTabs) last = id;
    return last;
  };

  /**
   * The snapshot revision the agent last received per tab (S6). Lets `act` ask the page for a diff
   * against it; the page falls back to a full snapshot when it no longer matches (new document,
   * different options, an intermediate snapshot).
   */
  const deliveredSnapshots = new Map<number, SnapshotBaseRef>();

  /** Records which snapshot the agent now holds and strips the internal document id from it. */
  const deliverSnapshot = (tabId: number, snapshot: unknown): unknown => {
    if (!snapshot || typeof snapshot !== "object") return snapshot;
    const { documentId, ...visible } = snapshot as Record<string, unknown>;
    if (typeof documentId === "string" && typeof visible.revision === "number") {
      deliveredSnapshots.set(tabId, { documentId, revision: visible.revision });
    } else {
      deliveredSnapshots.delete(tabId);
    }
    return documentId === undefined ? snapshot : visible;
  };

  const removeOwnedTab = (tabId: number) => {
    deliveredSnapshots.delete(tabId);
    if (!ownedTabs.delete(tabId)) return;
    runningTabIds.delete(tabId);
    traces.delete(tabId);
    pendingPrompts.delete(tabId);
    if (activeTabId === tabId) {
      activeTabId = lastOwnedTabId();
    }
    if (waitingTabId === tabId) {
      waitingTabId = null;
      waitingMode = null;
      waitingSource = null;
      if (status === "waiting_for_human") {
        status = "idle";
        detail = undefined;
      }
    }
    if (ownedTabs.size === 0) {
      windowId = null;
      if (status === "paused") {
        status = "idle";
        detail = undefined;
      }
    }
    emitStatus();
    options.onTabReleasedOrClosed?.(tabId);
  };

  const followReplaced = (tabId: number): number => {
    let current = tabId;
    for (let hops = 0; hops < 8 && replacedTabs.has(current); hops++) current = replacedTabs.get(current)!;
    return current;
  };

  /**
   * The browser replaced a tab by another one (Chrome `tabs.onReplaced`): the page is the same Agent
   * Space tab under a new id, so ownership, order, active/waiting state and the trace move with it.
   * The new document has no delivered snapshot.
   */
  const adoptReplacement = (removedTabId: number, addedTabId: number): void => {
    if (removedTabId === addedTabId) return;
    replacedTabs.set(removedTabId, addedTabId);
    deliveredSnapshots.delete(removedTabId);
    deliveredSnapshots.delete(addedTabId);
    if (!ownedTabs.has(removedTabId)) return;
    const ordered = [...ownedTabs].map((id) => (id === removedTabId ? addedTabId : id));
    ownedTabs.clear();
    for (const id of ordered) ownedTabs.add(id);
    if (activeTabId === removedTabId) activeTabId = addedTabId;
    if (waitingTabId === removedTabId) waitingTabId = addedTabId;
    if (runningTabIds.delete(removedTabId)) runningTabIds.add(addedTabId);
    const trace = traces.get(removedTabId);
    if (trace) {
      traces.delete(removedTabId);
      traces.set(addedTabId, trace);
    }
    const prompt = pendingPrompts.get(removedTabId);
    if (prompt) {
      pendingPrompts.delete(removedTabId);
      pendingPrompts.set(addedTabId, prompt);
    }
    emitStatus();
    void activateStandbyAura(addedTabId);
  };

  const ensureHostAccess = async (url: string): Promise<RunOutcome | null> => {
    const problem = httpUrlProblem(url);
    if (problem) {
      return failure("invalid_request", problem);
    }
    const hostname = new URL(url).hostname;
    try {
      const allowed = await adapter.hasHostAccess(url);
      if (!allowed) {
        return failure(
          "permission_required",
          `TabPilot has no access to ${hostname}: allow it in about:addons -> TabPilot -> Permissions`,
        );
      }
      return null;
    } catch (err) {
      return failure("internal", errorMessage(err));
    }
  };

  /**
   * Security (S4): strictly isolates Agent Space operations to owned tabs.
   * Any explicit tabId outside ownedTabs fails immediately with tab_not_owned.
   */
  const resolveOwnedTabId = (requestedTabId?: number): { ok: true; tabId: number } | { ok: false; outcome: RunOutcome } => {
    if (requestedTabId !== undefined) {
      const owned = ownedTabs.has(requestedTabId) ? requestedTabId : followReplaced(requestedTabId);
      if (!ownedTabs.has(owned)) {
        return {
          ok: false,
          outcome: failure("tab_not_owned", `tab ${requestedTabId} is not owned by the Agent Space`),
        };
      }
      return { ok: true, tabId: owned };
    }
    if (activeTabId === null || !ownedTabs.has(activeTabId)) {
      if (lostTabId !== null) {
        return {
          ok: false,
          outcome: failure("tab_lost", `Agent Space tab ${lostTabId} was closed; call browser_open to start again.`),
        };
      }
      return {
        ok: false,
        outcome: failure("invalid_request", "No Agent Space tab is open; call browser_open first."),
      };
    }
    return { ok: true, tabId: activeTabId };
  };

  const getLiveOwnedTab = async (
    tabId: number,
  ): Promise<{ ok: true; tab: AgentTabInfo } | { ok: false; outcome: RunOutcome }> => {
    const tab = await adapter.getTab(tabId);
    if (!tab) {
      removeOwnedTab(tabId);
      lostTabId = tabId;
      return {
        ok: false,
        outcome: failure("tab_lost", `Agent Space tab ${tabId} was closed`),
      };
    }
    if (tab.tabId !== tabId) adoptReplacement(tabId, tab.tabId);
    if (tab.windowId !== undefined) windowId = tab.windowId;
    return { ok: true, tab };
  };

  const installPermissionObserver = async (tabId: number): Promise<void> => {
    const token = generateChannelToken();
    const reply = (await adapter.sendLiveMessage(tabId, {
      type: "tabpilot:live",
      action: "init_permission_bridge",
      channelToken: token,
    })) as { reused?: boolean } | undefined;
    if (!reply?.reused) {
      await adapter.injectPermissionHook?.(tabId, token);
    }
  };

  const runBestEffortWithin = async (task: Promise<void>, timeoutMs: number): Promise<void> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, timeoutMs);
    });
    try {
      await Promise.race([task.catch(() => {}), timeout]);
    } finally {
      clearTimeout(timer);
    }
  };

  const activateStandbyAura = async (tabId: number, text?: string): Promise<void> => {
    const setup = (async () => {
      await adapter.injectLiveScript(tabId);
      await installPermissionObserver(tabId);
      if (pillCorner !== DEFAULT_PILL_CORNER) {
        await adapter.sendLiveMessage(tabId, {
          type: "tabpilot:live",
          action: "set_corner",
          corner: pillCorner,
        });
      }
      if (config.showVisualOverlay) {
        await adapter.sendLiveMessage(tabId, {
          type: "tabpilot:live",
          action: "set_standby",
          locale: config.locale,
          ...(text !== undefined ? { text } : {}),
        });
      }
    })();

    // Best-effort live script, observer, and visual indicator setup.
    await runBestEffortWithin(setup, STANDBY_AURA_TIMEOUT_MS);
  };

  const checkPendingBrowserPrompt = async (tabId: number): Promise<RunOutcome | null> => {
    if (!config.pauseOnBrowserPrompts) return null;
    const tracked = pendingPrompts.get(tabId);
    if (!tracked) return null;

    try {
      const reply = (await adapter.sendLiveMessage(tabId, {
        type: "tabpilot:live",
        action: "check_pending_prompt",
      })) as { pending?: PendingBrowserPrompt | null } | undefined;
      if (reply && "pending" in reply && reply.pending === null) {
        pendingPrompts.delete(tabId);
        if (status === "waiting_for_human" && waitingTabId === tabId && waitingSource === "browser_prompt") {
          waitingTabId = null;
          waitingMode = null;
          waitingSource = null;
          setStatus("idle");
        }
        return null;
      }
    } catch {
      // Keep pending prompt state if the tab could not be queried.
    }

    const reason = getStrings(config.locale).browserPromptReason(tracked.type);
    return failure(
      "handoff_required",
      `Browser ${tracked.type} permission prompt is still pending on this tab. ${reason}`,
    );
  };

  const clearWaitingForChatResume = async (activeTargetTabId: number): Promise<void> => {
    if (status !== "waiting_for_human") return;
    const prevWaitingTabId = waitingTabId;
    waitingTabId = null;
    waitingMode = null;
    waitingSource = null;
    if (prevWaitingTabId !== null && prevWaitingTabId !== activeTargetTabId && ownedTabs.has(prevWaitingTabId)) {
      await adapter.sendLiveMessage(prevWaitingTabId, { type: "tabpilot:live", action: "resume_human" }).catch(() => {});
    }
  };

  const execute = async (command: BrowserCommand): Promise<RunOutcome> => {
    switch (command.action) {
      case "open": {
        const denied = await ensureHostAccess(command.url);
        if (denied) return denied;

        try {
          let tab: AgentTabInfo;
          if (command.newTab === false && activeTabId !== null && ownedTabs.has(activeTabId)) {
            const existing = await adapter.getTab(activeTabId);
            if (existing) {
              if (existing.tabId !== activeTabId) adoptReplacement(activeTabId, existing.tabId);
              const navigatedId = existing.tabId;
              tab = await adapter.navigate(navigatedId, command.url);
              if (tab.tabId !== navigatedId) adoptReplacement(navigatedId, tab.tabId);
            } else {
              removeOwnedTab(activeTabId);
              tab = await adapter.openTab(command.url);
            }
          } else {
            tab = await adapter.openTab(command.url);
          }

          deliveredSnapshots.delete(tab.tabId);
          ownedTabs.add(tab.tabId);
          activeTabId = tab.tabId;
          lostTabId = null;
          if (tab.windowId !== undefined) windowId = tab.windowId;
          const traceUrl = !httpUrlProblem(tab.url) ? tab.url : command.url;
          appendTraceSteps(tab.tabId, [{ op: "goto", url: traceUrl }]);
          if (status === "paused") {
            status = "idle";
            detail = undefined;
          }
          emitStatus();
          await activateStandbyAura(tab.tabId);

          return {
            ok: true,
            result: { tabId: tab.tabId, url: tab.url, title: tab.title },
          };
        } catch (err) {
          return failure("step_failed", `Failed to open ${command.url}: ${errorMessage(err)}`);
        }
      }

      case "tabs": {
        const snapshotIds = [...ownedTabs];
        const liveTabs: AgentTabInfo[] = [];
        let changed = false;

        for (const id of snapshotIds) {
          let info: AgentTabInfo | null;
          try {
            info = await adapter.getTab(id);
          } catch {
            // A failed lookup is not proof that the tab is gone: keep ownership, skip it in the list.
            continue;
          }
          if (!info) {
            ownedTabs.delete(id);
            traces.delete(id);
            if (activeTabId === id) activeTabId = null;
            lostTabId = id;
            changed = true;
          } else {
            if (info.tabId !== id) adoptReplacement(id, info.tabId);
            liveTabs.push(info);
          }
        }

        if (activeTabId === null && liveTabs.length > 0) {
          activeTabId = liveTabs[liveTabs.length - 1]!.tabId;
          changed = true;
        }
        if (ownedTabs.size === 0) {
          windowId = null;
        }
        if (changed) emitStatus();

        return {
          ok: true,
          result: {
            tabs: liveTabs.map((t) => ({
              tabId: t.tabId,
              url: t.url,
              title: t.title,
              active: t.tabId === activeTabId,
            })),
          },
        };
      }

      case "close": {
        if (!ownedTabs.has(command.tabId)) {
          return failure("tab_not_owned", `tab ${command.tabId} is not owned by the Agent Space`);
        }
        if (config.keepTabsOpen && !command.force) {
          await adapter
            .sendLiveMessage(command.tabId, { type: "tabpilot:live", action: "hide_overlay" })
            .catch(() => {});
          removeOwnedTab(command.tabId);
          return {
            ok: true,
            result: { closed: false, keptOpen: true, released: true, tabId: command.tabId },
          };
        }
        try {
          await adapter.closeTab(command.tabId);
        } catch {
          // Tab may have already closed externally; still remove from owned set.
        }
        removeOwnedTab(command.tabId);
        if (lostTabId === command.tabId) lostTabId = null;
        return { ok: true, result: { closed: true, tabId: command.tabId } };
      }

      case "release": {
        const resolved = resolveOwnedTabId(command.tabId);
        if (!resolved.ok) return resolved.outcome;
        await adapter
          .sendLiveMessage(resolved.tabId, { type: "tabpilot:live", action: "hide_overlay" })
          .catch(() => {});
        removeOwnedTab(resolved.tabId);
        return {
          ok: true,
          result: { released: true, keptOpen: true, tabId: resolved.tabId },
        };
      }

      case "snapshot": {
        const resolved = resolveOwnedTabId(command.tabId);
        if (!resolved.ok) return resolved.outcome;
        const live = await getLiveOwnedTab(resolved.tabId);
        if (!live.ok) return live.outcome;
        resolved.tabId = live.tab.tabId;
        const denied = await ensureHostAccess(live.tab.url);
        if (denied) return denied;

        const promptBlocked = await checkPendingBrowserPrompt(resolved.tabId);
        if (promptBlocked) return promptBlocked;

        if (status === "waiting_for_human") {
          await clearWaitingForChatResume(resolved.tabId);
          setStatus("idle");
        }

        try {
          await adapter.injectLiveScript(resolved.tabId);
          const msg: LiveContentMessage = {
            type: "tabpilot:live",
            action: "snapshot",
            ...pickSnapshotOptions(command),
          };
          const snapshot = await adapter.sendLiveMessage(resolved.tabId, msg);
          if (snapshot === undefined) {
            return failure("step_failed", "The page did not respond to snapshot request.");
          }
          return { ok: true, result: deliverSnapshot(resolved.tabId, snapshot) };
        } catch (err) {
          return failure("step_failed", `Failed to capture snapshot: ${errorMessage(err)}`);
        }
      }

      case "act": {
        const resolved = resolveOwnedTabId(command.tabId);
        if (!resolved.ok) return resolved.outcome;
        const initialLive = await getLiveOwnedTab(resolved.tabId);
        if (!initialLive.ok) return initialLive.outcome;
        resolved.tabId = initialLive.tab.tabId;
        const firstAction = command.actions[0];
        const startWithDirectGoto =
          Boolean(httpUrlProblem(initialLive.tab.url)) && firstAction?.op === "goto";
        if (startWithDirectGoto && firstAction?.op === "goto") {
          const gotoDenied = await ensureHostAccess(firstAction.url);
          if (gotoDenied) return gotoDenied;
        } else {
          const initialDenied = await ensureHostAccess(initialLive.tab.url);
          if (initialDenied) return initialDenied;
        }

        const promptBlocked = await checkPendingBrowserPrompt(resolved.tabId);
        if (promptBlocked) return promptBlocked;

        await clearWaitingForChatResume(resolved.tabId);
        pauseRequested = false;
        let endedPaused = false;
        runningTabIds.add(resolved.tabId);
        setStatus("running", `Running ${command.actions.length} action${command.actions.length === 1 ? "" : "s"}`);

        try {
          let remaining = command.actions;
          let completedOffset = 0;
          let lastSnapshot: unknown;
          let currentTab = initialLive.tab;
          let afterPendingNavigation = false;
          const maxRounds = command.actions.length + 1;
          const effectiveVisual = config.showVisualOverlay ? command.visual : false;

          if (startWithDirectGoto && firstAction?.op === "goto") {
            currentTab = await adapter.navigate(resolved.tabId, firstAction.url);
            if (currentTab.tabId !== resolved.tabId) {
              adoptReplacement(resolved.tabId, currentTab.tabId);
              resolved.tabId = currentTab.tabId;
            }
            appendTraceSteps(resolved.tabId, [{ op: "goto", url: firstAction.url }]);
            remaining = command.actions.slice(1);
            completedOffset = 1;
            afterPendingNavigation = true;
          }

          for (let round = 0; round < maxRounds; round++) {
            const midPromptBlocked = await checkPendingBrowserPrompt(resolved.tabId);
            if (midPromptBlocked) {
              endedPaused = true;
              return midPromptBlocked;
            }
            if (pauseRequested) {
              endedPaused = true;
              setStatus("paused", "Paused by user");
              return failure("paused_by_user", "Paused by user — waiting for human takeover");
            }

            if (round > 0) {
              const refreshed = await getLiveOwnedTab(resolved.tabId);
              if (!refreshed.ok) return refreshed.outcome;
              resolved.tabId = refreshed.tab.tabId;
              currentTab = refreshed.tab;
              const denied = await ensureHostAccess(currentTab.url);
              if (denied) return denied;
            }

            if (remaining.length === 0) {
              if (command.snapshotAfter !== false) {
                // Reached after navigation: a new document has no base, so this is always a full snapshot.
                await adapter.injectLiveScript(resolved.tabId);
                lastSnapshot = await adapter.sendLiveMessage(resolved.tabId, {
                  type: "tabpilot:live",
                  action: "snapshot",
                  ...pickSnapshotOptions(command),
                });
              }
              break;
            }

            await adapter.injectLiveScript(resolved.tabId);
            const base = command.snapshotAfter === "full" ? undefined : deliveredSnapshots.get(resolved.tabId);
            const reply = (await adapter.sendLiveMessage(resolved.tabId, {
              type: "tabpilot:live",
              action: "act",
              actions: remaining,
              locale: config.locale,
              ...(effectiveVisual !== undefined ? { visual: effectiveVisual } : {}),
              ...(command.snapshotAfter !== undefined ? { snapshotAfter: command.snapshotAfter } : {}),
              ...pickSnapshotOptions(command),
              ...(base !== undefined ? { snapshotBase: base } : {}),
              ...(afterPendingNavigation ? { afterPendingNavigation: true } : {}),
            })) as BatchResult | undefined;
            afterPendingNavigation = false;

            if (!reply || typeof reply !== "object") {
              return failure("step_failed", "The page did not respond during action execution.");
            }

            appendTraceSteps(resolved.tabId, reply.recordedSteps);

            if (!reply.ok) {
              if (reply.code === "paused_by_user" || reply.paused) {
                endedPaused = true;
                if (config.pauseOnBrowserPrompts && pendingPrompts.has(resolved.tabId)) {
                  const tracked = pendingPrompts.get(resolved.tabId)!;
                  const reason = getStrings(config.locale).browserPromptReason(tracked.type);
                  return failure(
                    "handoff_required",
                    `Browser ${tracked.type} permission prompt is still pending on this tab. ${reason}`,
                  );
                }
                setStatus("paused", "Paused by user");
                return failure("paused_by_user", reply.message);
              }
              const step = reply.step
                ? { ...reply.step, index: reply.step.index + completedOffset }
                : undefined;
              if (reply.navigationInterrupted) {
                return failure(
                  reply.code,
                  `${reply.message} Confirmed completed: ${completedOffset + reply.completedSteps} of ${command.actions.length} actions; the rest did not run.`,
                  step,
                );
              }
              return failure(reply.code, reply.message, step);
            }

            completedOffset += reply.completedSteps;

            if (reply.navigated || (reply.navigationLikely && (reply.remainingActions?.length ?? 0) > 0)) {
              // A click/key press navigated the page (and unloaded the content script mid-batch), or the
              // page stopped the batch after an action that may navigate and the adapter found it did
              // not: the adapter already waited for the new page where there is one, so run the rest
              // of the batch there.
              afterPendingNavigation = Boolean(
                !reply.navigated && reply.navigationLikely && (reply.remainingActions?.length ?? 0) > 0,
              );
              remaining = reply.remainingActions ?? [];
              continue;
            }

            if (reply.navigateTo !== undefined) {
              const navPromptBlocked = await checkPendingBrowserPrompt(resolved.tabId);
              if (navPromptBlocked) {
                endedPaused = true;
                return navPromptBlocked;
              }
              if (pauseRequested) {
                endedPaused = true;
                setStatus("paused", "Paused by user");
                return failure("paused_by_user", "Paused by user — waiting for human takeover");
              }
              const gotoDenied = await ensureHostAccess(reply.navigateTo);
              if (gotoDenied) return gotoDenied;

              currentTab = await adapter.navigate(resolved.tabId, reply.navigateTo);
              if (currentTab.tabId !== resolved.tabId) {
                adoptReplacement(resolved.tabId, currentTab.tabId);
                resolved.tabId = currentTab.tabId;
              }
              appendTraceSteps(resolved.tabId, [{ op: "goto", url: reply.navigateTo }]);
              completedOffset += 1;
              remaining = reply.remainingActions ?? [];
              continue;
            }

            lastSnapshot = reply.snapshot;
            break;
          }

          const finalTab = (await adapter.getTab(resolved.tabId).catch(() => null)) ?? currentTab;
          if (finalTab.tabId !== resolved.tabId) {
            adoptReplacement(resolved.tabId, finalTab.tabId);
            resolved.tabId = finalTab.tabId;
          }
          const result: Record<string, unknown> = {
            tabId: resolved.tabId,
            url: finalTab.url,
            title: finalTab.title,
            completedSteps: completedOffset,
          };
          if (lastSnapshot !== undefined) {
            result.snapshot = deliverSnapshot(resolved.tabId, lastSnapshot);
          }
          return { ok: true, result };
        } catch (err) {
          return failure("step_failed", `Action batch failed: ${errorMessage(err)}`);
        } finally {
          runningTabIds.delete(resolved.tabId);
          if (!endedPaused && status !== "waiting_for_human") {
            setStatus("idle");
          }
        }
      }

      case "screenshot": {
        const resolved = resolveOwnedTabId(command.tabId);
        if (!resolved.ok) return resolved.outcome;
        const live = await getLiveOwnedTab(resolved.tabId);
        if (!live.ok) return live.outcome;
        resolved.tabId = live.tab.tabId;
        const denied = await ensureHostAccess(live.tab.url);
        if (denied) return denied;

        return captureScreenshot(resolved.tabId, live.tab, command.quality);
      }

      case "wait_for_human": {
        const resolved = resolveOwnedTabId(command.tabId);
        if (!resolved.ok) return resolved.outcome;
        const live = await getLiveOwnedTab(resolved.tabId);
        if (!live.ok) return live.outcome;
        resolved.tabId = live.tab.tabId;
        const denied = await ensureHostAccess(live.tab.url);
        if (denied) return denied;

        const mode = command.mode ?? "notify";
        waitingTabId = resolved.tabId;
        waitingMode = mode;
        waitingSource = "manual";
        setStatus("waiting_for_human", command.reason);

        if (mode === "notify") {
          try {
            await adapter.focusTab(resolved.tabId);
            await adapter.injectLiveScript(resolved.tabId);
            await adapter.sendLiveMessage(resolved.tabId, {
              type: "tabpilot:live",
              action: "start_handoff",
              reason: command.reason,
              locale: config.locale,
            });
            return {
              ok: true,
              result: {
                waiting: true,
                tabId: resolved.tabId,
                url: live.tab.url,
                title: live.tab.title,
                reason: command.reason,
                mode: "notify",
                nextStep:
                  "Inform the user in chat what decision or input is needed. They can either click 'Continue agent' in the browser or reply in chat; your next browser_snapshot or browser_act will resume automatically.",
              },
            };
          } catch (err) {
            waitingTabId = null;
            waitingMode = null;
            waitingSource = null;
            setStatus("idle");
            return failure("step_failed", `wait_for_human failed: ${errorMessage(err)}`);
          }
        }

        try {
          await adapter.focusTab(resolved.tabId);
          await adapter.injectLiveScript(resolved.tabId);
          const reply = (await adapter.sendLiveMessage(resolved.tabId, {
            type: "tabpilot:live",
            action: "wait_for_human",
            reason: command.reason,
            locale: config.locale,
            ...(command.timeoutMs !== undefined ? { timeoutMs: command.timeoutMs } : {}),
          })) as HumanWaitResult | undefined;

          if (!reply || typeof reply !== "object") {
            return failure("step_failed", "The page did not respond during wait_for_human.");
          }
          if (!reply.ok) {
            return failure(reply.code, reply.message);
          }
          return {
            ok: true,
            result: {
              tabId: resolved.tabId,
              resumed: true,
              url: reply.url,
              title: reply.title,
            },
          };
        } catch (err) {
          return failure("step_failed", `wait_for_human failed: ${errorMessage(err)}`);
        } finally {
          waitingTabId = null;
          waitingMode = null;
          waitingSource = null;
          setStatus("idle");
        }
      }

      case "get_trace": {
        const resolved = resolveOwnedTabId(command.tabId);
        if (!resolved.ok) return resolved.outcome;
        const live = await getLiveOwnedTab(resolved.tabId);
        if (!live.ok) return live.outcome;
        resolved.tabId = live.tab.tabId;
        const trace = traces.get(resolved.tabId) ?? [];
        const hasSelections = trace.some((s) => s.op === "select");
        return {
          ok: true,
          result: {
            tabId: resolved.tabId,
            url: live.tab.url,
            title: live.tab.title,
            domain: deriveHttpDomain(live.tab.url),
            steps: [...trace],
            ...(hasSelections ? { hasSelections: true } : {}),
          },
        };
      }
    }
  };

  const pause = async (): Promise<void> => {
    pauseRequested = true;
    const targets =
      runningTabIds.size > 0
        ? [...runningTabIds]
        : waitingTabId !== null && ownedTabs.has(waitingTabId)
          ? [waitingTabId]
          : activeTabId !== null && ownedTabs.has(activeTabId)
            ? [activeTabId]
            : [...ownedTabs];
    if (status === "waiting_for_human") {
      waitingTabId = null;
      waitingMode = null;
      waitingSource = null;
    }
    if (status === "running" || status === "waiting_for_human" || ownedTabs.size > 0) {
      setStatus("paused", "Paused by user");
    }
    await Promise.all(
      targets
        .filter((target) => ownedTabs.has(target))
        .map((target) =>
          adapter.sendLiveMessage(target, { type: "tabpilot:live", action: "pause" }).catch(() => {}),
        ),
    );
  };

  const onTabPaused = async (tabId: number): Promise<void> => {
    if (!ownedTabs.has(tabId)) return;
    pauseRequested = true;
    if (waitingTabId === tabId) {
      waitingTabId = null;
      waitingMode = null;
      waitingSource = null;
    }
    setStatus("paused", "Paused by user");
    await adapter.sendLiveMessage(tabId, { type: "tabpilot:live", action: "pause" }).catch(() => {});
  };

  const releaseTab = async (tabId: number): Promise<void> => {
    if (!ownedTabs.has(tabId)) return;
    await adapter.sendLiveMessage(tabId, { type: "tabpilot:live", action: "hide_overlay" }).catch(() => {});
    removeOwnedTab(tabId);
  };

  const releaseAll = async (): Promise<void> => {
    const ids = [...ownedTabs];
    ownedTabs.clear();
    runningTabIds.clear();
    traces.clear();
    pendingPrompts.clear();
    activeTabId = null;
    windowId = null;
    waitingTabId = null;
    waitingMode = null;
    waitingSource = null;
    pauseRequested = false;

    await Promise.all(
      ids.map((id) =>
        adapter.sendLiveMessage(id, { type: "tabpilot:live", action: "hide_overlay" }).catch(() => {}),
      ),
    );
    setStatus("idle");
    for (const id of ids) {
      options.onTabReleasedOrClosed?.(id);
    }
  };

  const onHandoffResumed = async (tabId: number): Promise<void> => {
    if (!ownedTabs.has(tabId)) return;
    pendingPrompts.delete(tabId);
    if (status !== "waiting_for_human") return;
    if (waitingTabId !== null && waitingTabId !== tabId) return;
    waitingTabId = null;
    waitingMode = null;
    waitingSource = null;
    setStatus("idle", "Resumed by user in browser");
    if (config.showVisualOverlay) {
      await activateStandbyAura(tabId, getStrings(config.locale).resumedInBrowser);
    } else {
      await adapter.sendLiveMessage(tabId, { type: "tabpilot:live", action: "hide_overlay" }).catch(() => {});
    }
  };

  const onBrowserPromptEvent = async (tabId: number, event: PermissionBridgeEvent): Promise<void> => {
    if (!ownedTabs.has(tabId)) return;

    if (event.event === "prompt_requested") {
      pendingPrompts.set(tabId, {
        type: event.type,
        origin: event.origin,
        requestedAt: Date.now(),
      });
      if (!config.pauseOnBrowserPrompts) return;

      const reason = getStrings(config.locale).browserPromptReason(event.type);
      waitingTabId = tabId;
      waitingMode = "notify";
      waitingSource = "browser_prompt";
      setStatus("waiting_for_human", reason);

      if (runningTabIds.has(tabId)) {
        pauseRequested = true;
        await adapter.sendLiveMessage(tabId, { type: "tabpilot:live", action: "pause" }).catch(() => {});
      }

      await adapter.focusTab(tabId).catch(() => {});
      await adapter.injectLiveScript(tabId).catch(() => {});
      await adapter
        .sendLiveMessage(tabId, {
          type: "tabpilot:live",
          action: "start_handoff",
          reason,
          locale: config.locale,
        })
        .catch(() => {});
      return;
    }

    if (event.event === "prompt_resolved") {
      const current = pendingPrompts.get(tabId);
      if (current && current.type === event.type) {
        pendingPrompts.delete(tabId);
      }
      if (status === "waiting_for_human" && waitingTabId === tabId && waitingSource === "browser_prompt") {
        waitingTabId = null;
        waitingMode = null;
        waitingSource = null;
        setStatus("idle");
        if (config.showVisualOverlay) {
          await adapter
            .sendLiveMessage(tabId, { type: "tabpilot:live", action: "set_standby", locale: config.locale })
            .catch(() => {});
        } else {
          await adapter.sendLiveMessage(tabId, { type: "tabpilot:live", action: "hide_overlay" }).catch(() => {});
        }
      }
    }
  };

  /**
   * S6: one screenshot of the owned tab, never an image of another tab or of an older state.
   * The adapter targets the tab (active in its window, painted after the latest change); this
   * checks that the tab is still the same page afterwards, retries a readback failure once and
   * bounds the total time. Every outcome is structured: `tab_lost`, `timeout` or
   * `screenshot_failed` with the cause; an image that arrives after the time is dropped.
   */
  const captureScreenshot = async (
    firstTabId: number,
    firstTab: AgentTabInfo,
    quality: number | undefined,
  ): Promise<RunOutcome> => {
    let expired = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<RunOutcome>((resolve) => {
      timer = setTimeout(() => {
        expired = true;
        resolve(
          failure(
            "timeout",
            `Screenshot of tab ${firstTabId} did not finish within ${SCREENSHOT_BUDGET_MS} ms; no image was returned.`,
          ),
        );
      }, SCREENSHOT_BUDGET_MS);
    });

    const attempts = (async (): Promise<RunOutcome> => {
      let tabId = firstTabId;
      let before = firstTab;
      let cause = "unknown";
      const lost = (id: number): RunOutcome => {
        removeOwnedTab(id);
        lostTabId = id;
        return failure("tab_lost", `Agent Space tab ${id} was closed during the screenshot`);
      };
      for (let attempt = 1; attempt <= SCREENSHOT_ATTEMPTS && !expired; attempt++) {
        try {
          const captured = await adapter.captureTab(tabId, quality);
          const match = DATA_URI_RE.exec(captured.data);
          const data = match ? match[2]! : captured.data;
          if (!data) throw new Error("the browser returned an empty image");
          const after = await adapter.getTab(tabId);
          if (!after) return lost(tabId);
          if (after.tabId !== tabId) {
            adoptReplacement(tabId, after.tabId);
            tabId = after.tabId;
            before = after;
            cause = "the tab was replaced while it was captured";
            continue;
          }
          if (after.url !== before.url) {
            before = after;
            cause = `the page navigated while it was captured (now ${after.url})`;
            continue;
          }
          return {
            ok: true,
            result: {
              tabId,
              url: after.url,
              title: after.title,
              mimeType: captured.mimeType || match?.[1] || "image/jpeg",
              data,
            },
          };
        } catch (err) {
          cause = errorMessage(err);
          const still = await adapter.getTab(tabId).catch(() => undefined);
          if (still === null) return lost(tabId);
        }
      }
      return failure(
        "screenshot_failed",
        `Failed to capture screenshot of tab ${tabId} after ${SCREENSHOT_ATTEMPTS} attempts: ${cause}`,
      );
    })();

    try {
      return await Promise.race([attempts, timeout]);
    } finally {
      clearTimeout(timer);
    }
  };

  const onTabUpdated = async (tabId: number, url: string): Promise<void> => {
    if (!ownedTabs.has(tabId)) return;
    if (status === "paused") return;
    if (httpUrlProblem(url)) return;
    const allowed = await adapter.hasHostAccess(url).catch(() => false);
    if (!allowed) return;

    if (status === "waiting_for_human" && waitingTabId === tabId && waitingMode === "notify" && detail) {
      const restoreHandoff = (async () => {
        await adapter.injectLiveScript(tabId);
        await installPermissionObserver(tabId);
        await adapter.sendLiveMessage(tabId, {
          type: "tabpilot:live",
          action: "start_handoff",
          reason: detail,
          locale: config.locale,
        });
      })();
      // Best-effort handoff banner restoration across redirects.
      await runBestEffortWithin(restoreHandoff, STANDBY_AURA_TIMEOUT_MS);
      return;
    }

    await activateStandbyAura(tabId);
  };

  const resumeHuman = async (): Promise<void> => {
    const target = waitingTabId ?? activeTabId;
    const wasNotify = status === "waiting_for_human" && waitingMode === "notify";
    if (target !== null && ownedTabs.has(target)) {
      pendingPrompts.delete(target);
      await adapter.sendLiveMessage(target, { type: "tabpilot:live", action: "resume_human" }).catch(() => {});
      if (wasNotify) {
        await onHandoffResumed(target);
      }
    }
  };

  const getLocale = (): Locale => config.locale;

  const getPillCorner = (): PillCorner => pillCorner;

  const setPillCorner = async (nextCorner: PillCorner): Promise<void> => {
    const normalized = normalizePillCorner(nextCorner);
    pillCorner = normalized;
    await Promise.all(
      [...ownedTabs].map((tabId) =>
        adapter
          .sendLiveMessage(tabId, { type: "tabpilot:live", action: "set_corner", corner: normalized })
          .catch(() => {}),
      ),
    );
  };

  const getConfig = (): UserConfig => ({ ...config });

  const setConfig = async (patch: Partial<UserConfig>): Promise<void> => {
    const prev = config;
    const normalizedPatch: Partial<UserConfig> = { ...patch };
    if (patch.locale !== undefined) {
      normalizedPatch.locale = normalizeLocale(patch.locale);
    }
    config = UserConfigSchema.parse({ ...config, ...normalizedPatch });

    const ops: Promise<unknown>[] = [];
    if (config.locale !== prev.locale) {
      for (const tabId of ownedTabs) {
        ops.push(
          adapter
            .sendLiveMessage(tabId, { type: "tabpilot:live", action: "set_locale", locale: config.locale })
            .catch(() => {}),
        );
      }
    }
    if (config.showVisualOverlay !== prev.showVisualOverlay) {
      for (const tabId of ownedTabs) {
        if (status === "waiting_for_human" && waitingTabId === tabId) continue;
        if (config.showVisualOverlay) {
          if (status !== "paused") {
            ops.push(
              adapter
                .sendLiveMessage(tabId, { type: "tabpilot:live", action: "set_standby", locale: config.locale })
                .catch(() => {}),
            );
          }
        } else {
          ops.push(adapter.sendLiveMessage(tabId, { type: "tabpilot:live", action: "hide_overlay" }).catch(() => {}));
        }
      }
    }
    await Promise.all(ops);
  };

  const setLocale = async (nextLocale: Locale): Promise<void> => {
    await setConfig({ locale: normalizeLocale(nextLocale) });
  };

  const onTabRemoved = (tabId: number): void => {
    const wasOwned = ownedTabs.has(tabId);
    removeOwnedTab(tabId);
    if (wasOwned) lostTabId = tabId;
  };

  const closeAll = async (): Promise<void> => {
    const ids = [...ownedTabs];
    lostTabId = null;
    ownedTabs.clear();
    runningTabIds.clear();
    traces.clear();
    pendingPrompts.clear();
    activeTabId = null;
    windowId = null;
    waitingTabId = null;
    waitingMode = null;
    waitingSource = null;
    pauseRequested = false;

    for (const id of ids) {
      await adapter.closeTab(id).catch(() => {});
    }
    setStatus("idle");
    for (const id of ids) {
      options.onTabReleasedOrClosed?.(id);
    }
  };

  const isTabOwned = (tabId: number): boolean => ownedTabs.has(tabId);
  const getOwnedTabIds = (): number[] => [...ownedTabs];

  return {
    execute,
    isTabOwned,
    getOwnedTabIds,
    pause,
    resumeHuman,
    releaseTab,
    releaseAll,
    closeAll,
    onTabUpdated,
    onTabPaused,
    onHandoffResumed,
    onBrowserPromptEvent,
    onTabRemoved,
    onTabReplaced: (addedTabId, removedTabId) => adoptReplacement(removedTabId, addedTabId),
    getStatus,
    getLocale,
    setLocale,
    getPillCorner,
    setPillCorner,
    getConfig,
    setConfig,
  };
}
