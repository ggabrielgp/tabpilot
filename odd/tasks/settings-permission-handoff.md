# TabPilot — Settings (`keepTabsOpen`, Visual Toggle) & Browser Permission Prompt Handoff

Branch `feat/settings-permission-handoff` (from `feat/rebrand-tabpilot`).
Adds user-configurable settings persisted in `~/.local/share/tabpilot/config.json` + sidebar UI, and detects native browser permission prompts (geolocation & notifications) to pause and hand off to the user before continuing.

## Specs

S1. User request: "me gustaria añadir la opcion en configuracion de un check tipo que indique dejar pestaña manejada por el agente abierta, algo asi... que mas puede ser? Creo que lo que tambien seria bueno es que la herramienta identifique la pregunta de permitir o no la ubicacion, que en el caso de cinemark me preguntó y en la parte del desde donde envio de starken tambien, pero la herramienta lo ignoró y puso cualquier locacion de prueba, pero si el navegador pregunta, creo que es algo que se debería resolver antes de continuar" + approved scope ("si, adelante").
S2. Persistent Settings (`UserConfigSchema` in `@tabpilot/shared`, `config.ts`, `host.ts`, sidebar UI):
  - `locale`: `"en" | "es"` (default `"en"`).
  - `keepTabsOpen`: `boolean` (default `false`) — when true, `browser_close` (without `force: true`) releases the tab to the user and hides the overlay aura instead of closing the tab (`{ closed: false, keptOpen: true, released: true, tabId }`). Sidebar "Close space" still closes owned tabs.
  - `pauseOnBrowserPrompts`: `boolean` (default `true`) — when true, pending browser permission prompts pause the agent and alert the user.
  - `showVisualOverlay`: `boolean` (default `true`) — toggles the persistent viewport aura & cursor animations.
  - Backwards-compatible: existing `{"locale":"es"}` `config.json` parses cleanly with defaults.
S3. Browser permission prompt detection & automatic handoff (geolocation & notifications):
  - Read-only `world: "MAIN"` observer wraps `navigator.geolocation.getCurrentPosition`, `watchPosition`, and `Notification.requestPermission` (never spoofing or bypassing the browser dialog!).
  - When invoked while permission state is `"prompt"` / `"default"`, notifies the isolated content script using a per-injection closure nonce token -> triggers unified bottom-right amber badge + amber aura + `waiting_for_human` state, and causes `browser_snapshot`/`browser_act` to return `handoff_required` until the user answers Allow/Block (auto-resolved via callback/promise) or clicks Continue.
S4. Verified with Vitest + jsdom unit tests, `pnpm -r typecheck`, Firefox + Chrome MV3 builds, `web-ext lint`, and independent security verification (`gentle-ai-verify`, Risk: item 2).

## Tasks

T1. Shared + Server: extend `UserConfigSchema` (`keepTabsOpen`, `pauseOnBrowserPrompts`, `showVisualOverlay`), add optional `force` on `browser_close`, update `config.ts` & `mcp.ts` instructions/schema + tests (S2, S3) — parallel writer — commit: e76a274 (done; 256 shared+server tests)
T2. Extension DOM: create `permission-watcher.ts` (`installPermissionHook` + `createPermissionBridge` with closure nonce & auto-resolve) and add EN/ES settings & browser-prompt strings in `i18n.ts` + tests (S2, S3) — parallel writer — commit: c69b73d (done; 12 tests passing)
T3. Extension wiring & Sidebar Settings UI: wire full `UserConfig` across `agent-space.ts`, `firefox-agent-adapter.ts` (`world: "MAIN"` hook), `live.content.ts`, `background.ts`, `recorder-session.ts`, and compact Settings toggles in `sidebar-controller.ts` + `style.css` + tests (S1, S2, S3) — inline — commit: 7067999 (done; 456 total tests, tsc + Firefox & Chrome MV3 builds green)
T4. Full verification (Vitest, typecheck, Firefox+Chrome builds, `web-ext lint`, reinstall host, independent security verifier) (S4) — inline + verify — commit: done (456 tests, tsc + Firefox & Chrome MV3 builds green, `web-ext lint` 0 errors, host reinstalled, security verifier PASS 11/11 probes, 0 blockers)

## Log

L1. User: "me gustaria añadir la opcion en configuracion de un check tipo que indique dejar pestaña manejada por el agente abierta, algo asi... que mas puede ser? Creo que lo que tambien seria bueno es que la herramienta identifique la pregunta de permitir o no la ubicacion, que en el caso de cinemark me preguntó y en la parte del desde donde envio de starken tambien, pero la herramienta lo ignoró y puso cualquier locacion de prueba, pero si el navegador pregunta, creo que es algo que se debería resolver antes de continuar" -> followed by "si, adelante" approving the 3 settings (`keepTabsOpen`, `pauseOnBrowserPrompts`, `showVisualOverlay`) + `world: "MAIN"` geolocation/notification prompt observer.
L2. Technical decisions (agent-owned):
  - Never bypass or spoof native browser permission prompts: the `world: "MAIN"` wrapper strictly observes calls when `permissions.query` is `"prompt"` (or `Notification.permission === "default"`), always calls the original native method untouched, and resolves automatically when the user clicks Allow or Block.
  - Nonce isolation: the content script generates a random per-injection token (`crypto.randomUUID()` or hex), passes it into the `world: "MAIN"` function closure (never written to `window`), and verifies `event.source === window` and token equality before accepting prompt events. Same-document `init_permission_bridge` reuses the active bridge (`reused: true`) so SPA hash/pushState updates never desync the closure token.
  - `keepTabsOpen` semantics: releases ownership of the tab (`ownedTabs.delete(tabId)`) and hides the overlay (`hide_overlay`) so the user takes over seamlessly and TabPilot will no longer touch that tab.
L3. Independent security verification (`84ac196..18743c4`, Risk: item 2) in isolated `/tmp` scratch clone: PASS (0 blockers, 11/11 adversarial probes passed including Vite/WXT-minified `installPermissionHook` in clean `vm.createContext`, zero `channelToken` leaks on `window`, iframe/page `postMessage` spoofing rejection, `keepTabsOpen` ownership release, `0600` config & symlink refusal, zero XSS sinks). Three minor non-blocking advisories logged for future hardening (in-batch post-`goto` observer timing, per-feature getter `try/catch`, binding `win.postMessage` at install time).
