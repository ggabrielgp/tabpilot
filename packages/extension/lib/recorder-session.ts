import { UserConfigSchema, isHostInDomain, type Extract, type Recipe, type Step, type UserConfig } from "@tabpilot/shared";
import type { AgentSpaceStatus } from "./agent-space.js";
import { appendRecordedStep, buildRecipe, createEmptyDraft, draftFromRecipe, type RecipeDraft } from "./draft.js";
import { normalizeLocale, type Locale } from "./i18n.js";

export interface ActiveTabInfo {
  id: number;
  url: string;
  title?: string;
}

export interface SidebarState {
  recording: boolean;
  picking: boolean;
  tabId: number | null;
  hostConnected: boolean;
  draft: RecipeDraft;
  preview: unknown;
  warnings: string[];
  savedRecipes: Recipe[];
  agentStatus?: AgentSpaceStatus;
  locale?: Locale;
  config?: UserConfig;
}

export type SidebarCommand =
  | { kind: "get_state" }
  | { kind: "start_recording" }
  | { kind: "stop_recording" }
  | { kind: "start_picker" }
  | { kind: "stop_picker" }
  | { kind: "update_draft"; draft: RecipeDraft }
  | { kind: "reset_draft" }
  | { kind: "load_recipe"; recipe: Recipe }
  | { kind: "preview_extract" }
  | { kind: "save_recipe" }
  | { kind: "list_recipes" }
  | { kind: "delete_recipe"; name: string }
  | { kind: "agent_pause" }
  | { kind: "agent_resume" }
  | { kind: "agent_release_space" }
  | { kind: "agent_close_space" }
  | { kind: "set_locale"; locale: Locale }
  | { kind: "set_config"; patch: Partial<UserConfig> };

export type SidebarResponse =
  | { ok: true; state: SidebarState; recipe?: Recipe; deleted?: boolean }
  | { ok: false; error: string; errors?: string[]; state: SidebarState };

export type RecorderContentEvent =
  | { event: "step"; step: Step }
  | { event: "warning"; warning: string }
  | { event: "pick"; extract: Extract; preview: unknown }
  | { event: "pick_cancel" };

export interface RecorderBrowserAdapter {
  getActiveTab(): Promise<ActiveTabInfo | null>;
  injectRecorder(tabId: number): Promise<void>;
  sendToTab(tabId: number, message: unknown): Promise<unknown>;
  isHostConnected(): boolean;
  saveRecipe(recipe: Recipe): Promise<Recipe>;
  listRecipes(): Promise<Recipe[]>;
  deleteRecipe(name: string): Promise<boolean>;
  getAgentStatus?(): AgentSpaceStatus;
  pauseAgent?(): Promise<void>;
  resumeAgent?(): Promise<void>;
  releaseAgentSpace?(): Promise<void>;
  closeAgentSpace?(): Promise<void>;
  getLocale?(): Locale;
  setLocale?(locale: Locale): Promise<void>;
  getConfig?(): UserConfig;
  setConfig?(patch: Partial<UserConfig>): Promise<void>;
  onStateChange?: (state: SidebarState) => void;
}

export interface RecorderSession {
  getState(): SidebarState;
  handleSidebarCommand(cmd: SidebarCommand): Promise<SidebarResponse>;
  onRecorderEvent(tabId: number, event: RecorderContentEvent): void;
  onTabUpdated(tabId: number, url: string): Promise<void>;
  onTabRemoved(tabId: number): void;
  onHostConnectionChange(): void;
  onAgentStatusChange(): void;
  onLocaleChange(): void;
  onConfigChange(): void;
}

function parseHttpUrl(url: string): URL | null {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Coordinates the live recording/picking session between the sidebar UI,
 * the runtime recorder content script, and the native host recipe store.
 */
export function createRecorderSession(browser: RecorderBrowserAdapter): RecorderSession {
  let recording = false;
  let picking = false;
  let tabId: number | null = null;
  let draft: RecipeDraft = createEmptyDraft();
  let preview: unknown = null;
  let warnings: string[] = [];
  let savedRecipes: Recipe[] = [];
  let localConfig: UserConfig = UserConfigSchema.parse({});

  const currentConfig = (): UserConfig => {
    if (browser.getConfig) {
      return UserConfigSchema.parse(browser.getConfig());
    }
    const locale = normalizeLocale(browser.getLocale ? browser.getLocale() : localConfig.locale);
    return { ...localConfig, locale };
  };

  const getState = (): SidebarState => {
    const config = currentConfig();
    return {
      recording,
      picking,
      tabId,
      hostConnected: browser.isHostConnected(),
      draft,
      preview,
      warnings: [...warnings],
      savedRecipes: [...savedRecipes],
      locale: config.locale,
      config,
      ...(browser.getAgentStatus ? { agentStatus: browser.getAgentStatus() } : {}),
    };
  };

  const emit = () => {
    browser.onStateChange?.(getState());
  };

  const pushWarning = (warning: string) => {
    warnings = [...warnings.slice(-19), warning];
  };

  const stopTabAction = async (action: "stop_recording" | "stop_picker") => {
    if (tabId === null) return;
    try {
      await browser.sendToTab(tabId, { type: "tabpilot:recorder", action });
    } catch {
      // Tab may have navigated or closed.
    }
  };

  const handleSidebarCommand = async (cmd: SidebarCommand): Promise<SidebarResponse> => {
    switch (cmd.kind) {
      case "get_state":
        return { ok: true, state: getState() };

      case "start_recording": {
        const tab = await browser.getActiveTab();
        if (!tab) return { ok: false, error: "No active browser tab found.", state: getState() };
        const parsed = parseHttpUrl(tab.url);
        if (!parsed) {
          return {
            ok: false,
            error: "Cannot record this page: open an http(s) website first.",
            state: getState(),
          };
        }
        if (picking) {
          await stopTabAction("stop_picker");
          picking = false;
        }
        tabId = tab.id;
        draft = createEmptyDraft(parsed.href, tab.title ?? "");
        preview = null;
        warnings = [];
        try {
          await browser.injectRecorder(tab.id);
          await browser.sendToTab(tab.id, { type: "tabpilot:recorder", action: "start_recording" });
          recording = true;
          emit();
          return { ok: true, state: getState() };
        } catch (err) {
          recording = false;
          tabId = null;
          emit();
          const msg = err instanceof Error ? err.message : String(err);
          return { ok: false, error: `Could not attach recorder to tab: ${msg}`, state: getState() };
        }
      }

      case "stop_recording": {
        await stopTabAction("stop_recording");
        recording = false;
        emit();
        return { ok: true, state: getState() };
      }

      case "start_picker": {
        const tab = await browser.getActiveTab();
        if (!tab) return { ok: false, error: "No active browser tab found.", state: getState() };
        const parsed = parseHttpUrl(tab.url);
        if (!parsed) {
          return { ok: false, error: "Cannot pick elements on a non-http(s) page.", state: getState() };
        }
        const host = parsed.hostname.toLowerCase();
        if (draft.domain && !isHostInDomain(host, draft.domain)) {
          return {
            ok: false,
            error: `Active tab "${host}" is outside the recipe domain "${draft.domain}".`,
            state: getState(),
          };
        }
        if (recording) {
          await stopTabAction("stop_recording");
          recording = false;
        }
        tabId = tab.id;
        if (!draft.domain) {
          draft = { ...draft, domain: host };
        }
        try {
          await browser.injectRecorder(tab.id);
          await browser.sendToTab(tab.id, { type: "tabpilot:recorder", action: "start_picker" });
          picking = true;
          emit();
          return { ok: true, state: getState() };
        } catch (err) {
          picking = false;
          emit();
          const msg = err instanceof Error ? err.message : String(err);
          return { ok: false, error: `Could not start result picker: ${msg}`, state: getState() };
        }
      }

      case "stop_picker": {
        await stopTabAction("stop_picker");
        picking = false;
        emit();
        return { ok: true, state: getState() };
      }

      case "update_draft": {
        draft = cmd.draft;
        emit();
        return { ok: true, state: getState() };
      }

      case "reset_draft": {
        if (recording) await stopTabAction("stop_recording");
        if (picking) await stopTabAction("stop_picker");
        recording = false;
        picking = false;
        tabId = null;
        draft = createEmptyDraft();
        preview = null;
        warnings = [];
        emit();
        return { ok: true, state: getState() };
      }

      case "load_recipe": {
        if (recording) await stopTabAction("stop_recording");
        if (picking) await stopTabAction("stop_picker");
        recording = false;
        picking = false;
        draft = draftFromRecipe(cmd.recipe);
        preview = null;
        warnings = [];
        emit();
        return { ok: true, state: getState() };
      }

      case "preview_extract": {
        if (!draft.extract) {
          return { ok: false, error: "No extract configuration to preview.", state: getState() };
        }
        const tab = await browser.getActiveTab();
        if (!tab) return { ok: false, error: "No active browser tab found.", state: getState() };
        const parsed = parseHttpUrl(tab.url);
        if (!parsed) return { ok: false, error: "Active tab is not an http(s) page.", state: getState() };
        if (draft.domain && !isHostInDomain(parsed.hostname.toLowerCase(), draft.domain)) {
          return {
            ok: false,
            error: `Active tab "${parsed.hostname}" is outside the recipe domain "${draft.domain}".`,
            state: getState(),
          };
        }
        try {
          await browser.injectRecorder(tab.id);
          const reply = (await browser.sendToTab(tab.id, {
            type: "tabpilot:recorder",
            action: "preview_extract",
            extract: draft.extract,
            domain: draft.domain || parsed.hostname.toLowerCase(),
          })) as { ok?: boolean; preview?: unknown; error?: string } | undefined;
          if (!reply?.ok) {
            return { ok: false, error: reply?.error ?? "Preview failed.", state: getState() };
          }
          preview = reply.preview;
          emit();
          return { ok: true, state: getState() };
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return { ok: false, error: `Preview failed: ${msg}`, state: getState() };
        }
      }

      case "save_recipe": {
        const built = buildRecipe(draft);
        if (!built.ok) {
          return { ok: false, error: built.errors[0] ?? "Recipe is invalid.", errors: built.errors, state: getState() };
        }
        try {
          const saved = await browser.saveRecipe(built.recipe);
          savedRecipes = await browser.listRecipes().catch(() => {
            const others = savedRecipes.filter((r) => r.name !== saved.name);
            return [...others, saved].sort((a, b) => a.name.localeCompare(b.name));
          });
          emit();
          return { ok: true, recipe: saved, state: getState() };
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return { ok: false, error: msg, state: getState() };
        }
      }

      case "list_recipes": {
        try {
          savedRecipes = await browser.listRecipes();
          emit();
          return { ok: true, state: getState() };
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return { ok: false, error: msg, state: getState() };
        }
      }

      case "delete_recipe": {
        try {
          const deleted = await browser.deleteRecipe(cmd.name);
          savedRecipes = await browser.listRecipes().catch(() => savedRecipes.filter((r) => r.name !== cmd.name));
          emit();
          return { ok: true, deleted, state: getState() };
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return { ok: false, error: msg, state: getState() };
        }
      }

      case "agent_pause": {
        try {
          await browser.pauseAgent?.();
          emit();
          return { ok: true, state: getState() };
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return { ok: false, error: msg, state: getState() };
        }
      }

      case "agent_resume": {
        try {
          await browser.resumeAgent?.();
          emit();
          return { ok: true, state: getState() };
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return { ok: false, error: msg, state: getState() };
        }
      }

      case "agent_release_space": {
        try {
          await browser.releaseAgentSpace?.();
          emit();
          return { ok: true, state: getState() };
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return { ok: false, error: msg, state: getState() };
        }
      }

      case "agent_close_space": {
        try {
          await browser.closeAgentSpace?.();
          emit();
          return { ok: true, state: getState() };
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return { ok: false, error: msg, state: getState() };
        }
      }

      case "set_locale": {
        const nextLocale = normalizeLocale(cmd.locale);
        localConfig = { ...localConfig, locale: nextLocale };
        try {
          if (browser.setLocale) {
            await browser.setLocale(nextLocale);
          } else if (browser.setConfig) {
            await browser.setConfig({ locale: nextLocale });
          }
          emit();
          return { ok: true, state: getState() };
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return { ok: false, error: msg, state: getState() };
        }
      }

      case "set_config": {
        try {
          const base = currentConfig();
          const normalizedPatch: Partial<UserConfig> = { ...cmd.patch };
          if (cmd.patch.locale !== undefined) {
            normalizedPatch.locale = normalizeLocale(cmd.patch.locale);
          }
          const merged = UserConfigSchema.parse({ ...base, ...normalizedPatch });
          localConfig = merged;
          if (browser.setConfig) {
            await browser.setConfig(normalizedPatch);
          } else if (normalizedPatch.locale !== undefined && browser.setLocale) {
            await browser.setLocale(normalizedPatch.locale);
          }
          emit();
          return { ok: true, state: getState() };
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return { ok: false, error: msg, state: getState() };
        }
      }
    }
  };

  const onRecorderEvent = (sourceTabId: number, event: RecorderContentEvent) => {
    if (tabId === null || sourceTabId !== tabId) return;

    if (event.event === "step") {
      if (!recording) return;
      const res = appendRecordedStep(draft, event.step);
      draft = res.draft;
      if (res.warning) pushWarning(res.warning);
      emit();
      return;
    }

    if (event.event === "warning") {
      if (!recording && !picking) return;
      pushWarning(event.warning);
      emit();
      return;
    }

    if (event.event === "pick") {
      if (!picking) return;
      picking = false;
      draft = { ...draft, extract: event.extract };
      preview = event.preview;
      emit();
      return;
    }

    if (event.event === "pick_cancel") {
      if (!picking) return;
      picking = false;
      emit();
    }
  };

  const onTabUpdated = async (updatedTabId: number, url: string) => {
    if (!recording || updatedTabId !== tabId) return;
    const parsed = parseHttpUrl(url);
    if (!parsed) {
      pushWarning(`Paused recording on non-http(s) page: ${url}`);
      emit();
      return;
    }
    const host = parsed.hostname.toLowerCase();
    // Security (S4): never inject the recorder into a domain outside the recipe's recorded domain.
    if (draft.domain && !isHostInDomain(host, draft.domain)) {
      pushWarning(`Navigated to "${host}", outside recorded domain "${draft.domain}" — actions there are not recorded.`);
      emit();
      return;
    }
    try {
      await browser.injectRecorder(updatedTabId);
      await browser.sendToTab(updatedTabId, { type: "tabpilot:recorder", action: "start_recording" });
    } catch {
      // Tab may have started another navigation; ignore until the next complete load.
    }
  };

  const onTabRemoved = (removedTabId: number) => {
    if (removedTabId !== tabId) return;
    recording = false;
    picking = false;
    tabId = null;
    emit();
  };

  const onHostConnectionChange = () => {
    emit();
  };

  const onAgentStatusChange = () => {
    emit();
  };

  const onLocaleChange = () => {
    emit();
  };

  const onConfigChange = () => {
    emit();
  };

  return {
    getState,
    handleSidebarCommand,
    onRecorderEvent,
    onTabUpdated,
    onTabRemoved,
    onHostConnectionChange,
    onAgentStatusChange,
    onLocaleChange,
    onConfigChange,
  };
}
