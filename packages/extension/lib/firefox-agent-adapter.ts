import type { AgentBrowserAdapter, AgentTabInfo, LiveContentMessage } from "./agent-space.js";
import { installPermissionHook } from "./permission-watcher.js";

const LOAD_TIMEOUT_MS = 30_000;
const SETTLE_MS = 450;
const LIVE_SCRIPT = "/content-scripts/live.js";
const DATA_URI_RE = /^data:([^;]+);base64,(.*)$/s;
const DISCONNECT_RE = /Receiving end does not exist|Could not establish connection|Message manager disconnected|channel closed/i;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Resolves once a newly created tab has loaded a real non-blank page.
 * Avoids the initial about:blank "complete" race right after tabs.create / windows.create.
 */
async function loadedPage(tabId: number, timeoutMs = LOAD_TIMEOUT_MS): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const tab = await browser.tabs.get(tabId);
    if (tab.status === "complete" && tab.url && tab.url !== "about:blank") return;
    await sleep(50);
  }
  throw new Error(`page did not finish loading within ${timeoutMs} ms`);
}

/** Resolves on the next "complete" status of the tab (call before triggering navigation). */
function nextComplete(tabId: number, timeoutMs = LOAD_TIMEOUT_MS): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      browser.tabs.onUpdated.removeListener(listener);
      reject(new Error(`page did not finish loading within ${timeoutMs} ms`));
    }, timeoutMs);
    const listener = (id: number, info: { status?: string }) => {
      if (id !== tabId || info.status !== "complete") return;
      clearTimeout(timer);
      browser.tabs.onUpdated.removeListener(listener);
      resolve();
    };
    browser.tabs.onUpdated.addListener(listener);
  });
}

/** Waits until the tab finishes any in-progress load (no-op when already complete). */
async function loaded(tabId: number, timeoutMs = LOAD_TIMEOUT_MS): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const tab = await browser.tabs.get(tabId);
    if (tab.status === "complete") return;
    await sleep(50);
  }
  throw new Error(`page did not finish loading within ${timeoutMs} ms`);
}

/**
 * Briefly watches for a navigation triggered by a click/Enter action.
 * Returns true if the tab entered "loading" and then finished loading.
 */
async function settleNavigation(tabId: number): Promise<boolean> {
  const current = await browser.tabs.get(tabId);
  if (current.status === "loading") {
    await loaded(tabId);
    return true;
  }
  const started = await new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => {
      browser.tabs.onUpdated.removeListener(listener);
      resolve(false);
    }, SETTLE_MS);
    const listener = (id: number, info: { status?: string }) => {
      if (id !== tabId || info.status !== "loading") return;
      clearTimeout(timer);
      browser.tabs.onUpdated.removeListener(listener);
      resolve(true);
    };
    browser.tabs.onUpdated.addListener(listener);
  });
  if (started) {
    await loaded(tabId);
    return true;
  }
  return false;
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
      if (await hasValidAgentWindow()) {
        const tab = await browser.tabs.create({ windowId: agentWindowId!, url, active: true });
        if (tab.id === undefined) throw new Error("browser did not return a tab id");
        try {
          await loadedPage(tab.id);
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

      try {
        await loadedPage(tabId);
      } catch (err) {
        await browser.tabs.remove(tabId).catch(() => {});
        throw err;
      }
      const info = await browser.tabs.get(tabId);
      return toTabInfo(info, url);
    },

    async navigate(tabId: number, url: string): Promise<AgentTabInfo> {
      const done = nextComplete(tabId);
      done.catch(() => {});
      await browser.tabs.update(tabId, { url });
      await done;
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
    },

    async injectLiveScript(tabId: number): Promise<void> {
      await loaded(tabId);
      await browser.scripting.executeScript({ target: { tabId }, files: [LIVE_SCRIPT] });
    },

    async injectPermissionHook(tabId: number, channelToken: string): Promise<void> {
      try {
        await loaded(tabId);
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
      // Control signals must not block waiting for page loads.
      if (
        message.action === "pause" ||
        message.action === "resume_human" ||
        message.action === "hide_overlay" ||
        message.action === "init_permission_bridge" ||
        message.action === "check_pending_prompt"
      ) {
        return browser.tabs.sendMessage(tabId, message);
      }

      if (message.action === "snapshot") {
        for (let attempt = 0; attempt < 2; attempt++) {
          await loaded(tabId);
          try {
            return await browser.tabs.sendMessage(tabId, message);
          } catch (err) {
            if (attempt === 0 && DISCONNECT_RE.test(String(err))) {
              await sleep(150);
              await loaded(tabId);
              await browser.scripting.executeScript({ target: { tabId }, files: [LIVE_SCRIPT] });
              continue;
            }
            throw err;
          }
        }
      }

      if (message.action === "act") {
        await loaded(tabId);
        const mayNavigate = message.actions.some((a) => a.op === "click" || a.op === "press");
        const onlyReadOrWait = message.actions.every((a) => a.op === "waitFor" || a.op === "scroll");

        try {
          const reply = (await browser.tabs.sendMessage(tabId, message)) as
            | { ok?: boolean; completedSteps?: number; navigateTo?: string; snapshot?: unknown }
            | undefined;

          if (reply?.ok && !reply.navigateTo && mayNavigate) {
            const navigated = await settleNavigation(tabId);
            if (navigated && message.snapshotAfter !== false) {
              await browser.scripting.executeScript({ target: { tabId }, files: [LIVE_SCRIPT] });
              const freshSnap = await browser.tabs.sendMessage(tabId, { type: "tabpilot:live", action: "snapshot" });
              return { ...reply, snapshot: freshSnap };
            }
          }
          return reply;
        } catch (err) {
          if (DISCONNECT_RE.test(String(err))) {
            // If a click/press caused the page to unload before replying, settle the new page.
            if (mayNavigate) {
              await settleNavigation(tabId);
              if (message.snapshotAfter !== false) {
                await browser.scripting.executeScript({ target: { tabId }, files: [LIVE_SCRIPT] });
                const freshSnap = await browser.tabs.sendMessage(tabId, { type: "tabpilot:live", action: "snapshot" });
                return { ok: true, completedSteps: message.actions.length, snapshot: freshSnap };
              }
              return { ok: true, completedSteps: message.actions.length };
            }
            // Safe to retry waitFor/scroll once after a late navigation finishes.
            if (onlyReadOrWait) {
              await settleNavigation(tabId);
              await browser.scripting.executeScript({ target: { tabId }, files: [LIVE_SCRIPT] });
              return browser.tabs.sendMessage(tabId, message);
            }
          }
          throw err;
        }
      }

      await loaded(tabId);
      return browser.tabs.sendMessage(tabId, message);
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
