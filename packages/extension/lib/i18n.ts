/**
 * Lightweight UI i18n dictionary shared by the extension sidebar and in-page
 * glass-box overlay (S3, S4).
 * Code default is English ("en"); neutral Spanish ("es") is user-selectable.
 */

export type Locale = "en" | "es";

export const DEFAULT_LOCALE: Locale = "en";

export type StepOp = "goto" | "click" | "fill" | "select" | "press" | "scroll" | "waitFor";

export interface SafetyRowCopy {
  id: "isolated" | "passwords" | "injection";
  title: string;
  desc: string;
}

export interface SidebarStrings {
  connected: string;
  hostOffline: string;
  connectionTitle: string;
  connectionConnected: string;
  connectionDisconnected: string;
  connectionDisconnectedHint: string;
  connectionUnavailable: string;
  connectionCause(cause: string): string;
  connectionRetryIn(ms: number): string;
  connectionDisconnectBtn: string;
  connectionConnectBtn: string;
  connectionRetryBtn: string;
  language: string;
  sidebarSectionsAria: string;
  tabAgent: string;
  tabTools: string;
  tabToolsCount(count: number): string;
  tabStudio: string;
  heroIdle: string;
  heroRunning: string;
  heroWaiting: string;
  heroPaused: string;
  agentTabCount(count: number): string;
  pause: string;
  continueBtn: string;
  releaseControl: string;
  closeSpace: string;
  safetyTitle: string;
  safetyRows: readonly SafetyRowCopy[];
  settingsTitle: string;
  settingKeepTabsOpen: string;
  settingKeepTabsOpenHint: string;
  settingPausePrompts: string;
  settingPausePromptsHint: string;
  settingVisualOverlay: string;
  settingVisualOverlayHint: string;
  settingAutoLearn: string;
  settingAutoLearnHint: string;
  badgeAuto: string;
  badgeAutoQuery: string;
  badgeAutoForm: string;
  badgeManual: string;
  flowUsage(count: number): string;
  autoPruneHint: string;
  advancedStudio: string;
  backToFlows: string;
  toolsShortcut(count: number): string;
  openTools: string;
  savedToolsTitle: string;
  refresh: string;
  noSavedToolsConnected: string;
  noSavedToolsOffline: string;
  load: string;
  delete: string;
  savedRecipe(name: string): string;
  deletedRecipe(name: string): string;
  record: string;
  stopRecording: string;
  reset: string;
  domainLabel: string;
  notSet: string;
  recipeDetails: string;
  toolName: string;
  toolNamePlaceholder: string;
  description: string;
  descriptionPlaceholder: string;
  domain: string;
  effects: string;
  effectsHint: string;
  stepsTitle(count: number): string;
  emptyStepsHint: string;
  removeStep: string;
  makeParam: string;
  useLiteral: string;
  waitForPlaceholder: string;
  addWaitFor: string;
  paramsTitle(count: number): string;
  emptyParamsHint: string;
  removeParam: string;
  paramDescPlaceholder: string;
  paramFormatPlaceholder: string;
  paramEnumPlaceholder: string;
  extractTitle: string;
  pickResult: string;
  cancelPicking: string;
  preview: string;
  targetCssSelector: string;
  extractMany: string;
  fieldsLabel: string;
  addField: string;
  removeField: string;
  noPreview: string;
  saveRecipe: string;
}

export interface UiStrings {
  agentActive: string;
  agentStandby: string;
  resumedInBrowser: string;
  waitingAction: string;
  pause: string;
  releaseBtn: string;
  continueBtn: string;
  dragPillHint: string;
  actionNeededTitlePrefix: string;
  connectionConnectedShort: string;
  connectionDisconnectedShort: string;
  connectionUnavailableShort: string;
  connectionDisconnectBtn: string;
  connectionConnectBtn: string;
  connectionRetryBtn: string;
  stepLabel(step: number, total: number, op: StepOp, detail?: string): string;
  browserPromptReason(kind: "geolocation" | "notifications"): string;
  sidebar: SidebarStrings;
}

export function normalizeLocale(raw: unknown): Locale {
  return raw === "es" ? "es" : DEFAULT_LOCALE;
}

const EN_STEP_VERBS: Record<StepOp, string> = {
  goto: "Navigating",
  click: "Clicking",
  fill: "Filling",
  select: "Selecting",
  press: "Pressing",
  scroll: "Scrolling",
  waitFor: "Waiting",
};

const ES_STEP_VERBS: Record<StepOp, string> = {
  goto: "Navegando",
  click: "Haciendo clic",
  fill: "Completando",
  select: "Seleccionando",
  press: "Presionando",
  scroll: "Desplazando",
  waitFor: "Esperando",
};

const EN_STRINGS: UiStrings = {
  agentActive: "Agent active",
  agentStandby: "Agent standby",
  resumedInBrowser: "Ready — reply in chat to continue",
  waitingAction: "Waiting for your action",
  pause: "Pause",
  releaseBtn: "Release",
  continueBtn: "Continue",
  dragPillHint: "Drag to move to any corner",
  actionNeededTitlePrefix: "🔔 [Action needed] ",
  connectionConnectedShort: "Connected",
  connectionDisconnectedShort: "Disconnected",
  connectionUnavailableShort: "Unavailable",
  connectionDisconnectBtn: "Disconnect",
  connectionConnectBtn: "Connect",
  connectionRetryBtn: "Retry",
  stepLabel(step, total, op, detail) {
    const verb = EN_STEP_VERBS[op];
    const suffix = op === "press" && detail ? ` ${detail}` : "";
    return `Step ${step}/${total}: ${verb}${suffix}…`;
  },
  browserPromptReason(kind) {
    return kind === "geolocation"
      ? "This site requested your location — choose Allow or Block in the browser prompt, then continue."
      : "This site requested notification permission — choose Allow or Block in the browser prompt, then continue.";
  },
  sidebar: {
    connected: "Connected",
    hostOffline: "Host offline",
    connectionTitle: "Agent connection",
    connectionConnected: "Connected to the agent",
    connectionDisconnected: "Disconnected by you",
    connectionDisconnectedHint: "The agent cannot use this browser until you connect again.",
    connectionUnavailable: "Cannot reach the agent bridge",
    connectionCause: (cause) => `Cause: ${cause}`,
    connectionRetryIn: (ms) => `Retrying in ${Math.max(1, Math.round(ms / 1000))} s`,
    connectionDisconnectBtn: "Disconnect",
    connectionConnectBtn: "Connect",
    connectionRetryBtn: "Retry now",
    language: "Language",
    sidebarSectionsAria: "Sidebar sections",
    tabAgent: "Agent",
    tabTools: "Flows",
    tabToolsCount: (count) => (count > 0 ? `Flows (${count})` : "Flows"),
    tabStudio: "Studio",
    heroIdle: "Ready for your AI agent",
    heroRunning: "Agent controlling browser",
    heroWaiting: "Waiting for your action",
    heroPaused: "Agent paused",
    agentTabCount: (count) =>
      count <= 0 ? "No active Agent Space tabs" : `${count} active ${count === 1 ? "tab" : "tabs"} in Agent Space`,
    pause: "Pause",
    continueBtn: "Continue",
    releaseControl: "Release control",
    closeSpace: "Close space",
    safetyTitle: "Safety & Transparency",
    safetyRows: [
      {
        id: "isolated",
        title: "Isolated Agent Space",
        desc: "Never touches your personal tabs.",
      },
      {
        id: "passwords",
        title: "Passwords protected",
        desc: "Never read or filled; hands off to you.",
      },
      {
        id: "injection",
        title: "Prompt-injection filter",
        desc: "Hidden page text stripped automatically.",
      },
    ],
    settingsTitle: "Settings",
    settingKeepTabsOpen: "Keep agent tabs open",
    settingKeepTabsOpenHint: "Release tabs to you when a task finishes instead of closing them.",
    settingPausePrompts: "Pause on browser permission prompts",
    settingPausePromptsHint: "Pause and notify when a site requests location or notifications.",
    settingVisualOverlay: "Show visual aura and cursor",
    settingVisualOverlayHint: "Display the glowing viewport frame and animated cursor while active.",
    settingAutoLearn: "Auto-learn repeatable workflows",
    settingAutoLearnHint: "Learn lookup and guided form workflows automatically (never saves personal data or passwords).",
    badgeAuto: "Auto",
    badgeAutoQuery: "Auto · Query",
    badgeAutoForm: "Auto · Form",
    badgeManual: "Manual",
    flowUsage: (count) =>
      count <= 0 ? "Not reused yet" : `Used ${count} ${count === 1 ? "time" : "times"}`,
    autoPruneHint: "Up to 20 auto-learned workflows kept automatically (LRU).",
    advancedStudio: "Advanced Studio",
    backToFlows: "← Back to Flows",
    toolsShortcut: (count) => `${count} learned ${count === 1 ? "flow" : "flows"} ready for fast reuse`,
    openTools: "Open Flows",
    savedToolsTitle: "Learned Flows",
    refresh: "Refresh",
    noSavedToolsConnected: "No learned flows yet. TabPilot learns repeatable read-only workflows automatically as you use it.",
    noSavedToolsOffline: "Host is offline. Start or reconnect the host to view learned flows.",
    load: "Load",
    delete: "Delete",
    savedRecipe: (name) => `Saved "${name}"`,
    deletedRecipe: (name) => `Deleted "${name}"`,
    record: "Record",
    stopRecording: "Stop recording",
    reset: "Reset",
    domainLabel: "Domain:",
    notSet: "not set",
    recipeDetails: "Recipe Details",
    toolName: "Tool name",
    toolNamePlaceholder: "e.g. search_flights",
    description: "Description",
    descriptionPlaceholder: "Describe what this tool does",
    domain: "Domain",
    effects: "Effects",
    effectsHint:
      "Security: recipes only run on their recorded domain. Side-effects recipes require explicit confirmation (or are blocked in the MVP).",
    stepsTitle: (count) => `Steps (${count})`,
    emptyStepsHint: "Press Record and interact with the page to capture steps.",
    removeStep: "Remove step",
    makeParam: "Make param",
    useLiteral: "Use literal",
    waitForPlaceholder: "Add waitFor CSS (e.g. .results)",
    addWaitFor: "+ waitFor",
    paramsTitle: (count) => `Parameters (${count})`,
    emptyParamsHint: 'No parameters yet. Click "Make param" on a fill or select step.',
    removeParam: "Remove parameter",
    paramDescPlaceholder: "Description (optional)",
    paramFormatPlaceholder: "Format (optional, e.g. date)",
    paramEnumPlaceholder: "Allowed values, comma-separated (optional)",
    extractTitle: "Result Extraction",
    pickResult: "Pick result on page",
    cancelPicking: "Cancel picking",
    preview: "Preview",
    targetCssSelector: "Target CSS selector",
    extractMany: "Extract all matching elements (many)",
    fieldsLabel: "Fields (key → CSS)",
    addField: "+ Add field",
    removeField: "Remove field",
    noPreview: "No preview yet.",
    saveRecipe: "Save recipe",
  },
};

const ES_STRINGS: UiStrings = {
  agentActive: "Agente activo",
  agentStandby: "En espera",
  resumedInBrowser: "Listo — vuelve al chat para continuar",
  waitingAction: "Esperando tu acción",
  pause: "Pausar",
  releaseBtn: "Soltar",
  continueBtn: "Continuar",
  dragPillHint: "Arrastra para mover a cualquier esquina",
  actionNeededTitlePrefix: "🔔 [Acción requerida] ",
  connectionConnectedShort: "Conectado",
  connectionDisconnectedShort: "Desconectado",
  connectionUnavailableShort: "No disponible",
  connectionDisconnectBtn: "Desconectar",
  connectionConnectBtn: "Conectar",
  connectionRetryBtn: "Reintentar",
  stepLabel(step, total, op, detail) {
    const verb = ES_STEP_VERBS[op];
    const suffix = op === "press" && detail ? ` ${detail}` : "";
    return `Paso ${step}/${total}: ${verb}${suffix}…`;
  },
  browserPromptReason(kind) {
    return kind === "geolocation"
      ? "Este sitio solicitó tu ubicación — elige Permitir o Bloquear en el aviso del navegador y continúa."
      : "Este sitio solicitó permiso de notificaciones — elige Permitir o Bloquear en el aviso del navegador y continúa.";
  },
  sidebar: {
    connected: "Conectado",
    hostOffline: "Host desconectado",
    connectionTitle: "Conexión con el agente",
    connectionConnected: "Conectado al agente",
    connectionDisconnected: "Desconectado por ti",
    connectionDisconnectedHint: "El agente no puede usar este navegador hasta que vuelvas a conectar.",
    connectionUnavailable: "No se puede alcanzar el puente del agente",
    connectionCause: (cause) => `Causa: ${cause}`,
    connectionRetryIn: (ms) => `Reintentando en ${Math.max(1, Math.round(ms / 1000))} s`,
    connectionDisconnectBtn: "Desconectar",
    connectionConnectBtn: "Conectar",
    connectionRetryBtn: "Reintentar ahora",
    language: "Idioma",
    sidebarSectionsAria: "Secciones del panel lateral",
    tabAgent: "Agente",
    tabTools: "Flujos",
    tabToolsCount: (count) => (count > 0 ? `Flujos (${count})` : "Flujos"),
    tabStudio: "Estudio",
    heroIdle: "Listo para tu agente de IA",
    heroRunning: "Agente controlando el navegador",
    heroWaiting: "Esperando tu acción",
    heroPaused: "Agente en pausa",
    agentTabCount: (count) =>
      count <= 0
        ? "Sin pestañas activas en Agent Space"
        : `${count} ${count === 1 ? "pestaña activa" : "pestañas activas"} en Agent Space`,
    pause: "Pausar",
    continueBtn: "Continuar",
    releaseControl: "Soltar control",
    closeSpace: "Cerrar espacio",
    safetyTitle: "Seguridad y transparencia",
    safetyRows: [
      {
        id: "isolated",
        title: "Espacio de agente aislado",
        desc: "Nunca toca tus pestañas personales.",
      },
      {
        id: "passwords",
        title: "Contraseñas protegidas",
        desc: "Nunca se leen ni se completan; te cede el control.",
      },
      {
        id: "injection",
        title: "Filtro contra inyección de prompts",
        desc: "El texto oculto de la página se descarta automáticamente.",
      },
    ],
    settingsTitle: "Configuración",
    settingKeepTabsOpen: "Dejar pestañas del agente abiertas",
    settingKeepTabsOpenHint: "Libera las pestañas para ti al terminar una tarea en lugar de cerrarlas.",
    settingPausePrompts: "Pausar ante permisos del navegador",
    settingPausePromptsHint: "Pausa y avisa cuando un sitio solicita ubicación o notificaciones.",
    settingVisualOverlay: "Mostrar aura y cursor visual",
    settingVisualOverlayHint: "Muestra el marco luminoso y el cursor animado mientras el agente trabaja.",
    settingAutoLearn: "Aprender flujos repetitivos automáticamente",
    settingAutoLearnHint: "Aprende flujos de consulta y formularios guiados automáticamente (nunca guarda datos personales ni contraseñas).",
    badgeAuto: "Auto",
    badgeAutoQuery: "Auto · Consulta",
    badgeAutoForm: "Auto · Formulario",
    badgeManual: "Manual",
    flowUsage: (count) =>
      count <= 0 ? "Sin reutilizar aún" : `Usado ${count} ${count === 1 ? "vez" : "veces"}`,
    autoPruneHint: "Se conservan hasta 20 flujos aprendidos automáticamente (LRU).",
    advancedStudio: "Estudio avanzado",
    backToFlows: "← Volver a Flujos",
    toolsShortcut: (count) =>
      `${count} ${count === 1 ? "flujo aprendido listo" : "flujos aprendidos listos"} para reutilizar rápido`,
    openTools: "Ver flujos",
    savedToolsTitle: "Flujos aprendidos",
    refresh: "Actualizar",
    noSavedToolsConnected:
      "Aún no hay flujos aprendidos. TabPilot guarda automáticamente los flujos repetitivos de solo lectura mientras navegas.",
    noSavedToolsOffline: "El host está desconectado. Inicia o reconecta el host para ver los flujos aprendidos.",
    load: "Cargar",
    delete: "Eliminar",
    savedRecipe: (name) => `"${name}" guardada`,
    deletedRecipe: (name) => `"${name}" eliminada`,
    record: "Grabar",
    stopRecording: "Detener grabación",
    reset: "Reiniciar",
    domainLabel: "Dominio:",
    notSet: "sin definir",
    recipeDetails: "Detalles de la receta",
    toolName: "Nombre de la herramienta",
    toolNamePlaceholder: "ej. buscar_vuelos",
    description: "Descripción",
    descriptionPlaceholder: "Describe qué hace esta herramienta",
    domain: "Dominio",
    effects: "Efectos",
    effectsHint:
      "Seguridad: las recetas solo se ejecutan en su dominio registrado. Las recetas con efectos secundarios requieren confirmación explícita.",
    stepsTitle: (count) => `Pasos (${count})`,
    emptyStepsHint: "Pulsa Grabar e interactúa con la página para capturar pasos.",
    removeStep: "Eliminar paso",
    makeParam: "Crear parámetro",
    useLiteral: "Usar valor fijo",
    waitForPlaceholder: "Añadir waitFor CSS (ej. .results)",
    addWaitFor: "+ waitFor",
    paramsTitle: (count) => `Parámetros (${count})`,
    emptyParamsHint: 'Aún no hay parámetros. Pulsa "Crear parámetro" en un paso de tipo fill o select.',
    removeParam: "Eliminar parámetro",
    paramDescPlaceholder: "Descripción (opcional)",
    paramFormatPlaceholder: "Formato (opcional, ej. date)",
    paramEnumPlaceholder: "Valores permitidos, separados por comas (opcional)",
    extractTitle: "Extracción de resultados",
    pickResult: "Seleccionar resultado en la página",
    cancelPicking: "Cancelar selección",
    preview: "Vista previa",
    targetCssSelector: "Selector CSS objetivo",
    extractMany: "Extraer todos los elementos coincidentes (many)",
    fieldsLabel: "Campos (clave → CSS)",
    addField: "+ Añadir campo",
    removeField: "Eliminar campo",
    noPreview: "Sin vista previa aún.",
    saveRecipe: "Guardar receta",
  },
};

export function getStrings(locale: Locale = DEFAULT_LOCALE): UiStrings {
  return normalizeLocale(locale) === "es" ? ES_STRINGS : EN_STRINGS;
}
