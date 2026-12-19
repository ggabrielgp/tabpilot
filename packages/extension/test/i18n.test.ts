import { describe, expect, it } from "vitest";
import { DEFAULT_LOCALE, getStrings, normalizeLocale, type Locale } from "../lib/i18n.js";

describe("i18n", () => {
  it("defaults to English and normalizes unknown locales to 'en'", () => {
    expect(DEFAULT_LOCALE).toBe("en");
    expect(normalizeLocale("en")).toBe("en");
    expect(normalizeLocale("es")).toBe("es");
    expect(normalizeLocale("fr")).toBe("en");
    expect(normalizeLocale("es-AR")).toBe("en");
    expect(normalizeLocale("")).toBe("en");
    expect(normalizeLocale(undefined)).toBe("en");
    expect(normalizeLocale(null)).toBe("en");
    expect(normalizeLocale(42)).toBe("en");
    expect(normalizeLocale({})).toBe("en");
  });

  it("provides complete English overlay and sidebar strings", () => {
    const s = getStrings("en");

    // Overlay strings
    expect(s.agentActive).toBe("Agent active");
    expect(s.agentStandby).toBe("Agent standby");
    expect(s.resumedInBrowser).toBe("Ready — reply in chat to continue");
    expect(s.waitingAction).toBe("Waiting for your action");
    expect(s.pause).toBe("Pause");
    expect(s.continueBtn).toBe("Continue");
    expect(s.actionNeededTitlePrefix).toBe("🔔 [Action needed] ");

    expect(s.stepLabel(1, 3, "goto")).toBe("Step 1/3: Navigating…");
    expect(s.stepLabel(1, 3, "click")).toBe("Step 1/3: Clicking…");
    expect(s.stepLabel(2, 4, "fill")).toBe("Step 2/4: Filling…");
    expect(s.stepLabel(2, 4, "select")).toBe("Step 2/4: Selecting…");
    expect(s.stepLabel(2, 4, "press")).toBe("Step 2/4: Pressing…");
    expect(s.stepLabel(2, 4, "press", "Enter")).toBe("Step 2/4: Pressing Enter…");
    expect(s.stepLabel(3, 4, "scroll")).toBe("Step 3/4: Scrolling…");
    expect(s.stepLabel(4, 4, "waitFor")).toBe("Step 4/4: Waiting…");

    // Sidebar strings
    expect(s.sidebar.connected).toBe("Connected");
    expect(s.sidebar.hostOffline).toBe("Host offline");
    expect(s.sidebar.language).toBe("Language");
    expect(s.sidebar.tabAgent).toBe("Agent");
    expect(s.sidebar.tabTools).toBe("Flows");
    expect(s.sidebar.tabToolsCount(0)).toBe("Flows");
    expect(s.sidebar.tabToolsCount(3)).toBe("Flows (3)");
    expect(s.sidebar.tabStudio).toBe("Studio");

    expect(s.sidebar.heroIdle).toBe("Ready for your AI agent");
    expect(s.sidebar.heroRunning).toBe("Agent controlling browser");
    expect(s.sidebar.heroWaiting).toBe("Waiting for your action");
    expect(s.sidebar.heroPaused).toBe("Agent paused");
    expect(s.sidebar.closeSpace).toBe("Close space");
    expect(s.sidebar.pause).toBe("Pause");
    expect(s.sidebar.continueBtn).toBe("Continue");

    expect(s.sidebar.safetyTitle).toBeTruthy();
    expect(s.sidebar.safetyRows).toHaveLength(3);
    expect(s.sidebar.settingsTitle).toBe("Settings");
    expect(s.sidebar.settingKeepTabsOpen).toBe("Keep agent tabs open");
    expect(s.sidebar.settingKeepTabsOpenHint).toBe(
      "Release tabs to you when a task finishes instead of closing them.",
    );
    expect(s.sidebar.settingPausePrompts).toBe("Pause on browser permission prompts");
    expect(s.sidebar.settingPausePromptsHint).toBe(
      "Pause and notify when a site requests location or notifications.",
    );
    expect(s.sidebar.settingVisualOverlay).toBe("Show visual aura and cursor");
    expect(s.sidebar.settingVisualOverlayHint).toBe(
      "Display the glowing viewport frame and animated cursor while active.",
    );
    expect(s.sidebar.settingAutoLearn).toBe("Auto-learn repeatable workflows");
    expect(s.sidebar.settingAutoLearnHint).toBe(
      "Learn lookup and guided form workflows automatically (never saves personal data or passwords).",
    );
    expect(s.sidebar.badgeAuto).toBe("Auto");
    expect(s.sidebar.badgeAutoQuery).toBe("Auto · Query");
    expect(s.sidebar.badgeAutoForm).toBe("Auto · Form");
    expect(s.sidebar.badgeManual).toBe("Manual");
    expect(s.sidebar.flowUsage(0)).toBe("Not reused yet");
    expect(s.sidebar.flowUsage(1)).toBe("Used 1 time");
    expect(s.sidebar.flowUsage(3)).toBe("Used 3 times");
    expect(s.sidebar.advancedStudio).toBe("Advanced Studio");
    expect(s.browserPromptReason("geolocation")).toBe(
      "This site requested your location — choose Allow or Block in the browser prompt, then continue.",
    );
    expect(s.browserPromptReason("notifications")).toBe(
      "This site requested notification permission — choose Allow or Block in the browser prompt, then continue.",
    );
    expect(s.sidebar.savedToolsTitle).toBeTruthy();
    expect(s.sidebar.recipeDetails).toBeTruthy();
    expect(s.sidebar.saveRecipe).toBeTruthy();
  });

  it("provides clean neutral Spanish overlay and sidebar strings with zero voseo", () => {
    const s = getStrings("es");

    // Overlay strings
    expect(s.agentActive).toBe("Agente activo");
    expect(s.agentStandby).toBe("En espera");
    expect(s.resumedInBrowser).toBe("Listo — vuelve al chat para continuar");
    expect(s.waitingAction).toBe("Esperando tu acción");
    expect(s.pause).toBe("Pausar");
    expect(s.continueBtn).toBe("Continuar");
    expect(s.actionNeededTitlePrefix).toBe("🔔 [Acción requerida] ");

    expect(s.stepLabel(1, 3, "goto")).toBe("Paso 1/3: Navegando…");
    expect(s.stepLabel(1, 3, "click")).toBe("Paso 1/3: Haciendo clic…");
    expect(s.stepLabel(2, 4, "fill")).toBe("Paso 2/4: Completando…");
    expect(s.stepLabel(2, 4, "select")).toBe("Paso 2/4: Seleccionando…");
    expect(s.stepLabel(2, 4, "press")).toBe("Paso 2/4: Presionando…");
    expect(s.stepLabel(2, 4, "press", "Enter")).toBe("Paso 2/4: Presionando Enter…");
    expect(s.stepLabel(3, 4, "scroll")).toBe("Paso 3/4: Desplazando…");
    expect(s.stepLabel(4, 4, "waitFor")).toBe("Paso 4/4: Esperando…");

    // Sidebar strings
    expect(s.sidebar.connected).toBe("Conectado");
    expect(s.sidebar.hostOffline).toBe("Host desconectado");
    expect(s.sidebar.language).toBe("Idioma");
    expect(s.sidebar.tabAgent).toBe("Agente");
    expect(s.sidebar.tabTools).toBe("Flujos");
    expect(s.sidebar.tabToolsCount(0)).toBe("Flujos");
    expect(s.sidebar.tabToolsCount(2)).toBe("Flujos (2)");
    expect(s.sidebar.tabStudio).toBe("Estudio");

    expect(s.sidebar.heroIdle).toBe("Listo para tu agente de IA");
    expect(s.sidebar.heroRunning).toBe("Agente controlando el navegador");
    expect(s.sidebar.heroWaiting).toBe("Esperando tu acción");
    expect(s.sidebar.heroPaused).toBe("Agente en pausa");
    expect(s.sidebar.closeSpace).toBe("Cerrar espacio");
    expect(s.sidebar.pause).toBe("Pausar");
    expect(s.sidebar.continueBtn).toBe("Continuar");
    expect(s.sidebar.settingsTitle).toBe("Configuración");
    expect(s.sidebar.settingKeepTabsOpen).toBe("Dejar pestañas del agente abiertas");
    expect(s.sidebar.settingKeepTabsOpenHint).toBe(
      "Libera las pestañas para ti al terminar una tarea en lugar de cerrarlas.",
    );
    expect(s.sidebar.settingPausePrompts).toBe("Pausar ante permisos del navegador");
    expect(s.sidebar.settingPausePromptsHint).toBe(
      "Pausa y avisa cuando un sitio solicita ubicación o notificaciones.",
    );
    expect(s.sidebar.settingVisualOverlay).toBe("Mostrar aura y cursor visual");
    expect(s.sidebar.settingVisualOverlayHint).toBe(
      "Muestra el marco luminoso y el cursor animado mientras el agente trabaja.",
    );
    expect(s.sidebar.settingAutoLearn).toBe("Aprender flujos repetitivos automáticamente");
    expect(s.sidebar.settingAutoLearnHint).toBe(
      "Aprende flujos de consulta y formularios guiados automáticamente (nunca guarda datos personales ni contraseñas).",
    );
    expect(s.sidebar.badgeAuto).toBe("Auto");
    expect(s.sidebar.badgeAutoQuery).toBe("Auto · Consulta");
    expect(s.sidebar.badgeAutoForm).toBe("Auto · Formulario");
    expect(s.sidebar.badgeManual).toBe("Manual");
    expect(s.sidebar.flowUsage(0)).toBe("Sin reutilizar aún");
    expect(s.sidebar.flowUsage(1)).toBe("Usado 1 vez");
    expect(s.sidebar.flowUsage(3)).toBe("Usado 3 veces");
    expect(s.sidebar.advancedStudio).toBe("Estudio avanzado");

    const geoPrompt = s.browserPromptReason("geolocation");
    const notifPrompt = s.browserPromptReason("notifications");
    expect(geoPrompt).toBe(
      "Este sitio solicitó tu ubicación — elige Permitir o Bloquear en el aviso del navegador y continúa.",
    );
    expect(notifPrompt).toBe(
      "Este sitio solicitó permiso de notificaciones — elige Permitir o Bloquear en el aviso del navegador y continúa.",
    );

    // Ensure every static and dynamic Spanish string is non-empty and free of voseo
    const allStrings = `${JSON.stringify(s)} ${geoPrompt} ${notifPrompt}`;
    expect(allStrings).not.toMatch(/\b(vos|hacé|presioná|elegí|guardá|tocá|esperá|pulsá|grabá|dale|che)\b/i);
  });

  it("falls back to English if getStrings receives an invalid runtime locale", () => {
    const s = getStrings("de" as Locale);
    expect(s.agentActive).toBe("Agent active");
  });

  it("has English and neutral Spanish strings for the connection control", () => {
    const enAll = getStrings("en");
    const en = enAll.sidebar;
    expect(enAll.connectionConnectedShort).toBe("Connected");
    expect(enAll.connectionDisconnectedShort).toBe("Disconnected");
    expect(enAll.connectionUnavailableShort).toBe("Unavailable");
    expect(enAll.connectionDisconnectBtn).toBe("Disconnect");
    expect(enAll.connectionConnectBtn).toBe("Connect");
    expect(enAll.connectionRetryBtn).toBe("Retry");
    expect(en.connectionTitle).toBe("Agent connection");
    expect(en.connectionConnected).toBe("Connected to the agent");
    expect(en.connectionDisconnected).toBe("Disconnected by you");
    expect(en.connectionDisconnectedHint).toBe("The agent cannot use this browser until you connect again.");
    expect(en.connectionUnavailable).toBe("Cannot reach the agent bridge");
    expect(en.connectionCause("Native host has exited.")).toBe("Cause: Native host has exited.");
    expect(en.connectionRetryIn(2000)).toBe("Retrying in 2 s");
    expect(en.connectionDisconnectBtn).toBe("Disconnect");
    expect(en.connectionConnectBtn).toBe("Connect");
    expect(en.connectionRetryBtn).toBe("Retry now");

    const esAll = getStrings("es");
    const es = esAll.sidebar;
    expect(esAll.connectionConnectedShort).toBe("Conectado");
    expect(esAll.connectionDisconnectedShort).toBe("Desconectado");
    expect(esAll.connectionUnavailableShort).toBe("No disponible");
    expect(esAll.connectionDisconnectBtn).toBe("Desconectar");
    expect(esAll.connectionConnectBtn).toBe("Conectar");
    expect(esAll.connectionRetryBtn).toBe("Reintentar");
    expect(es.connectionTitle).toBe("Conexión con el agente");
    expect(es.connectionConnected).toBe("Conectado al agente");
    expect(es.connectionDisconnected).toBe("Desconectado por ti");
    expect(es.connectionDisconnectedHint).toBe("El agente no puede usar este navegador hasta que vuelvas a conectar.");
    expect(es.connectionUnavailable).toBe("No se puede alcanzar el puente del agente");
    expect(es.connectionCause("Native host has exited.")).toBe("Causa: Native host has exited.");
    expect(es.connectionRetryIn(2000)).toBe("Reintentando en 2 s");
    expect(es.connectionDisconnectBtn).toBe("Desconectar");
    expect(es.connectionConnectBtn).toBe("Conectar");
    expect(es.connectionRetryBtn).toBe("Reintentar ahora");
  });
});
