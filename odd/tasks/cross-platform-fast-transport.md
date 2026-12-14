# Cross-platform transport, faster agent round trips, compact snapshots

Make TabPilot run on Windows and macOS (not only Linux), cut agent<->browser latency, and shrink what the agent reads after each action.
Branch `feat/cross-platform-fast-transport` (from `main` 99982ab). Research and code map: L2, L3.

## Specs

S1. User goal (L1): "mejorar la velocidad de comunicacion del agente con la extension/navegador. Y en experiencia de usuario. Hay que hacer que esta extension sirva para que el agente pueda controlar cualquier navegador y de esta manera automatizar flujos".
S2. Approved proposal item 1 (L4): "Transporte multiplataforma: named pipe en Windows, socket en Unix". The MCP server <-> native host bridge must work on Windows (named pipe), macOS and Linux without `XDG_RUNTIME_DIR` (per-user private directory). It stays local-only (brief security rule: "The native host and MCP server only listen locally"), keeps the NDJSON protocol, the stale-endpoint handling and the per-call timeout, and a missing endpoint still returns the clear "TabPilot is not running" error.
S3. Approved proposal item 2 (L4): "Instalador para Windows (registro, lanzador `.cmd`) y macOS. Añadir Opera, Vivaldi y Arc." The installer registers the native host for Firefox and the Chromium family (Chrome, Chromium, Edge, Brave, Opera, Vivaldi, Arc where it applies) on Windows (HKCU registry keys + `.cmd` launcher), macOS (per-browser NativeMessagingHosts directories) and Linux (current behavior kept). An uninstall removes exactly what install wrote.
S4. Approved proposal item 3 (L4): "Test del bug de navegación por clic y su corrección." When a click (or Enter) inside a `browser_act` batch triggers a navigation, the remaining actions run on the new page after it loads, and `completedSteps` reports only actions actually executed. Never report an action as done that did not run.
S5. Approved proposal item 4 (L4): "Conexión persistente entre el servidor MCP y el host, sin abrir un socket por llamada. Inyectar el content script una sola vez, sin `ping` en cada acción." Concurrent calls on one connection are matched by request id; a dropped connection reconnects on the next call; per-call timeouts stay.
S6. Approved proposal item 5 (L4): "`browser_act` devuelve un diff del snapshot por defecto, con revisiones y referencias estables. Si el cambio es grande, devuelve el snapshot completo." Refs stay stable across snapshots of the same document; each snapshot has a revision; a diff names its base revision; when the agent's base revision is unknown or the change is large, a full snapshot is returned.
S7. Approved proposal item 6 (L4): "Modo de snapshot solo interactivo y sin `bbox` por defecto". `bbox` and non-interactive elements stay available on explicit request.

## Tasks

T1. Server runs on Windows: bridge endpoint (Windows named pipe, macOS/Linux private socket without XDG), Windows data/config dirs under `%LOCALAPPDATA%\tabpilot`, symlink/permission safety where POSIX modes and O_NOFOLLOW do not exist, platform-aware tests (S2) — worker — Risk: item 2 — commit: pending
T2. Cross-platform installer: Windows registry + `.cmd`, macOS dirs, Opera/Vivaldi/Arc, uninstall, with tests and README install docs (S3) — worker — Risk: item 5 — commit: pending
T3. Click-triggered navigation mid-batch: RED test, resume remaining actions, honest `completedSteps` (S4) — worker — commit: pending
T4. Persistent MCP<->host connection with id multiplexing + inject content script once (S5) — after T1, T3 — commit: pending
T5. Snapshot revisions, stable refs and diff-by-default in `browser_act` (S6) — after T3 — commit: pending
T6. Compact interactive-only snapshot without bbox by default; tool docs updated (S7) — with/after T5 — commit: pending

## Log

L1. User request (verbatim): "bien ahora compara esta extension y revisa proyectos similares, como playwright o ego lite browser y ve como podemos mejorar la velocidad de comunicacion del agente con la extension/navegador. Y en experiencia de usuario. Hay que hacer que esta extension sirva para que el agente pueda controlar cualquier navegador y de esta manera automatizar flujos"
L2. Competitor research (read-only): Playwright MCP extension mode + tree-shaped snapshot diffs (microsoft/playwright PR 44623), ego(lite) one-script-per-call batching, Vercel agent-browser interactive-only snapshots with `@eN` refs, Browser MCP loopback WebSocket + pairing, Chrome DevTools MCP CDP attach, Stagehand cached act/observe. No competitor covers Firefox well.
L3. Code map (read-only): bridge = new Unix socket per call at `$XDG_RUNTIME_DIR/tabpilot/host.sock` (`packages/server/src/paths.ts:27-30`, `bridge-client.ts`), no Windows transport; installer Linux-only (`install.ts`, `/bin/sh` launcher, no registry); per action `ping` + `act` messages and fixed 150 ms settle (`firefox-agent-adapter.ts`); `browser_act` returns no snapshot by default, full snapshot 150-300 elements with bbox (~15-25 KB); refs regenerated per snapshot (`live-snapshot.ts`); suspected bug: click-triggered navigation over-reports `completedSteps` (`settleAfterNav`, `live-actor.ts:493`).
L4. User approved "Perfecto adelante" on the recommendation: "empezar por la Fase 0 (sin ella no podemos ni probar aquí) y seguir con los puntos 4–6". Phase 0 = items 1-3, then items 4-6.
L5. Baseline on Windows 11 (Node 24.19, pnpm 11.1.1) at 99982ab: typecheck green; `pnpm test` 53 failed / 424 passed, all in packages/server: `listen EACCES` on a Unix socket path in %TEMP% (host, bridge-client, mcp), installer "unsupported character in path" (backslashes, `/bin/sh` launcher), POSIX mode assertions (0o700/0o600 read back as 0o666), symlink creation EPERM without Developer Mode, FIFO test, `path.join` producing backslashes in path tests. Extension tests all green.
