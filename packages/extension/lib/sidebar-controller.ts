import { UserConfigSchema, type Extract as RecipeExtract, type Locator, type Param, type Step, type UserConfig } from "@tabpilot/shared";
import {
  addWaitForStep,
  createEmptyDraft,
  parameterizeStep,
  removeParam,
  removeStep,
  setParam,
  suggestParamName,
  unparameterizeStep,
  type Effects,
  type RecipeDraft,
} from "./draft.js";
import type { AgentSpaceStatus } from "./agent-space.js";
import {
  DEFAULT_LOCALE,
  getStrings,
  normalizeLocale,
  type SafetyRowCopy,
  type SidebarStrings,
} from "./i18n.js";
import type { ConnectionState } from "./native-bridge.js";
import type { SidebarCommand, SidebarResponse, SidebarState } from "./recorder-session.js";

const SINGLE_PLACEHOLDER = /^\{([A-Za-z_][A-Za-z0-9_]*)\}$/;
const SVG_NS = "http://www.w3.org/2000/svg";

/** The real state of the link to the native host, and the user's Connect / Disconnect control over it. */
export interface ConnectionTransport {
  get(): Promise<ConnectionState>;
  connect(): Promise<ConnectionState>;
  disconnect(): Promise<ConnectionState>;
  subscribe(listener: (state: ConnectionState) => void): () => void;
}

export interface SidebarTransport {
  send(command: SidebarCommand): Promise<SidebarResponse>;
  subscribe(listener: (state: SidebarState) => void): () => void;
  /** Optional: without it the Agent tab simply has no connection panel. */
  connection?: ConnectionTransport;
}

type TabId = "agent" | "recipes" | "editor";

interface StatusBanner {
  kind: "idle" | "success" | "error";
  messages: string[];
}

interface PendingFieldRow {
  key: string;
  selector: string;
}

function createEl<K extends keyof HTMLElementTagNameMap>(
  doc: Document,
  tag: K,
  attrs?: Record<string, string | boolean | undefined>,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = doc.createElement(tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v === undefined || v === false) continue;
      if (v === true) node.setAttribute(k, "");
      else node.setAttribute(k, v);
    }
  }
  if (text !== undefined) node.textContent = text;
  return node;
}

function formatLocator(locator: Locator): string {
  if ("role" in locator) {
    return locator.name ? `role=${locator.role} "${locator.name}"` : `role=${locator.role}`;
  }
  if ("label" in locator) return `label="${locator.label}"`;
  if ("placeholder" in locator) return `placeholder="${locator.placeholder}"`;
  if ("text" in locator) return `text="${locator.text}"`;
  return `css=${locator.css}`;
}

function summarizeStepTarget(step: Step): { summary: string; tooltip: string } {
  if (step.op === "goto") {
    return { summary: step.url, tooltip: step.url };
  }
  const formatted = step.target.locators.map(formatLocator);
  const primary = formatted[0] ?? "(no locator)";
  const extra = formatted.length > 1 ? ` (+${formatted.length - 1})` : "";
  return {
    summary: `${primary}${extra}`,
    tooltip: formatted.join("\n"),
  };
}

function getExtractCss(extract: RecipeExtract | null): string {
  if (!extract) return "";
  const cssLoc = extract.target.locators.find((loc): loc is { css: string } => "css" in loc);
  return cssLoc?.css ?? "";
}

function serializeFields(fields: Record<string, string> | undefined): string {
  if (!fields) return "";
  return JSON.stringify(Object.entries(fields));
}

function coerceParamType(param: Param, nextType: Param["type"]): Param {
  const description = param.description;
  if (nextType === "boolean") {
    return description !== undefined ? { type: "boolean", description } : { type: "boolean" };
  }
  if (nextType === "number") {
    const next: Extract<Param, { type: "number" }> = { type: "number" };
    if (description !== undefined) next.description = description;
    if ("enum" in param && param.enum) {
      const nums = param.enum.map(Number).filter((n) => Number.isFinite(n));
      if (nums.length > 0) next.enum = nums;
    }
    return next;
  }
  const next: Extract<Param, { type: "string" }> = { type: "string" };
  if (description !== undefined) next.description = description;
  if (param.type === "string" && param.format) next.format = param.format;
  if ("enum" in param && param.enum) {
    const strs = param.enum.map(String).filter((s) => s.length > 0);
    if (strs.length > 0) next.enum = strs;
  }
  return next;
}

function createSvgIcon(doc: Document, paths: string[]): SVGSVGElement {
  const svg = doc.createElementNS(SVG_NS, "svg");
  svg.setAttribute("width", "16");
  svg.setAttribute("height", "16");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.9");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("class", "safety-icon");
  for (const d of paths) {
    const p = doc.createElementNS(SVG_NS, "path");
    p.setAttribute("d", d);
    svg.appendChild(p);
  }
  return svg;
}

const SAFETY_ICONS: Record<SafetyRowCopy["id"], string[]> = {
  isolated: ["M4 5h16v14H4z", "M4 9h16", "M9 9v10"],
  passwords: ["M7 11V7a5 5 0 0 1 10 0v4", "M5 11h14v9H5z"],
  injection: ["M12 3l7 4v5c0 4.5-3 7.8-7 9-4-1.2-7-4.5-7-9V7l7-4z", "M9 12l2 2 4-4"],
};

function getAgentHeadline(status: AgentSpaceStatus["status"], copy: SidebarStrings): string {
  switch (status) {
    case "running":
      return copy.heroRunning;
    case "waiting_for_human":
      return copy.heroWaiting;
    case "paused":
      return copy.heroPaused;
    case "idle":
      return copy.heroIdle;
  }
}

function createInitialState(): SidebarState {
  return {
    recording: false,
    picking: false,
    tabId: null,
    hostConnected: false,
    draft: createEmptyDraft(),
    preview: null,
    warnings: [],
    savedRecipes: [],
    locale: DEFAULT_LOCALE,
    config: UserConfigSchema.parse({}),
  };
}

export function mountSidebar(root: HTMLElement, transport: SidebarTransport): { destroy(): void } {
  const doc = root.ownerDocument;
  const el = <K extends keyof HTMLElementTagNameMap>(
    tag: K,
    attrs?: Record<string, string | boolean | undefined>,
    text?: string,
  ): HTMLElementTagNameMap[K] => createEl(doc, tag, attrs, text);

  let destroyed = false;
  let activeTab: TabId = "agent";
  let state: SidebarState = createInitialState();
  let connectionState: ConnectionState | undefined;
  let status: StatusBanner = { kind: "idle", messages: [] };
  let waitForDraft = "";
  let pendingFieldRows: PendingFieldRow[] = [];
  let lastFieldsSignature = serializeFields(state.draft.extract?.fields);

  const setStatus = (kind: StatusBanner["kind"], messages: string[]) => {
    status = { kind, messages };
  };

  const applyState = (next: SidebarState) => {
    const nextSig = serializeFields(next.draft.extract?.fields);
    if (!next.draft.extract || nextSig !== lastFieldsSignature) {
      pendingFieldRows = [];
      lastFieldsSignature = nextSig;
    }
    state = next;
  };

  const dispatchCommand = async (
    command: SidebarCommand,
    options: { reportErrors?: boolean; onSuccess?: (res: Extract<SidebarResponse, { ok: true }>) => void } = {},
  ): Promise<SidebarResponse | undefined> => {
    const { reportErrors = true, onSuccess } = options;
    try {
      const res = await transport.send(command);
      if (destroyed) return undefined;
      applyState(res.state);
      if (res.ok) {
        onSuccess?.(res);
      } else if (reportErrors) {
        const msgs = res.errors && res.errors.length > 0 ? res.errors : [res.error];
        setStatus("error", msgs);
      }
      render();
      return res;
    } catch (err) {
      if (destroyed) return undefined;
      if (reportErrors) {
        const msg = err instanceof Error ? err.message : String(err);
        setStatus("error", [msg]);
        render();
      }
      return undefined;
    }
  };

  const updateDraft = (nextDraft: RecipeDraft) => {
    // Update local state immediately so rapid sequential edits never drop each other.
    state = { ...state, draft: nextDraft };
    lastFieldsSignature = serializeFields(nextDraft.extract?.fields);
    void dispatchCommand({ kind: "update_draft", draft: nextDraft });
  };

  const commitExtractRows = (rows: PendingFieldRow[]) => {
    if (!state.draft.extract) return;
    const nextFields: Record<string, string> = {};
    const nextPending: PendingFieldRow[] = [];
    for (const row of rows) {
      const k = row.key.trim();
      const s = row.selector.trim();
      if (k && s) {
        nextFields[k] = s;
      } else {
        nextPending.push({ key: row.key, selector: row.selector });
      }
    }
    pendingFieldRows = nextPending;
    const baseExtract: RecipeExtract = {
      target: state.draft.extract.target,
      many: state.draft.extract.many,
    };
    const nextExtract: RecipeExtract =
      Object.keys(nextFields).length > 0 ? { ...baseExtract, fields: nextFields } : baseExtract;
    lastFieldsSignature = serializeFields(nextExtract.fields);
    updateDraft({ ...state.draft, extract: nextExtract });
  };

  const currentCopy = (): SidebarStrings => getStrings(normalizeLocale(state.locale)).sidebar;

  const currentConfig = (): UserConfig =>
    state.config ?? UserConfigSchema.parse({ locale: normalizeLocale(state.locale) });

  const renderHeader = (): HTMLElement => {
    const locale = normalizeLocale(state.locale);
    const copy = currentCopy();
    const header = el("header", { class: "sidebar-header" });
    const titleRow = el("div", { class: "header-top" });
    const headerControls = el("div", { class: "header-controls" });

    const localeSwitch = el("div", {
      class: "locale-switch",
      "data-role": "locale-switch",
      role: "group",
      "aria-label": copy.language,
    });
    for (const code of ["en", "es"] as const) {
      const active = locale === code;
      const btn = el(
        "button",
        {
          type: "button",
          class: `locale-btn ${active ? "locale-btn--active" : ""}`,
          "data-action": "set-locale",
          "data-locale": code,
          "aria-pressed": String(active),
        },
        code.toUpperCase(),
      );
      btn.addEventListener("click", () => {
        if (normalizeLocale(state.locale) === code) return;
        state = { ...state, locale: code, config: { ...currentConfig(), locale: code } };
        render();
        void dispatchCommand({ kind: "set_locale", locale: code });
      });
      localeSwitch.append(btn);
    }

    const hostBadge = el("span", {
      class: `conn-badge ${state.hostConnected ? "conn-badge--ok" : "conn-badge--offline"}`,
      "data-role": "host-badge",
    });
    hostBadge.append(
      el("span", { class: "conn-dot", "aria-hidden": "true" }),
      el("span", undefined, state.hostConnected ? copy.connected : copy.hostOffline),
    );

    headerControls.append(localeSwitch, hostBadge);
    titleRow.append(el("h1", { class: "brand-title" }, "TabPilot"), headerControls);

    const tabs = el("nav", { class: "tabs", role: "tablist", "aria-label": copy.sidebarSectionsAria });

    const makeTab = (id: TabId, label: string) => {
      const selected = activeTab === id || (id === "recipes" && activeTab === "editor");
      const btn = el(
        "button",
        {
          type: "button",
          role: "tab",
          class: `tab ${selected ? "tab--active" : ""}`,
          "data-tab": id,
          "aria-selected": String(selected),
        },
        label,
      );
      btn.addEventListener("click", () => {
        activeTab = id;
        render();
      });
      return btn;
    };

    const toolsLabel = copy.tabToolsCount(state.savedRecipes.length);
    tabs.append(makeTab("agent", copy.tabAgent), makeTab("recipes", toolsLabel));

    header.append(titleRow, tabs);
    return header;
  };

  const renderStatus = (): HTMLElement => {
    const box = el("div", {
      class: `status-bar status-bar--${status.kind}`,
      "data-role": "status",
      role: "status",
      "aria-live": "polite",
      hidden: status.messages.length === 0,
    });
    if (status.messages.length === 1) {
      box.textContent = status.messages[0]!;
    } else if (status.messages.length > 1) {
      const list = el("ul", { class: "status-list" });
      for (const msg of status.messages) {
        list.append(el("li", undefined, msg));
      }
      box.append(list);
    }
    return box;
  };

  const renderWarnings = (): HTMLElement => {
    const list = el("ul", {
      class: "warnings-list",
      "data-role": "warnings",
      hidden: state.warnings.length === 0,
    });
    for (const warning of state.warnings) {
      list.append(el("li", { class: "warning-item" }, warning));
    }
    return list;
  };

  const getAgentStatus = (): AgentSpaceStatus =>
    state.agentStatus ?? { status: "idle" as const, tabCount: 0, activeTabId: null };

  const renderAgentActions = (agent: AgentSpaceStatus, compact = false): HTMLElement | null => {
    const copy = currentCopy();
    const showPause = agent.status === "running";
    const showResume = agent.status === "waiting_for_human";
    const showClose = agent.tabCount > 0;
    if (!showPause && !showResume && !showClose) return null;

    const actions = el("div", { class: compact ? "btn-row btn-row--compact" : "btn-row" });

    if (showPause) {
      const pauseBtn = el(
        "button",
        {
          type: "button",
          class: `btn ${compact ? "btn--xs" : "btn--sm"} btn--danger`,
          "data-action": "agent-pause",
        },
        copy.pause,
      );
      pauseBtn.addEventListener("click", () => {
        void dispatchCommand({ kind: "agent_pause" });
      });
      actions.append(pauseBtn);
    }

    if (showResume) {
      const resumeBtn = el(
        "button",
        {
          type: "button",
          class: `btn ${compact ? "btn--xs" : "btn--sm"} btn--primary`,
          "data-action": "agent-resume",
        },
        copy.continueBtn,
      );
      resumeBtn.addEventListener("click", () => {
        void dispatchCommand({ kind: "agent_resume" });
      });
      actions.append(resumeBtn);
    }

    if (showClose) {
      const releaseBtn = el(
        "button",
        {
          type: "button",
          class: `btn ${compact ? "btn--xs" : "btn--sm"} btn--secondary`,
          "data-action": "agent-release-space",
        },
        copy.releaseControl,
      );
      releaseBtn.addEventListener("click", () => {
        void dispatchCommand({ kind: "agent_release_space" });
      });
      actions.append(releaseBtn);

      const closeBtn = el(
        "button",
        {
          type: "button",
          class: `btn ${compact ? "btn--xs" : "btn--sm"} btn--ghost`,
          "data-action": "agent-close-space",
        },
        copy.closeSpace,
      );
      closeBtn.addEventListener("click", () => {
        void dispatchCommand({ kind: "agent_close_space" });
      });
      actions.append(closeBtn);
    }

    return actions;
  };

  const renderAgentHero = (): HTMLElement => {
    const copy = currentCopy();
    const agent = getAgentStatus();
    const hero = el("section", {
      class: `agent-hero agent-hero--${agent.status}`,
      "data-role": "agent-bar",
      "data-agent-state": agent.status,
    });

    const headlineRow = el("div", { class: "agent-hero-head" });
    headlineRow.append(
      el("span", { class: `agent-dot agent-dot--${agent.status}`, "aria-hidden": "true" }),
      el("h2", { class: "agent-hero-title", "data-role": "agent-status" }, getAgentHeadline(agent.status, copy)),
    );
    hero.append(headlineRow);

    if (agent.detail) {
      hero.append(
        el(
          "p",
          {
            class: `agent-hero-detail ${agent.status === "waiting_for_human" ? "agent-hero-detail--warn" : ""}`,
            "data-role": "agent-detail",
          },
          agent.detail,
        ),
      );
      hero.append(el("p", { class: "agent-hero-meta", "data-role": "agent-tabs" }, copy.agentTabCount(agent.tabCount)));
    } else {
      hero.append(
        el("p", { class: "agent-hero-subtitle", "data-role": "agent-tabs" }, copy.agentTabCount(agent.tabCount)),
      );
    }

    const actions = renderAgentActions(agent, false);
    if (actions) hero.append(actions);

    return hero;
  };

  const renderCompactAgentStrip = (): HTMLElement | null => {
    const copy = currentCopy();
    const agent = getAgentStatus();
    if (agent.status === "idle") return null;

    const strip = el("section", {
      class: `agent-strip agent-strip--${agent.status}`,
      "data-role": "agent-bar",
      "data-agent-state": agent.status,
    });

    const info = el("div", { class: "agent-strip-info" });
    info.append(
      el("span", { class: `agent-dot agent-dot--${agent.status}`, "aria-hidden": "true" }),
      el("span", { class: "agent-strip-title", "data-role": "agent-status" }, getAgentHeadline(agent.status, copy)),
    );
    if (agent.detail) {
      info.append(el("span", { class: "agent-strip-detail", "data-role": "agent-detail" }, agent.detail));
    }
    strip.append(info);

    const actions = renderAgentActions(agent, true);
    if (actions) strip.append(actions);

    return strip;
  };

  const renderSettingsSection = (): HTMLElement => {
    const copy = currentCopy();
    const cfg = currentConfig();
    const section = el("section", { class: "settings-section", "data-role": "settings" });
    section.append(el("h3", { class: "section-title" }, copy.settingsTitle));

    const list = el("div", { class: "settings-list" });
    const rows: Array<{
      key: "keepTabsOpen" | "pauseOnBrowserPrompts" | "showVisualOverlay" | "autoLearnRecipes";
      label: string;
      hint: string;
      checked: boolean;
    }> = [
      {
        key: "keepTabsOpen",
        label: copy.settingKeepTabsOpen,
        hint: copy.settingKeepTabsOpenHint,
        checked: cfg.keepTabsOpen,
      },
      {
        key: "pauseOnBrowserPrompts",
        label: copy.settingPausePrompts,
        hint: copy.settingPausePromptsHint,
        checked: cfg.pauseOnBrowserPrompts,
      },
      {
        key: "showVisualOverlay",
        label: copy.settingVisualOverlay,
        hint: copy.settingVisualOverlayHint,
        checked: cfg.showVisualOverlay,
      },
      {
        key: "autoLearnRecipes",
        label: copy.settingAutoLearn,
        hint: copy.settingAutoLearnHint,
        checked: cfg.autoLearnRecipes,
      },
    ];

    for (const row of rows) {
      const label = el("label", { class: "setting-row" });
      const checkbox = el("input", {
        type: "checkbox",
        class: "setting-checkbox",
        "data-setting": row.key,
        "data-focus-key": `setting:${row.key}`,
      });
      checkbox.checked = row.checked;
      checkbox.addEventListener("change", () => {
        const nextChecked = checkbox.checked;
        const nextCfg: UserConfig = { ...currentConfig(), [row.key]: nextChecked };
        state = { ...state, config: nextCfg };
        render();
        void dispatchCommand({ kind: "set_config", patch: { [row.key]: nextChecked } });
      });

      const textWrap = el("span", { class: "setting-copy" });
      textWrap.append(
        el("strong", { class: "setting-title" }, row.label),
        el("span", { class: "setting-desc" }, row.hint),
      );
      label.append(checkbox, textWrap);
      list.append(label);
    }

    section.append(list);
    return section;
  };

  /** Applies the result of a Connect / Disconnect press; a failed call keeps the last known state. */
  const runConnectionAction = (action: "connect" | "disconnect") => {
    const connection = transport.connection;
    if (!connection) return;
    void connection[action]()
      .then((next) => {
        if (destroyed) return;
        connectionState = next;
        render();
      })
      .catch(() => {});
  };

  /** The Connect / Disconnect control: what the link to the agent really is, and why it is not up. */
  const renderConnectionPanel = (): HTMLElement | null => {
    if (!transport.connection || !connectionState) return null;
    const copy = currentCopy();
    const current = connectionState;
    const panel = el("section", {
      class: `connection-card connection-card--${current.status}`,
      "data-role": "connection",
      "data-connection-state": current.status,
      "aria-label": copy.connectionTitle,
    });
    const head = el("div", { class: "connection-head" });
    head.append(el("span", { class: `conn-dot connection-dot connection-dot--${current.status}`, "aria-hidden": "true" }));
    const headline =
      current.status === "connected"
        ? copy.connectionConnected
        : current.status === "disconnected"
          ? copy.connectionDisconnected
          : copy.connectionUnavailable;
    head.append(el("strong", { class: "connection-status", "data-role": "connection-status" }, headline));
    panel.append(head);

    // textContent only: the cause comes from the browser or the host and is never trusted as markup.
    let detail: string | undefined;
    if (current.status === "disconnected") detail = copy.connectionDisconnectedHint;
    else if (current.status === "unavailable") {
      detail = copy.connectionCause(current.cause);
      if (current.retryInMs !== undefined) detail += ` · ${copy.connectionRetryIn(current.retryInMs)}`;
    }
    if (detail) panel.append(el("p", { class: "connection-detail", "data-role": "connection-detail" }, detail));

    const action: "connect" | "disconnect" = current.status === "connected" ? "disconnect" : "connect";
    const label =
      current.status === "connected"
        ? copy.connectionDisconnectBtn
        : current.status === "disconnected"
          ? copy.connectionConnectBtn
          : copy.connectionRetryBtn;
    const button = el(
      "button",
      {
        type: "button",
        class: `btn btn--sm ${action === "disconnect" ? "btn--secondary" : "btn--primary"}`,
        "data-action": `connection-${action}`,
      },
      label,
    );
    button.addEventListener("click", () => runConnectionAction(action));
    panel.append(button);
    return panel;
  };

  const renderAgentTab = (): HTMLElement => {
    const copy = currentCopy();
    const wrap = el("div", { class: "agent-view" });
    wrap.append(renderAgentHero());
    const connectionPanel = renderConnectionPanel();
    if (connectionPanel) wrap.append(connectionPanel);
    wrap.append(renderSettingsSection());

    // Compact Safety & Transparency summary (flat scannable rows, no nested cards)
    const safetySection = el("section", { class: "transparency-section" });
    safetySection.append(el("h3", { class: "section-title" }, copy.safetyTitle));

    const safetyList = el("ul", { class: "safety-list" });
    for (const row of copy.safetyRows) {
      const item = el("li", { class: "safety-row" });
      const iconWrap = el("span", { class: "safety-icon-wrap", "aria-hidden": "true" });
      iconWrap.append(createSvgIcon(doc, SAFETY_ICONS[row.id]));
      const rowCopy = el("div", { class: "safety-copy" });
      rowCopy.append(
        el("strong", { class: "safety-title" }, row.title),
        el("span", { class: "safety-desc" }, row.desc),
      );
      item.append(iconWrap, rowCopy);
      safetyList.append(item);
    }

    safetySection.append(safetyList);
    wrap.append(safetySection);

    // Compiled Tools shortcut
    const count = state.savedRecipes.length;
    const shortcut = el("section", { class: "tools-shortcut" });
    const shortcutText = el("span", { class: "tools-shortcut-text" }, copy.toolsShortcut(count));
    const openToolsBtn = el(
      "button",
      {
        type: "button",
        class: "btn btn--sm btn--secondary",
        "data-action": "open-tools",
      },
      copy.openTools,
    );
    openToolsBtn.addEventListener("click", () => {
      activeTab = "recipes";
      render();
    });
    shortcut.append(shortcutText, openToolsBtn);
    wrap.append(shortcut);

    return wrap;
  };

  const renderRecorderBar = (): HTMLElement => {
    const copy = currentCopy();
    const bar = el("section", { class: "card recorder-bar" });
    const actions = el("div", { class: "btn-row" });

    const toggleBtn = el(
      "button",
      {
        type: "button",
        class: `btn ${state.recording ? "btn--danger" : "btn--primary"}`,
        "data-action": "toggle-record",
      },
      state.recording ? copy.stopRecording : copy.record,
    );
    toggleBtn.addEventListener("click", () => {
      setStatus("idle", []);
      void dispatchCommand({ kind: state.recording ? "stop_recording" : "start_recording" });
    });

    const resetBtn = el(
      "button",
      {
        type: "button",
        class: "btn btn--ghost",
        "data-action": "reset-draft",
      },
      copy.reset,
    );
    resetBtn.addEventListener("click", () => {
      setStatus("idle", []);
      pendingFieldRows = [];
      waitForDraft = "";
      void dispatchCommand({ kind: "reset_draft" });
    });

    actions.append(toggleBtn, resetBtn);

    const meta = el("div", { class: "domain-row" });
    meta.append(
      el("span", { class: "muted-label" }, copy.domainLabel),
      el(
        "span",
        {
          class: `badge ${state.draft.domain ? "badge--neutral" : "badge--muted"}`,
          "data-role": "domain-badge",
        },
        state.draft.domain || copy.notSet,
      ),
    );

    bar.append(actions, meta);
    return bar;
  };

  const renderMetadata = (): HTMLElement => {
    const copy = currentCopy();
    const section = el("section", { class: "card" });
    section.append(el("h2", { class: "section-title" }, copy.recipeDetails));

    const addField = (labelText: string, control: HTMLElement, hint?: string) => {
      const wrap = el("label", { class: "field" });
      wrap.append(el("span", { class: "field-label" }, labelText), control);
      if (hint) wrap.append(el("span", { class: "field-hint" }, hint));
      section.append(wrap);
    };

    const nameInput = el("input", {
      type: "text",
      name: "name",
      class: "input",
      placeholder: copy.toolNamePlaceholder,
      "data-focus-key": "meta:name",
    });
    nameInput.value = state.draft.name;
    nameInput.addEventListener("change", () => {
      updateDraft({ ...state.draft, name: nameInput.value });
    });
    addField(copy.toolName, nameInput);

    const descInput = el("input", {
      type: "text",
      name: "description",
      class: "input",
      placeholder: copy.descriptionPlaceholder,
      "data-focus-key": "meta:description",
    });
    descInput.value = state.draft.description;
    descInput.addEventListener("change", () => {
      updateDraft({ ...state.draft, description: descInput.value });
    });
    addField(copy.description, descInput);

    const domainInput = el("input", {
      type: "text",
      name: "domain",
      class: "input",
      placeholder: "example.com",
      "data-focus-key": "meta:domain",
    });
    domainInput.value = state.draft.domain;
    domainInput.addEventListener("change", () => {
      updateDraft({ ...state.draft, domain: domainInput.value.trim().toLowerCase() });
    });
    addField(copy.domain, domainInput);

    const effectsSelect = el("select", {
      name: "effects",
      class: "select",
      "data-focus-key": "meta:effects",
    });
    const readOnlyOpt = el("option", { value: "read-only" }, "read-only");
    const sideEffectsOpt = el("option", { value: "side-effects" }, "side-effects");
    effectsSelect.append(readOnlyOpt, sideEffectsOpt);
    effectsSelect.value = state.draft.effects;
    effectsSelect.addEventListener("change", () => {
      const val: Effects = effectsSelect.value === "side-effects" ? "side-effects" : "read-only";
      updateDraft({ ...state.draft, effects: val });
    });
    addField(copy.effects, effectsSelect, copy.effectsHint);

    return section;
  };

  const renderSteps = (): HTMLElement => {
    const copy = currentCopy();
    const section = el("section", { class: "card" });
    section.append(el("h2", { class: "section-title" }, copy.stepsTitle(state.draft.steps.length)));

    if (state.draft.steps.length === 0) {
      section.append(el("p", { class: "empty-hint" }, copy.emptyStepsHint));
    } else {
      const list = el("ol", { class: "item-list", "data-role": "steps" });
      state.draft.steps.forEach((step, index) => {
        const item = el("li", { class: "step-item", "data-step-index": String(index) });
        const top = el("div", { class: "step-header" });
        const { summary, tooltip } = summarizeStepTarget(step);

        top.append(
          el("span", { class: "step-index" }, `#${index + 1}`),
          el("span", { class: "op-badge" }, step.op),
          el("span", { class: "step-locator", title: tooltip }, summary),
        );

        const removeBtn = el(
          "button",
          {
            type: "button",
            class: "btn btn--icon",
            "data-action": "remove-step",
            "data-index": String(index),
            "aria-label": `${copy.removeStep} ${index + 1}`,
            title: copy.removeStep,
          },
          "×",
        );
        removeBtn.addEventListener("click", () => {
          updateDraft(removeStep(state.draft, index));
        });
        top.append(removeBtn);
        item.append(top);

        if (step.op === "goto" || step.op === "fill" || step.op === "select") {
          const controls = el("div", { class: "step-controls" });
          const valInput = el("input", {
            type: "text",
            class: "input input--sm",
            "data-step-value": String(index),
            "data-focus-key": `step:${index}:value`,
            "aria-label": `Step ${index + 1} value`,
          });
          valInput.value = step.op === "goto" ? step.url : step.value;
          valInput.addEventListener("change", () => {
            const nextSteps = state.draft.steps.map((s, i) => {
              if (i !== index) return s;
              if (s.op === "goto") return { ...s, url: valInput.value };
              if (s.op === "fill" || s.op === "select") return { ...s, value: valInput.value };
              return s;
            });
            updateDraft({ ...state.draft, steps: nextSteps });
          });
          controls.append(valInput);

          if (step.op === "fill" || step.op === "select") {
            const isParam = SINGLE_PLACEHOLDER.test(step.value);
            const paramBtn = el(
              "button",
              {
                type: "button",
                class: `btn btn--sm ${isParam ? "btn--active" : "btn--secondary"}`,
                "data-action": "param-step",
                "data-index": String(index),
                "aria-pressed": String(isParam),
              },
              isParam ? copy.useLiteral : copy.makeParam,
            );
            paramBtn.addEventListener("click", () => {
              if (isParam) {
                updateDraft(unparameterizeStep(state.draft, index));
              } else {
                const suggested = suggestParamName(step, state.draft.params);
                const res = parameterizeStep(state.draft, index, suggested);
                if (res.ok) {
                  setStatus("idle", []);
                  updateDraft(res.draft);
                } else {
                  setStatus("error", [res.error]);
                  render();
                }
              }
            });
            controls.append(paramBtn);
          }

          item.append(controls);
        }

        list.append(item);
      });
      section.append(list);
    }

    const waitRow = el("div", { class: "inline-add" });
    const waitInput = el("input", {
      type: "text",
      class: "input input--sm",
      placeholder: copy.waitForPlaceholder,
      "data-role": "waitfor-selector",
      "data-focus-key": "waitfor:selector",
      "aria-label": copy.waitForPlaceholder,
    });
    waitInput.value = waitForDraft;
    waitInput.addEventListener("input", () => {
      waitForDraft = waitInput.value;
    });

    const addWaitFor = () => {
      const css = waitInput.value.trim();
      if (!css) return;
      waitForDraft = "";
      updateDraft(addWaitForStep(state.draft, { locators: [{ css }] }));
    };

    waitInput.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        addWaitFor();
      }
    });

    const waitBtn = el(
      "button",
      {
        type: "button",
        class: "btn btn--sm btn--secondary",
        "data-action": "add-waitfor",
      },
      copy.addWaitFor,
    );
    waitBtn.addEventListener("click", addWaitFor);

    waitRow.append(waitInput, waitBtn);
    section.append(waitRow);
    return section;
  };

  const renderParams = (): HTMLElement => {
    const copy = currentCopy();
    const entries = Object.entries(state.draft.params);
    const section = el("section", { class: "card" });
    section.append(el("h2", { class: "section-title" }, copy.paramsTitle(entries.length)));

    if (entries.length === 0) {
      section.append(el("p", { class: "empty-hint" }, copy.emptyParamsHint));
      return section;
    }

    const list = el("ul", { class: "item-list", "data-role": "params" });
    for (const [name, param] of entries) {
      const item = el("li", { class: "param-item", "data-param-name": name });
      const top = el("div", { class: "param-header" });
      top.append(el("code", { class: "param-name" }, `{${name}}`));

      const typeSelect = el("select", {
        class: "select select--sm",
        "data-param-field": "type",
        "data-param-name": name,
        "data-focus-key": `param:${name}:type`,
        "aria-label": `Type for parameter ${name}`,
      });
      for (const t of ["string", "number", "boolean"] as const) {
        typeSelect.append(el("option", { value: t }, t));
      }
      typeSelect.value = param.type;
      typeSelect.addEventListener("change", () => {
        const nextType = typeSelect.value as Param["type"];
        const res = setParam(state.draft, name, coerceParamType(param, nextType));
        if (res.ok) updateDraft(res.draft);
      });

      const removeBtn = el(
        "button",
        {
          type: "button",
          class: "btn btn--icon",
          "data-action": "remove-param",
          "data-param-name": name,
          "aria-label": `${copy.removeParam} ${name}`,
          title: copy.removeParam,
        },
        "×",
      );
      removeBtn.addEventListener("click", () => {
        updateDraft(removeParam(state.draft, name));
      });

      top.append(typeSelect, removeBtn);
      item.append(top);

      const descInput = el("input", {
        type: "text",
        class: "input input--sm",
        placeholder: copy.paramDescPlaceholder,
        "data-param-field": "description",
        "data-param-name": name,
        "data-focus-key": `param:${name}:description`,
        "aria-label": `Description for parameter ${name}`,
      });
      descInput.value = param.description ?? "";
      descInput.addEventListener("change", () => {
        const raw = descInput.value.trim();
        const nextParam: Param = { ...param };
        if (raw) nextParam.description = raw;
        else delete nextParam.description;
        const res = setParam(state.draft, name, nextParam);
        if (res.ok) updateDraft(res.draft);
      });
      item.append(descInput);

      if (param.type === "string") {
        const formatInput = el("input", {
          type: "text",
          class: "input input--sm",
          placeholder: copy.paramFormatPlaceholder,
          "data-param-field": "format",
          "data-param-name": name,
          "data-focus-key": `param:${name}:format`,
          "aria-label": `Format for parameter ${name}`,
        });
        formatInput.value = param.format ?? "";
        formatInput.addEventListener("change", () => {
          const raw = formatInput.value.trim();
          const nextParam: Extract<Param, { type: "string" }> = { ...param };
          if (raw) nextParam.format = raw;
          else delete nextParam.format;
          const res = setParam(state.draft, name, nextParam);
          if (res.ok) updateDraft(res.draft);
        });
        item.append(formatInput);
      }

      if (param.type === "string" || param.type === "number") {
        const enumInput = el("input", {
          type: "text",
          class: "input input--sm",
          placeholder: copy.paramEnumPlaceholder,
          "data-param-field": "enum",
          "data-param-name": name,
          "data-focus-key": `param:${name}:enum`,
          "aria-label": `Enum values for parameter ${name}`,
        });
        enumInput.value = param.enum ? param.enum.join(", ") : "";
        enumInput.addEventListener("change", () => {
          const parts = enumInput.value
            .split(",")
            .map((part) => part.trim())
            .filter((part) => part.length > 0);
          if (param.type === "string") {
            const nextParam: Extract<Param, { type: "string" }> = { ...param };
            if (parts.length > 0) nextParam.enum = parts;
            else delete nextParam.enum;
            const res = setParam(state.draft, name, nextParam);
            if (res.ok) {
              setStatus("idle", []);
              updateDraft(res.draft);
            }
          } else {
            const nums = parts.map(Number);
            if (nums.some((n) => !Number.isFinite(n))) {
              setStatus("error", [`Enum values for numeric parameter "${name}" must be valid numbers.`]);
              render();
              return;
            }
            const nextParam: Extract<Param, { type: "number" }> = { ...param };
            if (nums.length > 0) nextParam.enum = nums;
            else delete nextParam.enum;
            const res = setParam(state.draft, name, nextParam);
            if (res.ok) {
              setStatus("idle", []);
              updateDraft(res.draft);
            }
          }
        });
        item.append(enumInput);
      }

      list.append(item);
    }

    section.append(list);
    return section;
  };

  const renderExtract = (): HTMLElement => {
    const copy = currentCopy();
    const section = el("section", { class: "card" });
    section.append(el("h2", { class: "section-title" }, copy.extractTitle));

    const actions = el("div", { class: "btn-row" });
    const pickBtn = el(
      "button",
      {
        type: "button",
        class: `btn btn--sm ${state.picking ? "btn--danger" : "btn--secondary"}`,
        "data-action": "toggle-pick",
      },
      state.picking ? copy.cancelPicking : copy.pickResult,
    );
    pickBtn.addEventListener("click", () => {
      setStatus("idle", []);
      void dispatchCommand({ kind: state.picking ? "stop_picker" : "start_picker" });
    });

    const previewBtn = el(
      "button",
      {
        type: "button",
        class: "btn btn--sm btn--ghost",
        "data-action": "preview-extract",
        disabled: !state.draft.extract,
      },
      copy.preview,
    );
    previewBtn.addEventListener("click", () => {
      setStatus("idle", []);
      void dispatchCommand({ kind: "preview_extract" });
    });
    actions.append(pickBtn, previewBtn);
    section.append(actions);

    const targetWrap = el("label", { class: "field" });
    targetWrap.append(el("span", { class: "field-label" }, copy.targetCssSelector));
    const targetInput = el("input", {
      type: "text",
      name: "extract-target",
      class: "input input--sm",
      placeholder: "e.g. .results .flight",
      "data-extract-field": "target",
      "data-focus-key": "extract:target",
    });
    targetInput.value = getExtractCss(state.draft.extract);
    targetInput.addEventListener("change", () => {
      const css = targetInput.value.trim();
      if (!css) {
        pendingFieldRows = [];
        updateDraft({ ...state.draft, extract: null });
        return;
      }
      const prev = state.draft.extract;
      const nextTarget = prev?.target.context
        ? { locators: [{ css }], context: prev.target.context }
        : { locators: [{ css }] };
      const nextExtract: RecipeExtract = {
        target: nextTarget,
        many: prev?.many ?? false,
        ...(prev?.fields ? { fields: prev.fields } : {}),
      };
      updateDraft({ ...state.draft, extract: nextExtract });
    });
    targetWrap.append(targetInput);
    section.append(targetWrap);

    const manyLabel = el("label", { class: "checkbox-row" });
    const manyInput = el("input", {
      type: "checkbox",
      name: "extract-many",
      "data-extract-field": "many",
      "data-focus-key": "extract:many",
      disabled: !state.draft.extract,
    });
    manyInput.checked = Boolean(state.draft.extract?.many);
    manyInput.addEventListener("change", () => {
      if (!state.draft.extract) return;
      updateDraft({
        ...state.draft,
        extract: { ...state.draft.extract, many: manyInput.checked },
      });
    });
    manyLabel.append(manyInput, el("span", undefined, copy.extractMany));
    section.append(manyLabel);

    const fieldsHeader = el("div", { class: "sub-header" });
    fieldsHeader.append(el("span", { class: "field-label" }, copy.fieldsLabel));
    const addFieldBtn = el(
      "button",
      {
        type: "button",
        class: "btn btn--xs btn--ghost",
        "data-action": "add-extract-field",
        disabled: !state.draft.extract,
      },
      copy.addField,
    );
    addFieldBtn.addEventListener("click", () => {
      if (!state.draft.extract) return;
      pendingFieldRows = [...pendingFieldRows, { key: "", selector: "" }];
      render();
    });
    fieldsHeader.append(addFieldBtn);
    section.append(fieldsHeader);

    const committedRows: PendingFieldRow[] = Object.entries(state.draft.extract?.fields ?? {}).map(
      ([key, selector]) => ({ key, selector }),
    );
    const allRows = [...committedRows, ...pendingFieldRows];

    if (allRows.length > 0) {
      const fieldsList = el("div", { class: "fields-list", "data-role": "extract-fields" });
      allRows.forEach((row, rowIndex) => {
        const rowEl = el("div", { class: "extract-field-row", "data-row-index": String(rowIndex) });
        const keyInput = el("input", {
          type: "text",
          class: "input input--sm",
          placeholder: "field",
          "data-extract-field-part": "key",
          "data-row-index": String(rowIndex),
          "data-focus-key": `extract:field:${rowIndex}:key`,
          "aria-label": `Extract field ${rowIndex + 1} name`,
        });
        keyInput.value = row.key;

        const selectorInput = el("input", {
          type: "text",
          class: "input input--sm",
          placeholder: ".css",
          "data-extract-field-part": "selector",
          "data-row-index": String(rowIndex),
          "data-focus-key": `extract:field:${rowIndex}:selector`,
          "aria-label": `Extract field ${rowIndex + 1} CSS selector`,
        });
        selectorInput.value = row.selector;

        const onRowChange = () => {
          const updated = allRows.map((entry, idx) =>
            idx === rowIndex ? { key: keyInput.value, selector: selectorInput.value } : entry,
          );
          commitExtractRows(updated);
        };
        keyInput.addEventListener("change", onRowChange);
        selectorInput.addEventListener("change", onRowChange);

        const removeBtn = el(
          "button",
          {
            type: "button",
            class: "btn btn--icon",
            "data-action": "remove-extract-field",
            "data-row-index": String(rowIndex),
            "aria-label": `${copy.removeField} ${rowIndex + 1}`,
            title: copy.removeField,
          },
          "×",
        );
        removeBtn.addEventListener("click", () => {
          const remaining = allRows.filter((_, idx) => idx !== rowIndex);
          commitExtractRows(remaining);
        });

        rowEl.append(keyInput, selectorInput, removeBtn);
        fieldsList.append(rowEl);
      });
      section.append(fieldsList);
    }

    const previewText =
      state.preview !== null && state.preview !== undefined
        ? JSON.stringify(state.preview, null, 2)
        : copy.noPreview;
    const previewPre = el(
      "pre",
      {
        class: `preview-box ${state.preview === null || state.preview === undefined ? "preview-box--empty" : ""}`,
        "data-role": "preview",
      },
      previewText,
    );
    section.append(previewPre);
    return section;
  };

  const renderSaveFooter = (): HTMLElement => {
    const copy = currentCopy();
    const footer = el("footer", { class: "save-footer" });
    const saveBtn = el(
      "button",
      {
        type: "button",
        class: "btn btn--primary btn--full",
        "data-action": "save-recipe",
      },
      copy.saveRecipe,
    );
    saveBtn.addEventListener("click", () => {
      void dispatchCommand(
        { kind: "save_recipe" },
        {
          onSuccess: (res) => {
            const savedName = res.recipe?.name ?? state.draft.name;
            setStatus("success", [currentCopy().savedRecipe(savedName)]);
          },
        },
      );
    });
    footer.append(saveBtn);
    return footer;
  };

  const renderRecipesTab = (): HTMLElement => {
    const copy = currentCopy();
    const wrap = el("section", { class: "recipes-panel" });
    const toolbar = el("div", { class: "sub-header" });
    toolbar.append(el("h2", { class: "section-title" }, copy.savedToolsTitle));

    const refreshBtn = el(
      "button",
      {
        type: "button",
        class: "btn btn--sm btn--secondary",
        "data-action": "refresh-recipes",
      },
      copy.refresh,
    );
    refreshBtn.addEventListener("click", () => {
      setStatus("idle", []);
      void dispatchCommand({ kind: "list_recipes" });
    });
    toolbar.append(refreshBtn);
    wrap.append(toolbar);
    wrap.append(el("p", { class: "cache-hint" }, copy.autoPruneHint));

    if (state.savedRecipes.length === 0) {
      wrap.append(
        el(
          "p",
          { class: "empty-hint" },
          state.hostConnected ? copy.noSavedToolsConnected : copy.noSavedToolsOffline,
        ),
      );
    } else {
      const list = el("ul", { class: "item-list", "data-role": "recipes-list" });
      for (const recipe of state.savedRecipes) {
        const card = el("li", { class: "card recipe-card" });
        const top = el("div", { class: "recipe-card-header" });
        const isAuto = recipe.meta?.source === "auto";
        const isForm = recipe.effects === "side-effects";
        const badgeText = isAuto ? (isForm ? copy.badgeAutoForm : copy.badgeAutoQuery) : copy.badgeManual;
        const badgeClass = isAuto ? (isForm ? "badge--warn" : "badge--ok") : "badge--neutral";
        top.append(
          el("strong", { class: "recipe-name" }, recipe.name),
          el(
            "span",
            {
              class: `badge ${badgeClass}`,
              "data-role": "flow-source",
            },
            badgeText,
          ),
        );

        const usage = copy.flowUsage(recipe.meta?.useCount ?? 0);
        card.append(
          top,
          el("div", { class: "recipe-domain", "data-role": "flow-meta" }, `${recipe.domain} · ${usage}`),
          el("p", { class: "recipe-desc" }, recipe.description),
        );

        const actions = el("div", { class: "btn-row" });
        const deleteBtn = el(
          "button",
          {
            type: "button",
            class: "btn btn--sm btn--danger-ghost",
            "data-action": "delete-recipe",
            "data-name": recipe.name,
          },
          copy.delete,
        );
        deleteBtn.addEventListener("click", () => {
          void dispatchCommand(
            { kind: "delete_recipe", name: recipe.name },
            {
              onSuccess: () => {
                setStatus("success", [currentCopy().deletedRecipe(recipe.name)]);
              },
            },
          );
        });

        actions.append(deleteBtn);
        card.append(actions);
        list.append(card);
      }

      wrap.append(list);
    }

    const studioFooter = el("div", { class: "studio-disclosure" });
    const openStudioBtn = el(
      "button",
      {
        type: "button",
        class: "btn btn--xs btn--ghost",
        "data-action": "open-studio",
      },
      copy.advancedStudio,
    );
    openStudioBtn.addEventListener("click", () => {
      activeTab = "editor";
      render();
    });
    studioFooter.append(openStudioBtn);
    wrap.append(studioFooter);
    return wrap;
  };

  const render = () => {
    if (destroyed) return;

    // Preserve active focus across full DOM rebuilds so typing/tabbing stays smooth.
    const active = doc.activeElement;
    const win = doc.defaultView;
    const HtmlElementCtor = win?.HTMLElement ?? HTMLElement;
    const HtmlInputCtor = win?.HTMLInputElement ?? HTMLInputElement;
    let focusKey: string | undefined;
    let selStart: number | null = null;
    let selEnd: number | null = null;
    if (active instanceof HtmlElementCtor && root.contains(active) && active.dataset.focusKey) {
      focusKey = active.dataset.focusKey;
      if (active instanceof HtmlInputCtor && active.type === "text") {
        selStart = active.selectionStart;
        selEnd = active.selectionEnd;
      }
    }

    const shell = el("div", { class: "sidebar-shell" });
    shell.append(renderHeader());

    const main = el("main", { class: "sidebar-main" });
    main.append(renderStatus());

    if (activeTab === "agent") {
      main.append(renderAgentTab());
      shell.append(main);
    } else if (activeTab === "recipes") {
      const strip = renderCompactAgentStrip();
      if (strip) main.append(strip);
      main.append(renderRecipesTab());
      shell.append(main);
    } else {
      const strip = renderCompactAgentStrip();
      if (strip) main.append(strip);
      const backRow = el("div", { class: "sub-header" });
      const backBtn = el(
        "button",
        {
          type: "button",
          class: "btn btn--xs btn--ghost",
          "data-action": "back-to-flows",
        },
        currentCopy().backToFlows,
      );
      backBtn.addEventListener("click", () => {
        activeTab = "recipes";
        render();
      });
      backRow.append(backBtn);
      main.append(
        backRow,
        renderRecorderBar(),
        renderWarnings(),
        renderMetadata(),
        renderSteps(),
        renderParams(),
        renderExtract(),
      );
      shell.append(main, renderSaveFooter());
    }

    root.replaceChildren(shell);

    if (focusKey) {
      const target = Array.from(root.querySelectorAll<HTMLElement>("[data-focus-key]")).find(
        (node) => node.dataset.focusKey === focusKey,
      );
      if (target) {
        target.focus();
        if (target instanceof HtmlInputCtor && target.type === "text" && selStart !== null && selEnd !== null) {
          try {
            target.setSelectionRange(selStart, selEnd);
          } catch {
            // Selection restoration is unsupported on some input states.
          }
        }
      }
    }
  };

  const unsubscribe = transport.subscribe((nextState) => {
    if (destroyed) return;
    applyState(nextState);
    render();
  });

  const unsubscribeConnection = transport.connection?.subscribe((next) => {
    if (destroyed) return;
    connectionState = next;
    render();
  });
  void transport.connection
    ?.get()
    .then((next) => {
      // A state pushed meanwhile is newer than this answer.
      if (destroyed || connectionState) return;
      connectionState = next;
      render();
    })
    .catch(() => {});

  render();
  void dispatchCommand({ kind: "get_state" }, { reportErrors: false });
  void dispatchCommand({ kind: "list_recipes" }, { reportErrors: false });

  return {
    destroy() {
      destroyed = true;
      unsubscribe();
      unsubscribeConnection?.();
      root.replaceChildren();
    },
  };
}
