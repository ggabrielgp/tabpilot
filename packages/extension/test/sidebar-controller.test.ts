// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import type { Recipe } from "@tabpilot/shared";
import type { AgentSpaceStatus } from "../lib/agent-space.js";
import { createRecorderSession, type RecorderBrowserAdapter, type SidebarState } from "../lib/recorder-session.js";
import type { ConnectionState } from "../lib/native-bridge.js";
import { mountSidebar, type ConnectionTransport, type SidebarTransport } from "../lib/sidebar-controller.js";

function setupSidebar(
  initialRecipes: Recipe[] = [],
  options: { hostConnected?: boolean; initialAgentStatus?: AgentSpaceStatus; connection?: ConnectionTransport } = {},
) {
  const stored = [...initialRecipes];
  const listeners = new Set<(state: SidebarState) => void>();
  const hostConnected = options.hostConnected ?? true;
  let agentStatus: AgentSpaceStatus = options.initialAgentStatus ?? {
    status: "idle",
    tabCount: 0,
    activeTabId: null,
  };
  const agentActions: string[] = [];

  const browser: RecorderBrowserAdapter = {
    getActiveTab: async () => ({ id: 1, url: "http://localhost:8765/", title: "Flight Search" }),
    injectRecorder: async () => {},
    sendToTab: async (_tabId, message) => {
      if ((message as { action?: string }).action === "preview_extract") {
        return { ok: true, preview: [{ time: "08:15", price: "120 €" }] };
      }
      return { ok: true };
    },
    isHostConnected: () => hostConnected,
    saveRecipe: async (recipe) => {
      const idx = stored.findIndex((r) => r.name === recipe.name);
      if (idx >= 0) stored[idx] = recipe;
      else stored.push(recipe);
      return recipe;
    },
    listRecipes: async () => [...stored],
    deleteRecipe: async (name) => {
      const idx = stored.findIndex((r) => r.name === name);
      if (idx < 0) return false;
      stored.splice(idx, 1);
      return true;
    },
    getAgentStatus: () => ({ ...agentStatus }),
    pauseAgent: async () => {
      agentActions.push("pause");
      agentStatus = { ...agentStatus, status: "paused", detail: "Paused by user" };
    },
    resumeAgent: async () => {
      agentActions.push("resume");
      agentStatus = { ...agentStatus, status: "idle", detail: undefined };
    },
    closeAgentSpace: async () => {
      agentActions.push("close_space");
      agentStatus = { status: "idle", tabCount: 0, activeTabId: null };
    },
    onStateChange: (state) => {
      for (const listener of listeners) listener(state);
    },
  };

  const session = createRecorderSession(browser);
  const transport: SidebarTransport = {
    send: (command) => session.handleSidebarCommand(command),
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    ...(options.connection ? { connection: options.connection } : {}),
  };

  const root = document.createElement("div");
  document.body.innerHTML = "";
  document.body.appendChild(root);

  const controller = mountSidebar(root, transport);
  const setAgentStatus = (next: AgentSpaceStatus) => {
    agentStatus = next;
    session.onAgentStatusChange();
  };
  return { root, session, stored, controller, agentActions, setAgentStatus };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 10));

const openStudio = async (root: HTMLElement) => {
  root.querySelector<HTMLButtonElement>('[data-tab="recipes"]')!.click();
  await flush();
  root.querySelector<HTMLButtonElement>('[data-action="open-studio"]')!.click();
  await flush();
};

describe("sidebar-controller", () => {
  it("opens on the clean 2-tab Agent + Flows UI by default, hiding Advanced Studio until requested", async () => {
    const existing: Recipe = {
      version: 0,
      name: "saved_tool",
      description: "Saved demo tool",
      domain: "localhost",
      effects: "read-only",
      params: {},
      steps: [{ op: "goto", url: "http://localhost:8765/" }],
      extract: { target: { locators: [{ css: "h1" }] }, many: false },
      meta: { source: "auto", useCount: 3, failCount: 0 },
    };

    const { root, controller } = setupSidebar([existing]);
    await flush();

    // Header brand title and connection badge
    expect(root.querySelector(".brand-title")?.textContent).toBe("TabPilot");
    expect(root.querySelector('[data-role="host-badge"]')?.textContent).toBe("Connected");

    // 2-tab simplified segmented header: Agent (default) -> Flows (no Studio tab clutter)
    const tabs = Array.from(root.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
    expect(tabs.map((t) => t.getAttribute("data-tab"))).toEqual(["agent", "recipes"]);
    expect(tabs[0]!.getAttribute("aria-selected")).toBe("true");
    expect(tabs[1]!.getAttribute("aria-selected")).toBe("false");

    // Zero manual recipe forms visible on initial Agent home screen
    expect(root.querySelector('[data-action="toggle-record"]')).toBeNull();
    expect(root.querySelector('input[name="name"]')).toBeNull();
    expect(root.querySelector('[data-action="save-recipe"]')).toBeNull();

    // Safety & transparency summary + learned flows shortcut visible
    expect(root.textContent).toContain("Isolated Agent Space");
    expect(root.textContent).toContain("Passwords protected");
    expect(root.textContent).toContain("Prompt-injection filter");
    expect(root.textContent).toContain("1 learned flow ready for fast reuse");

    // Jumping to Flows tab shows Auto · Query badge, usage count, LRU hint, and Delete (no Load clutter)
    root.querySelector<HTMLButtonElement>('[data-action="open-tools"]')!.click();
    await flush();
    expect(root.querySelector('[data-tab="recipes"]')?.getAttribute("aria-selected")).toBe("true");
    expect(root.textContent).toContain("saved_tool");
    expect(root.querySelector('[data-role="flow-source"]')?.textContent).toBe("Auto · Query");
    expect(root.querySelector('[data-role="flow-meta"]')?.textContent).toContain("Used 3 times");
    expect(root.textContent).toContain("LRU");
    expect(root.querySelector('[data-action="delete-recipe"][data-name="saved_tool"]')).not.toBeNull();
    // Compact agent strip is hidden on Flows when agent is idle
    expect(root.querySelector('[data-role="agent-bar"]')).toBeNull();

    // Opening Advanced Studio on demand shows the manual recorder/editor and Back to Flows button
    root.querySelector<HTMLButtonElement>('[data-action="open-studio"]')!.click();
    await flush();
    expect(root.querySelector('[data-action="toggle-record"]')).not.toBeNull();
    expect(root.querySelector('input[name="name"]')).not.toBeNull();
    expect(root.querySelector('[data-action="back-to-flows"]')).not.toBeNull();
    expect(root.querySelector('[data-role="agent-bar"]')).toBeNull();

    controller.destroy();
  });

  it("records steps, parameterizes a fill step, picks results, edits metadata, and saves a valid v0 recipe", async () => {
    const { root, session, stored, controller } = setupSidebar();
    await flush();
    await openStudio(root);

    // Start recording
    const recordBtn = root.querySelector<HTMLButtonElement>('[data-action="toggle-record"]')!;
    expect(recordBtn).not.toBeNull();
    recordBtn.click();
    await flush();

    expect(session.getState().recording).toBe(true);

    // Simulate recorded fill & click from the page
    session.onRecorderEvent(1, {
      event: "step",
      step: { op: "fill", target: { locators: [{ label: "Origin" }, { css: "#origin" }] }, value: "Lima" },
    });
    session.onRecorderEvent(1, {
      event: "step",
      step: { op: "click", target: { locators: [{ role: "button", name: "Search" }] } },
    });
    await flush();

    // Parameterize step 1 (fill Origin)
    const paramBtn = root.querySelector<HTMLButtonElement>('[data-action="param-step"][data-index="1"]')!;
    expect(paramBtn).not.toBeNull();
    paramBtn.click();
    await flush();

    expect(session.getState().draft.steps[1]).toMatchObject({ op: "fill", value: "{origin}" });
    expect(session.getState().draft.params.origin).toBeDefined();

    // Pick result region
    const pickBtn = root.querySelector<HTMLButtonElement>('[data-action="toggle-pick"]')!;
    pickBtn.click();
    await flush();
    expect(session.getState().picking).toBe(true);

    session.onRecorderEvent(1, {
      event: "pick",
      extract: {
        target: { locators: [{ css: ".flight" }] },
        many: true,
        fields: { time: ".time", price: ".price" },
      },
      preview: [{ time: "08:15", price: "120 €" }],
    });
    await flush();

    expect(root.querySelector('[data-role="preview"]')?.textContent).toContain("08:15");

    // Fill name, description and effects
    const nameInput = root.querySelector<HTMLInputElement>('input[name="name"]')!;
    nameInput.value = "local_flights";
    nameInput.dispatchEvent(new Event("change", { bubbles: true }));

    const descInput = root.querySelector<HTMLInputElement>('input[name="description"]')!;
    descInput.value = "Search flights on localhost";
    descInput.dispatchEvent(new Event("change", { bubbles: true }));

    const effectsSelect = root.querySelector<HTMLSelectElement>('select[name="effects"]')!;
    effectsSelect.value = "read-only";
    effectsSelect.dispatchEvent(new Event("change", { bubbles: true }));
    await flush();

    // Save recipe via native host
    const saveBtn = root.querySelector<HTMLButtonElement>('[data-action="save-recipe"]')!;
    saveBtn.click();
    await flush();

    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({
      version: 0,
      name: "local_flights",
      description: "Search flights on localhost",
      domain: "localhost",
      effects: "read-only",
    });
    expect(root.querySelector('[data-role="status"]')?.textContent).toMatch(/saved/i);

    controller.destroy();
  });

  it("switches to Saved Recipes tab, loads an existing recipe into the editor, and deletes a recipe", async () => {
    const existing: Recipe = {
      version: 0,
      name: "saved_tool",
      description: "Saved demo tool",
      domain: "localhost",
      effects: "read-only",
      params: { q: { type: "string", description: "Query" } },
      steps: [{ op: "goto", url: "http://localhost:8765/?q={q}" }],
      extract: { target: { locators: [{ css: "h1" }] }, many: false },
    };

    const { root, stored, controller } = setupSidebar([existing]);
    await flush();

    // Switch to Flows tab, verify metadata, delete it cleanly
    root.querySelector<HTMLButtonElement>('[data-tab="recipes"]')!.click();
    await flush();

    expect(root.textContent).toContain("saved_tool");
    expect(root.querySelector('[data-role="flow-source"]')?.textContent).toBe("Manual");

    // Delete recipe directly from Flows
    root.querySelector<HTMLButtonElement>('[data-action="delete-recipe"][data-name="saved_tool"]')!.click();
    await flush();

    expect(stored).toHaveLength(0);
    controller.destroy();
  });

  it("displays security warnings and escapes untrusted text safely (no HTML injection)", async () => {
    const { root, session, controller } = setupSidebar();
    await flush();
    await openStudio(root);
    await session.handleSidebarCommand({ kind: "start_recording" });

    session.onRecorderEvent(1, {
      event: "warning",
      warning: '<img src=x onerror="alert(1)"> Skipped password field',
    });
    await flush();

    expect(root.querySelector("img")).toBeNull();
    expect(root.querySelector('[data-role="warnings"]')?.textContent).toContain("Skipped password field");
    controller.destroy();
  });

  it("edits parameter type, description, format, enum, and supports unparameterizing a step", async () => {
    const { root, session, controller } = setupSidebar();
    await flush();
    await openStudio(root);

    // Start recording and capture a fill step
    root.querySelector<HTMLButtonElement>('[data-action="toggle-record"]')!.click();
    await flush();
    session.onRecorderEvent(1, {
      event: "step",
      step: { op: "fill", target: { locators: [{ label: "Seats" }, { css: "#seats" }] }, value: "2" },
    });
    await flush();

    // Parameterize step 1 -> {seats}
    root.querySelector<HTMLButtonElement>('[data-action="param-step"][data-index="1"]')!.click();
    await flush();

    // Edit description and format while type=string
    const descInput = root.querySelector<HTMLInputElement>(
      'input[data-param-field="description"][data-param-name="seats"]',
    )!;
    descInput.value = "Number of passengers";
    descInput.dispatchEvent(new Event("change", { bubbles: true }));

    const formatInput = root.querySelector<HTMLInputElement>(
      'input[data-param-field="format"][data-param-name="seats"]',
    )!;
    formatInput.value = "int";
    formatInput.dispatchEvent(new Event("change", { bubbles: true }));
    await flush();

    expect(session.getState().draft.params.seats).toEqual({
      type: "string",
      description: "Number of passengers",
      format: "int",
    });

    // Switch type to number and set numeric enum
    const typeSelect = root.querySelector<HTMLSelectElement>(
      'select[data-param-field="type"][data-param-name="seats"]',
    )!;
    typeSelect.value = "number";
    typeSelect.dispatchEvent(new Event("change", { bubbles: true }));
    await flush();

    // Format input is hidden for number params
    expect(root.querySelector('input[data-param-field="format"][data-param-name="seats"]')).toBeNull();

    const enumInput = root.querySelector<HTMLInputElement>(
      'input[data-param-field="enum"][data-param-name="seats"]',
    )!;
    enumInput.value = "1, 2, 3";
    enumInput.dispatchEvent(new Event("change", { bubbles: true }));
    await flush();

    expect(session.getState().draft.params.seats).toEqual({
      type: "number",
      description: "Number of passengers",
      enum: [1, 2, 3],
    });

    // Invalid numeric enum displays an error and keeps previous enum intact
    const enumInput2 = root.querySelector<HTMLInputElement>(
      'input[data-param-field="enum"][data-param-name="seats"]',
    )!;
    enumInput2.value = "1, invalid";
    enumInput2.dispatchEvent(new Event("change", { bubbles: true }));
    await flush();

    expect(root.querySelector('[data-role="status"]')?.textContent).toMatch(/valid numbers/i);
    expect(session.getState().draft.params.seats).toEqual({
      type: "number",
      description: "Number of passengers",
      enum: [1, 2, 3],
    });

    // Unparameterizing restores original literal and removes unreferenced param
    root.querySelector<HTMLButtonElement>('[data-action="param-step"][data-index="1"]')!.click();
    await flush();

    expect(session.getState().draft.steps[1]).toMatchObject({ op: "fill", value: "2" });
    expect(session.getState().draft.params.seats).toBeUndefined();

    controller.destroy();
  });

  it("edits extract target, many flag, custom fields, waitFor steps, and runs live preview", async () => {
    const { root, session, controller } = setupSidebar();
    await flush();
    await openStudio(root);

    // Add a waitFor step manually
    const waitInput = root.querySelector<HTMLInputElement>('[data-role="waitfor-selector"]')!;
    waitInput.value = ".results";
    waitInput.dispatchEvent(new Event("input", { bubbles: true }));
    root.querySelector<HTMLButtonElement>('[data-action="add-waitfor"]')!.click();
    await flush();

    expect(session.getState().draft.steps).toEqual([
      { op: "waitFor", target: { locators: [{ css: ".results" }] } },
    ]);

    // Configure extract target CSS and toggle many
    const targetInput = root.querySelector<HTMLInputElement>('input[name="extract-target"]')!;
    targetInput.value = ".flight";
    targetInput.dispatchEvent(new Event("change", { bubbles: true }));
    await flush();

    const manyCheckbox = root.querySelector<HTMLInputElement>('input[name="extract-many"]')!;
    manyCheckbox.checked = true;
    manyCheckbox.dispatchEvent(new Event("change", { bubbles: true }));
    await flush();

    // Add a field row (key -> CSS)
    root.querySelector<HTMLButtonElement>('[data-action="add-extract-field"]')!.click();
    await flush();

    const keyInput = root.querySelector<HTMLInputElement>(
      'input[data-extract-field-part="key"][data-row-index="0"]',
    )!;
    keyInput.value = "price";
    keyInput.dispatchEvent(new Event("change", { bubbles: true }));
    await flush();

    const selectorInput = root.querySelector<HTMLInputElement>(
      'input[data-extract-field-part="selector"][data-row-index="0"]',
    )!;
    selectorInput.value = ".price";
    selectorInput.dispatchEvent(new Event("change", { bubbles: true }));
    await flush();

    expect(session.getState().draft.extract).toEqual({
      target: { locators: [{ css: ".flight" }] },
      many: true,
      fields: { price: ".price" },
    });

    // Run preview extract
    root.querySelector<HTMLButtonElement>('[data-action="preview-extract"]')!.click();
    await flush();

    expect(root.querySelector('[data-role="preview"]')?.textContent).toContain('"price": "120 €"');

    // Remove extract field row
    root.querySelector<HTMLButtonElement>('[data-action="remove-extract-field"][data-row-index="0"]')!.click();
    await flush();
    expect(session.getState().draft.extract?.fields).toBeUndefined();

    // Remove waitFor step
    root.querySelector<HTMLButtonElement>('[data-action="remove-step"][data-index="0"]')!.click();
    await flush();
    expect(session.getState().draft.steps).toHaveLength(0);

    controller.destroy();
  });

  it("renders all RecipeSchema validation errors on invalid save and shows host offline badge", async () => {
    const { root, stored, controller } = setupSidebar([], { hostConnected: false });
    await flush();

    expect(root.querySelector('[data-role="host-badge"]')?.textContent).toBe("Host offline");

    await openStudio(root);

    // Attempt to save an empty/invalid draft
    root.querySelector<HTMLButtonElement>('[data-action="save-recipe"]')!.click();
    await flush();

    const statusText = root.querySelector('[data-role="status"]')?.textContent ?? "";
    expect(statusText).toContain("extract:");
    expect(statusText).toContain("name:");
    expect(statusText).toContain("description:");
    expect(statusText).toContain("domain:");
    expect(statusText).toContain("steps:");
    expect(stored).toHaveLength(0);

    controller.destroy();
  });

  it("renders Live Agent hero card and compact strip across tabs, dispatching Pause, Continue, and Close space commands (S3, S4)", async () => {
    const { root, controller, agentActions, setAgentStatus } = setupSidebar();
    await flush();

    // Idle with 0 tabs: ready hero state, no Pause, Continue, or Close space buttons
    expect(root.querySelector('[data-role="agent-status"]')?.textContent).toBe("Ready for your AI agent");
    expect(root.querySelector('[data-role="agent-tabs"]')?.textContent).toContain("No active Agent Space tabs");
    expect(root.querySelector('[data-action="agent-pause"]')).toBeNull();
    expect(root.querySelector('[data-action="agent-resume"]')).toBeNull();
    expect(root.querySelector('[data-action="agent-close-space"]')).toBeNull();

    // Running with 2 tabs: Pause and Close space appear, glowing active state
    setAgentStatus({ status: "running", tabCount: 2, activeTabId: 11, detail: "Running 3 actions" });
    await flush();
    expect(root.querySelector('[data-role="agent-status"]')?.textContent).toBe("Agent controlling browser");
    expect(root.querySelector('[data-role="agent-bar"]')?.getAttribute("data-agent-state")).toBe("running");
    expect(root.querySelector('[data-role="agent-detail"]')?.textContent).toBe("Running 3 actions");
    expect(root.querySelector('[data-role="agent-tabs"]')?.textContent).toContain("2 active tabs");
    expect(root.querySelector('[data-action="agent-resume"]')).toBeNull();

    // Compact strip is also accessible when switching to Tools or Studio while running
    root.querySelector<HTMLButtonElement>('[data-tab="recipes"]')!.click();
    await flush();
    expect(root.querySelector('[data-role="agent-bar"]')).not.toBeNull();
    expect(root.querySelector('[data-action="agent-pause"]')).not.toBeNull();

    // Return to Agent tab and pause
    root.querySelector<HTMLButtonElement>('[data-tab="agent"]')!.click();
    await flush();
    root.querySelector<HTMLButtonElement>('[data-action="agent-pause"]')!.click();
    await flush();
    expect(agentActions).toEqual(["pause"]);
    expect(root.querySelector('[data-role="agent-status"]')?.textContent).toBe("Agent paused");

    // Waiting for human: Continue appears and reason text is safely escaped
    setAgentStatus({
      status: "waiting_for_human",
      tabCount: 2,
      activeTabId: 11,
      detail: '<script>alert(1)</script> Complete 2FA',
    });
    await flush();
    expect(root.querySelector("script")).toBeNull();
    expect(root.querySelector('[data-role="agent-status"]')?.textContent).toBe("Waiting for your action");
    expect(root.querySelector('[data-role="agent-bar"]')?.getAttribute("data-agent-state")).toBe("waiting_for_human");
    expect(root.querySelector('[data-role="agent-bar"]')?.textContent).toContain("<script>alert(1)</script> Complete 2FA");
    expect(root.querySelector('[data-action="agent-pause"]')).toBeNull();

    root.querySelector<HTMLButtonElement>('[data-action="agent-resume"]')!.click();
    await flush();
    expect(agentActions).toEqual(["pause", "resume"]);
    expect(root.querySelector('[data-role="agent-status"]')?.textContent).toBe("Ready for your AI agent");

    // Close space when tabs > 0
    root.querySelector<HTMLButtonElement>('[data-action="agent-close-space"]')!.click();
    await flush();
    expect(agentActions).toEqual(["pause", "resume", "close_space"]);
    expect(root.querySelector('[data-action="agent-close-space"]')).toBeNull();

    controller.destroy();
  });

  it("defaults to English and switches all sidebar labels to neutral Spanish and back via the EN | ES header switcher (S4)", async () => {
    const { root, controller, setAgentStatus } = setupSidebar();
    await flush();

    // Defaults to English
    const enBtn = root.querySelector<HTMLButtonElement>('[data-action="set-locale"][data-locale="en"]');
    const esBtn = root.querySelector<HTMLButtonElement>('[data-action="set-locale"][data-locale="es"]');
    expect(root.querySelector('[data-role="locale-switch"]')).not.toBeNull();
    expect(enBtn?.getAttribute("aria-pressed")).toBe("true");
    expect(esBtn?.getAttribute("aria-pressed")).toBe("false");
    expect(root.querySelector('[data-role="host-badge"]')?.textContent).toBe("Connected");
    expect(root.querySelector('[data-role="agent-status"]')?.textContent).toBe("Ready for your AI agent");
    expect(root.querySelector('[data-tab="recipes"]')?.textContent).toBe("Flows");

    // Switch to Spanish
    esBtn!.click();
    await flush();

    expect(root.querySelector('[data-action="set-locale"][data-locale="es"]')?.getAttribute("aria-pressed")).toBe("true");
    expect(root.querySelector('[data-action="set-locale"][data-locale="en"]')?.getAttribute("aria-pressed")).toBe("false");
    expect(root.querySelector('[data-role="host-badge"]')?.textContent).toBe("Conectado");
    expect(root.querySelector('[data-role="agent-status"]')?.textContent).toBe("Listo para tu agente de IA");
    expect(root.querySelector('[data-tab="recipes"]')?.textContent).toBe("Flujos");

    // Running state displays Spanish Pause button
    setAgentStatus({ status: "running", tabCount: 1, activeTabId: 10 });
    await flush();
    expect(root.querySelector('[data-action="agent-pause"]')?.textContent).toBe("Pausar");
    expect(root.querySelector('[data-role="agent-status"]')?.textContent).toBe("Agente controlando el navegador");

    // Advanced Studio also renders in Spanish
    await openStudio(root);
    expect(root.querySelector('[data-action="toggle-record"]')?.textContent).toBe("Grabar");
    expect(root.querySelector('[data-action="save-recipe"]')?.textContent).toBe("Guardar receta");

    // Switch back to English
    root.querySelector<HTMLButtonElement>('[data-action="set-locale"][data-locale="en"]')!.click();
    await flush();

    expect(root.querySelector('[data-role="host-badge"]')?.textContent).toBe("Connected");
    expect(root.querySelector('[data-tab="recipes"]')?.textContent).toBe("Flows");
    expect(root.querySelector('[data-action="toggle-record"]')?.textContent).toBe("Record");
    expect(root.querySelector('[data-action="save-recipe"]')?.textContent).toBe("Save recipe");

    controller.destroy();
  });

  it("renders Settings checkboxes on the Agent tab, toggles UserConfig settings including autoLearnRecipes, and translates labels in EN and ES (S2, S4)", async () => {
    const { root, session, controller } = setupSidebar();
    await flush();

    const settingsSection = root.querySelector('[data-role="settings"]');
    expect(settingsSection).not.toBeNull();
    expect(settingsSection?.textContent).toContain("Settings");
    expect(settingsSection?.textContent).toContain("Keep agent tabs open");
    expect(settingsSection?.textContent).toContain("Pause on browser permission prompts");
    expect(settingsSection?.textContent).toContain("Show visual aura and cursor");
    expect(settingsSection?.textContent).toContain("Auto-learn repeatable workflows");

    const keepTabs = root.querySelector<HTMLInputElement>('input[data-setting="keepTabsOpen"]')!;
    const pausePrompts = root.querySelector<HTMLInputElement>('input[data-setting="pauseOnBrowserPrompts"]')!;
    const visualOverlay = root.querySelector<HTMLInputElement>('input[data-setting="showVisualOverlay"]')!;
    const autoLearn = root.querySelector<HTMLInputElement>('input[data-setting="autoLearnRecipes"]')!;

    expect(keepTabs.checked).toBe(false);
    expect(pausePrompts.checked).toBe(true);
    expect(visualOverlay.checked).toBe(true);
    expect(autoLearn.checked).toBe(true);

    // Toggle keepTabsOpen -> true
    keepTabs.checked = true;
    keepTabs.dispatchEvent(new Event("change", { bubbles: true }));
    await flush();
    expect(session.getState().config?.keepTabsOpen).toBe(true);
    expect(root.querySelector<HTMLInputElement>('input[data-setting="keepTabsOpen"]')?.checked).toBe(true);

    // Toggle pauseOnBrowserPrompts -> false
    const pausePrompts2 = root.querySelector<HTMLInputElement>('input[data-setting="pauseOnBrowserPrompts"]')!;
    pausePrompts2.checked = false;
    pausePrompts2.dispatchEvent(new Event("change", { bubbles: true }));
    await flush();
    expect(session.getState().config?.pauseOnBrowserPrompts).toBe(false);

    // Toggle showVisualOverlay -> false
    const visualOverlay2 = root.querySelector<HTMLInputElement>('input[data-setting="showVisualOverlay"]')!;
    visualOverlay2.checked = false;
    visualOverlay2.dispatchEvent(new Event("change", { bubbles: true }));
    await flush();
    expect(session.getState().config?.showVisualOverlay).toBe(false);

    // Toggle autoLearnRecipes -> false
    const autoLearn2 = root.querySelector<HTMLInputElement>('input[data-setting="autoLearnRecipes"]')!;
    autoLearn2.checked = false;
    autoLearn2.dispatchEvent(new Event("change", { bubbles: true }));
    await flush();
    expect(session.getState().config?.autoLearnRecipes).toBe(false);

    // Switch to Spanish -> Settings section labels and hints switch to neutral Spanish
    root.querySelector<HTMLButtonElement>('[data-action="set-locale"][data-locale="es"]')!.click();
    await flush();

    const esSettings = root.querySelector('[data-role="settings"]');
    expect(esSettings?.textContent).toContain("Configuración");
    expect(esSettings?.textContent).toContain("Dejar pestañas del agente abiertas");
    expect(esSettings?.textContent).toContain("Pausar ante permisos del navegador");
    expect(esSettings?.textContent).toContain("Mostrar aura y cursor visual");
    expect(esSettings?.textContent).toContain("Aprender flujos repetitivos automáticamente");
    // Persisted toggle states stay intact across language switch
    expect(root.querySelector<HTMLInputElement>('input[data-setting="keepTabsOpen"]')?.checked).toBe(true);
    expect(root.querySelector<HTMLInputElement>('input[data-setting="pauseOnBrowserPrompts"]')?.checked).toBe(false);
    expect(root.querySelector<HTMLInputElement>('input[data-setting="showVisualOverlay"]')?.checked).toBe(false);
    expect(root.querySelector<HTMLInputElement>('input[data-setting="autoLearnRecipes"]')?.checked).toBe(false);

    controller.destroy();
  });

  it("renders untrusted recipe descriptions safely as textContent and displays Auto · Form badges in EN and ES (S4)", async () => {
    const xss = '<img src=x onerror="window.__xss=1"><script>window.__xss=2</script>';
    const flow: Recipe = {
      version: 0,
      name: "auto_xss_check",
      description: xss,
      domain: "example.com",
      effects: "side-effects",
      params: {},
      steps: [{ op: "goto", url: "https://example.com/" }],
      extract: { target: { locators: [{ css: "h1" }] }, many: false },
      meta: { source: "auto", useCount: 2, failCount: 0 },
    };
    const { root, controller } = setupSidebar([flow]);
    await flush();
    root.querySelector<HTMLButtonElement>('[data-tab="recipes"]')!.click();
    await flush();
    expect(root.querySelectorAll("script, img")).toHaveLength(0);
    expect(root.querySelector(".recipe-desc")?.textContent).toBe(xss);
    expect(root.querySelector('[data-role="flow-source"]')?.textContent).toBe("Auto · Form");

    root.querySelector<HTMLButtonElement>('[data-action="set-locale"][data-locale="es"]')!.click();
    await flush();
    expect(root.querySelector('[data-role="flow-source"]')?.textContent).toBe("Auto · Formulario");
    controller.destroy();
  });
});

function fakeConnection(initial: ConnectionState) {
  let state = initial;
  const listeners = new Set<(next: ConnectionState) => void>();
  const calls: string[] = [];
  const set = (next: ConnectionState) => {
    state = next;
    for (const listener of listeners) listener(next);
  };
  const transport: ConnectionTransport = {
    get: async () => state,
    connect: async () => {
      calls.push("connect");
      set({ status: "connected" });
      return state;
    },
    disconnect: async () => {
      calls.push("disconnect");
      set({ status: "disconnected" });
      return state;
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  return { transport, calls, set };
}

describe("sidebar connection control (Agent tab)", () => {
  const panel = (root: HTMLElement) => root.querySelector<HTMLElement>('[data-role="connection"]');
  const text = (root: HTMLElement, role: string) => root.querySelector(`[data-role="${role}"]`)?.textContent;

  it("shows the connected state with a Disconnect button, and disconnecting flips it to Connect", async () => {
    const connection = fakeConnection({ status: "connected" });
    const { root } = setupSidebar([], { connection: connection.transport });
    await flush();
    expect(panel(root)?.getAttribute("data-connection-state")).toBe("connected");
    expect(text(root, "connection-status")).toBe("Connected to the agent");
    expect(root.querySelector('[data-action="connection-connect"]')).toBeNull();

    root.querySelector<HTMLButtonElement>('[data-action="connection-disconnect"]')!.click();
    await flush();
    expect(connection.calls).toEqual(["disconnect"]);
    expect(panel(root)?.getAttribute("data-connection-state")).toBe("disconnected");
    expect(text(root, "connection-status")).toBe("Disconnected by you");
    expect(text(root, "connection-detail")).toBe("The agent cannot use this browser until you connect again.");
    expect(root.querySelector('[data-action="connection-disconnect"]')).toBeNull();

    root.querySelector<HTMLButtonElement>('[data-action="connection-connect"]')!.click();
    await flush();
    expect(connection.calls).toEqual(["disconnect", "connect"]);
    expect(panel(root)?.getAttribute("data-connection-state")).toBe("connected");
  });

  it("shows the real failure cause, the retry time and a Retry button when the host is unavailable", async () => {
    const connection = fakeConnection({ status: "unavailable", cause: "Specified native messaging host not found.", retryInMs: 4000 });
    const { root } = setupSidebar([], { connection: connection.transport });
    await flush();
    expect(panel(root)?.getAttribute("data-connection-state")).toBe("unavailable");
    expect(text(root, "connection-status")).toBe("Cannot reach the agent bridge");
    expect(text(root, "connection-detail")).toContain("Cause: Specified native messaging host not found.");
    expect(text(root, "connection-detail")).toContain("Retrying in 4 s");
    expect(root.textContent).not.toContain("Host disconnected");

    root.querySelector<HTMLButtonElement>('[data-action="connection-connect"]')!.click();
    await flush();
    expect(connection.calls).toEqual(["connect"]);
  });

  it("follows state changes pushed by the background (a host that dies while the panel is open)", async () => {
    const connection = fakeConnection({ status: "connected" });
    const { root } = setupSidebar([], { connection: connection.transport });
    await flush();
    connection.set({ status: "unavailable", cause: "Native host has exited.", retryInMs: 1000 });
    await flush();
    expect(text(root, "connection-detail")).toContain("Native host has exited.");
  });

  it("renders a hostile cause as text, never as markup", async () => {
    const connection = fakeConnection({ status: "unavailable", cause: "<img src=x onerror=alert(1)>" });
    const { root } = setupSidebar([], { connection: connection.transport });
    await flush();
    expect(root.querySelector("img")).toBeNull();
    expect(text(root, "connection-detail")).toContain("<img src=x onerror=alert(1)>");
  });

  it("translates the control to neutral Spanish with the language switch", async () => {
    const connection = fakeConnection({ status: "unavailable", cause: "boom", retryInMs: 2000 });
    const { root } = setupSidebar([], { connection: connection.transport });
    await flush();
    root.querySelector<HTMLButtonElement>('[data-action="set-locale"][data-locale="es"]')!.click();
    await flush();
    expect(text(root, "connection-status")).toBe("No se puede alcanzar el puente del agente");
    expect(text(root, "connection-detail")).toContain("Causa: boom");
    expect(root.querySelector('[data-action="connection-connect"]')?.textContent).toBe("Reintentar ahora");
    connection.set({ status: "connected" });
    await flush();
    expect(root.querySelector('[data-action="connection-disconnect"]')?.textContent).toBe("Desconectar");
  });

  it("renders no connection panel when the transport has no connection control (existing behavior)", async () => {
    const { root } = setupSidebar();
    await flush();
    expect(panel(root)).toBeNull();
    expect(root.querySelector('[data-role="host-badge"]')?.textContent).toBe("Connected");
  });
});
