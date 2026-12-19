import { BrowserPromptTypeSchema, UserConfigSchema, type UserConfig } from "@tabpilot/shared";
import { createAgentSpace } from "@/lib/agent-space";
import { firefoxAgentAdapter } from "@/lib/firefox-agent-adapter";
import { firefoxDriver } from "@/lib/firefox-driver";
import { normalizeLocale } from "@/lib/i18n";
import { normalizePillCorner } from "@/lib/live-overlay";
import {
  NATIVE_HOST,
  createConnectionManager,
  createHostClient,
  detectBrowserIdentity,
  handleNativeMessage,
  pushPageClosed,
  pushPageState,
  type ManagedPort,
} from "@/lib/native-bridge";
import { createRecorderSession, type RecorderContentEvent, type SidebarCommand } from "@/lib/recorder-session";

const RECONNECT_ALARM = "tabpilot-reconnect";
const RECORDER_SCRIPT = "/content-scripts/recorder.js";
const CONFIG_STORAGE_KEY = "tabpilot:config";
const LOCALE_STORAGE_KEY = "tabpilot:locale";
const PILL_CORNER_STORAGE_KEY = "tabpilot:pillCorner";
const DISCONNECTED_STORAGE_KEY = "tabpilot:disconnectedByUser";

/**
 * Keeps one native messaging port open to the TabPilot host (until the user chooses Disconnect in the sidebar)
 * and coordinates
 * the live Agent Space and recorder/editor sidebar with browser tabs and
 * the native host recipe store.
 */
export default defineBackground(() => {
  let currentConfig: UserConfig = UserConfigSchema.parse({});
  let configEpoch = 0;

  // `connection` is created below; the host client only calls this once a request is made.
  const hostClient = createHostClient(() => connection.getPort());

  const liveStateSeq = new Map<number, number>();
  let session: ReturnType<typeof createRecorderSession> | undefined;
  const agentSpace = createAgentSpace(firefoxAgentAdapter, {
    config: currentConfig,
    onStatusChange() {
      session?.onAgentStatusChange();
    },
    onTabReleasedOrClosed(tabId) {
      liveStateSeq.delete(tabId);
      pushPageClosed(connection.getPort(), tabId);
    },
  });

  const applyConfig = async (nextConfig: UserConfig): Promise<void> => {
    const parsed = UserConfigSchema.parse(nextConfig);
    currentConfig = parsed;
    await agentSpace.setConfig(parsed);
    session?.onConfigChange();
  };

  const syncConfigFromStorageAndHost = async (): Promise<void> => {
    const epoch = configEpoch;
    try {
      const stored = await browser.storage?.local?.get([
        CONFIG_STORAGE_KEY,
        LOCALE_STORAGE_KEY,
        PILL_CORNER_STORAGE_KEY,
      ]);
      if (configEpoch !== epoch) return;
      const rawCorner = stored?.[PILL_CORNER_STORAGE_KEY];
      if (typeof rawCorner === "string") {
        await agentSpace.setPillCorner(normalizePillCorner(rawCorner));
      }
      const rawConfig = stored?.[CONFIG_STORAGE_KEY];
      const parsedStored = UserConfigSchema.safeParse(rawConfig);
      if (parsedStored.success) {
        await applyConfig(parsedStored.data);
      } else {
        const rawLocale = stored?.[LOCALE_STORAGE_KEY];
        if (rawLocale === "en" || rawLocale === "es") {
          await applyConfig(UserConfigSchema.parse({ locale: rawLocale }));
        }
      }
    } catch {
      // Storage may be unavailable in restricted contexts; keep current config.
    }

    if (!connection.getPort()) return;
    try {
      const hostConfig = await hostClient.getConfig();
      if (configEpoch !== epoch) return;
      await browser.storage?.local
        ?.set({ [CONFIG_STORAGE_KEY]: hostConfig, [LOCALE_STORAGE_KEY]: hostConfig.locale })
        .catch(() => {});
      await applyConfig(hostConfig);
    } catch {
      // Best-effort sync with host config; fall back to local storage or defaults.
    }
  };

  const updateConfig = async (patch: Partial<UserConfig>): Promise<void> => {
    configEpoch += 1;
    const normalizedPatch: Partial<UserConfig> = { ...patch };
    if (patch.locale !== undefined) {
      normalizedPatch.locale = normalizeLocale(patch.locale);
    }
    const next = UserConfigSchema.parse({ ...currentConfig, ...normalizedPatch });
    currentConfig = next;
    await agentSpace.setConfig(next);
    await browser.storage?.local
      ?.set({ [CONFIG_STORAGE_KEY]: next, [LOCALE_STORAGE_KEY]: next.locale })
      .catch(() => {});
    if (connection.getPort()) {
      await hostClient.setConfig(next).catch(() => {});
    }
    session?.onConfigChange();
  };

  session = createRecorderSession({
    async getActiveTab() {
      const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
      if (!tab?.id || !tab.url) return null;
      return { id: tab.id, url: tab.url, title: tab.title };
    },
    async injectRecorder(tabId) {
      await browser.scripting.executeScript({ target: { tabId }, files: [RECORDER_SCRIPT] });
    },
    async sendToTab(tabId, message) {
      return browser.tabs.sendMessage(tabId, message);
    },
    isHostConnected: () => connection.getPort() !== undefined,
    saveRecipe: (recipe) => hostClient.saveRecipe(recipe),
    listRecipes: () => hostClient.listRecipes(),
    deleteRecipe: (name) => hostClient.deleteRecipe(name),
    getAgentStatus: () => agentSpace.getStatus(),
    pauseAgent: () => agentSpace.pause(),
    resumeAgent: () => agentSpace.resumeHuman(),
    releaseAgentSpace: () => agentSpace.releaseAll(),
    closeAgentSpace: () => agentSpace.closeAll(),
    getLocale: () => currentConfig.locale,
    setLocale: (locale) => updateConfig({ locale: normalizeLocale(locale) }),
    getConfig: () => ({ ...currentConfig }),
    setConfig: (patch) => updateConfig(patch),
    onStateChange(state) {
      void browser.runtime.sendMessage({ type: "tabpilot:state", state }).catch(() => {});
    },
  });

  const identify = async (): Promise<void> => {
    const nav = navigator as unknown as {
      userAgentData?: { brands: Array<{ brand: string; version: string }> };
      brave?: { isBrave?: () => Promise<boolean> };
    };
    const runtime = browser.runtime as unknown as { getBrowserInfo?: () => Promise<{ name: string; version: string }> };
    const identity = await detectBrowserIdentity({
      getBrowserInfo: runtime.getBrowserInfo?.bind(runtime),
      userAgentData: nav.userAgentData,
      userAgent: navigator.userAgent,
      isBrave: nav.brave?.isBrave?.bind(nav.brave),
    });
    await hostClient.identify(identity);
  };

  const connection = createConnectionManager<ManagedPort>({
    connectNative: () => browser.runtime.connectNative(NATIVE_HOST) as unknown as ManagedPort,
    // Chromium reports why a native port closed on runtime.lastError, Firefox on port.error.
    lastError: () => browser.runtime.lastError?.message,
    async loadDisconnectedByUser() {
      const stored = await browser.storage?.local?.get(DISCONNECTED_STORAGE_KEY);
      return stored?.[DISCONNECTED_STORAGE_KEY] === true;
    },
    async saveDisconnectedByUser(value) {
      await browser.storage?.local?.set({ [DISCONNECTED_STORAGE_KEY]: value });
    },
    setTimer: (callback, ms) => setTimeout(callback, ms),
    clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
    now: () => Date.now(),
    async onMessage(current, message) {
      if (hostClient.handleIncoming(message)) return;
      const response = await handleNativeMessage(message, firefoxDriver, agentSpace);
      if (response) current.postMessage(response);
      else console.warn("TabPilot: ignoring native message without id", message);
    },
    onConnected() {
      console.info(`TabPilot: connected to native host "${NATIVE_HOST}"`);
      session?.onHostConnectionChange();
      // The host cannot tell which browser it runs in: tell it, so the agent can list and choose browsers.
      void identify().catch((error) => console.warn("TabPilot: could not identify this browser to the host", error));
      void syncConfigFromStorageAndHost();
    },
    onPortClosed(reason) {
      hostClient.onDisconnect(reason);
      session?.onHostConnectionChange();
      console.warn(`TabPilot: native host closed (${reason})`);
    },
  });

  // Tell the sidebar and every owned Agent Space tab whenever the real connection state changes.
  connection.subscribe((state) => {
    void browser.runtime.sendMessage({ type: "tabpilot:connection-state", state }).catch(() => {});
    for (const tabId of agentSpace.getOwnedTabIds()) {
      void browser.tabs.sendMessage(tabId, { type: "tabpilot:connection-state", state }).catch(() => {});
    }
  });

  browser.runtime.onMessage.addListener((raw: unknown, sender) => {
    const msg = raw as
      | ({
          type?: string;
          command?: SidebarCommand;
          event?: string;
          corner?: unknown;
          promptType?: unknown;
          origin?: unknown;
          action?: unknown;
          snapshot?: unknown;
        } & Partial<Omit<RecorderContentEvent, "event">>)
      | null;
    if (!msg || typeof msg !== "object") return undefined;

    if (msg.type === "tabpilot:sidebar" && msg.command) {
      // Security (S4): only extension pages (sidebar), never content scripts in web tabs.
      if (sender.tab) return undefined;
      return session?.handleSidebarCommand(msg.command);
    }

    if (msg.type === "tabpilot:connection") {
      // Security: allow extension pages (sidebar, no sender.tab) and owned Agent Space tabs only.
      if (sender.tab && (sender.tab.id === undefined || !agentSpace.isTabOwned(sender.tab.id))) {
        return undefined;
      }
      if (msg.action === "connect") return connection.connect().then(() => connection.getState());
      if (msg.action === "disconnect") return connection.disconnect().then(() => connection.getState());
      if (msg.action === "get") return Promise.resolve(connection.getState());
      return undefined;
    }

    if (msg.type === "tabpilot:recorder-event" && typeof sender.tab?.id === "number" && msg.event) {
      session?.onRecorderEvent(sender.tab.id, msg as RecorderContentEvent);
      return undefined;
    }

    if (msg.type === "tabpilot:live-state" && typeof sender.tab?.id === "number") {
      // Security (S5): strictly ignore live state pushes from non-owned tabs.
      if (!agentSpace.isTabOwned(sender.tab.id)) return undefined;
      if (!msg.snapshot || typeof msg.snapshot !== "object" || Array.isArray(msg.snapshot)) return undefined;
      const port = connection.getPort();
      if (!port) return undefined;
      const nextSeq = (liveStateSeq.get(sender.tab.id) ?? 0) + 1;
      liveStateSeq.set(sender.tab.id, nextSeq);
      pushPageState(port, sender.tab.id, nextSeq, msg.snapshot as Record<string, unknown>);
      return undefined;
    }

    if (msg.type === "tabpilot:live-event" && typeof sender.tab?.id === "number") {
      if (msg.event === "paused_by_user") {
        void agentSpace.onTabPaused(sender.tab.id);
        return undefined;
      }
      if (msg.event === "release_tab") {
        void agentSpace.releaseTab(sender.tab.id);
        return undefined;
      }
      if (msg.event === "pill_corner_changed") {
        const nextCorner = normalizePillCorner(msg.corner);
        void browser.storage?.local?.set({ [PILL_CORNER_STORAGE_KEY]: nextCorner }).catch(() => {});
        void agentSpace.setPillCorner(nextCorner);
        return undefined;
      }
      if (msg.event === "handoff_resumed") {
        void agentSpace.onHandoffResumed(sender.tab.id);
        return undefined;
      }
      if (msg.event === "prompt_requested" || msg.event === "prompt_resolved") {
        const parsedPromptType = BrowserPromptTypeSchema.safeParse(msg.promptType);
        if (parsedPromptType.success) {
          void agentSpace.onBrowserPromptEvent(sender.tab.id, {
            event: msg.event,
            type: parsedPromptType.data,
            origin: typeof msg.origin === "string" ? msg.origin : "",
          });
        }
        return undefined;
      }
    }

    return undefined;
  });

  browser.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
    if (changeInfo.status === "complete" && tab.url) {
      void session?.onTabUpdated(tabId, tab.url);
      void agentSpace.onTabUpdated(tabId, tab.url);
    }
  });

  browser.tabs.onRemoved.addListener((tabId) => {
    session?.onTabRemoved(tabId);
    agentSpace.onTabRemoved(tabId);
  });

  browser.tabs.onReplaced?.addListener((addedTabId, removedTabId) => {
    liveStateSeq.delete(removedTabId);
    agentSpace.onTabReplaced(addedTabId, removedTabId);
  });

  // Clicking the toolbar icon toggles the sidebar in Firefox (or opens sidePanel in Chromium).
  browser.action?.onClicked?.addListener((tab) => {
    const firefoxSidebar = (browser as unknown as { sidebarAction?: { toggle?: () => Promise<void> } }).sidebarAction;
    if (firefoxSidebar?.toggle) {
      void firefoxSidebar.toggle();
      return;
    }
    const chromeSidePanel = (
      browser as unknown as {
        sidePanel?: { open?: (options: { windowId?: number; tabId?: number }) => Promise<void> };
      }
    ).sidePanel;
    if (chromeSidePanel?.open) {
      if (typeof tab?.windowId === "number") {
        void chromeSidePanel.open({ windowId: tab.windowId }).catch(() => {});
      } else if (typeof tab?.id === "number") {
        void chromeSidePanel.open({ tabId: tab.id }).catch(() => {});
      }
    }
  });

  browser.alarms.create(RECONNECT_ALARM, { periodInMinutes: 1 });
  browser.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name === RECONNECT_ALARM) void connection.ensure();
  });

  void syncConfigFromStorageAndHost();
  void connection.start();
});
