# T4 — Recorder & Editor Sidebar

Brief task 4 of `docs/BRIEF.md`. Branch `feat/t4-recorder-editor` (from `feat/t3-player`).
Adds the DOM recorder, result picker, recipe editor sidebar, and recipe persistence through the native messaging host.

## Specs

S1. Brief MVP S1: "Record clicks, text input, selects and navigation on one page flow." Component 1: "Recorder (content script): captures clicks, text input, selects and navigations; stores several locators per element (see Recipe format)." Locators "are tried in order: accessible role + name, label, placeholder, text, then CSS as last resort." `context` is "plain-language text kept for future AI-assisted self-repair."
S2. Brief MVP S2: "Edit a recording: name, description, parameters, result region, effects flag." Component 2: "Recipe editor (sidebar / side panel): name and describe the tool, turn typed values into parameters, pick the result region with the mouse, mark the recipe `read-only` or `side-effects`."
S3. Brief MVP S3: "Save the recipe as JSON on disk through the native host." Recipes live in `~/.local/share/recmcp/recipes/<name>.json`. Component 4: "Native messaging host: small process the browser launches; writes and reads recipe files (the extension cannot touch the filesystem) and relays run requests between the MCP server and the extension."
S4. Security (non-negotiable): "A recipe only runs on its recorded `domain`." "`side-effects` recipes require an explicit user confirmation in the browser before each run. The MVP may refuse to run them at all." "Return only extracted fields to the agent, never whole-page text (prompt injection risk)." "Never automate captchas or 2FA; pause and ask the user." "The native host and MCP server only listen locally (stdio / Unix socket)."
S5. Brief Task 4: "Recorder producing v0 recipes, then the editor sidebar." Tested with Vitest + jsdom fixtures and verified in Firefox (only installed browser).

## Tasks

T1. Shared bridge messages (`save_recipe`, `list_recipes`, `delete_recipe`, `host_response`) + Server atomic `saveRecipe`/`deleteRecipe` + Native host bidirectional handling (S3, S4) — parallel writer — commit: b51d98b (done; 168 tests in shared+server)
T2. Extension DOM recorder & locator builder: multi-locator synthesis matching `locate.ts`, event capture (click/fill/select/navigation, password redaction), result element picker with live extract preview (S1, S2, S4, S5) — parallel writer — commit: e801f6d (done; 28 new jsdom tests, 97 extension tests)
T3. Extension recipe draft/parameterizer model, bidirectional native bridge client, recording session coordinator, runtime recorder content script (S1, S2, S3, S4) — inline — commit: dc15d49 (done; 114 extension tests, WXT build + tsc green)
T4. Extension editor sidebar (`entrypoints/sidepanel/` + controller): metadata, steps, parameterization, result picker + preview, save/list/delete via native host, WXT Firefox `sidebar_action` build & tests (S2, S3, S5) — bounded writer (context backstop) — commit: bc1ea9d (done; 288 total tests, WXT build + tsc green)
T5. Live end-to-end verification in Firefox: save/list/delete via real native host, sidebar + recorder + MCP replay on local fixture site, full suite & lint (S1-S5) — inline — commit: 1b416f2 (automated checks, bundled host+MCP E2E, web-ext lint, and independent security verify PASS; interactive Firefox sidebar click-through left for live user demo in Task 5)

## Log

L1. User: "dale con todo" (approving "El siguiente paso del plan en BRIEF.md es la tarea 4: grabador (recorder) que genere recetas v0 y barra lateral del editor (editor sidebar). ¿Avanzamos con T4?").
L2. Technical decisions (agent-owned):
  - Native messaging bidirectional protocol: keep `NativeRun` (`type: "run"`) and `RunResponse` (`ok`, no `type`) unchanged for zero regressions; add extension→host requests (`type: "save_recipe" | "list_recipes" | "delete_recipe"`) and host→extension `HostResponse` (`type: "host_response"`, `ok`, `data` | `error`).
  - Disk persistence: `saveRecipe` validates against `RecipeSchema`, ensures `recipesDir` (`0o700`), rejects symlinks on target path, and writes atomically via temp file (`0o600`) + `rename`. `deleteRecipe` validates `TOOL_NAME_PATTERN` and rejects symlinks before `unlink`.
  - Security in recorder: never capture values from `input[type="password"]` (emit a warning instead); enforce single-domain recording bound to the starting tab's hostname.
  - UI stack: plain TypeScript + HTML + CSS in WXT's `entrypoints/sidepanel/` (maps to `sidebar_action` on Firefox and `side_panel` on Chromium) with no new frontend framework dependencies.
L3. Verification (T5 part 1): `./node_modules/.bin/vitest run` 288/288 passed (17 files); `pnpm -r typecheck` and `pnpm -r build` green; `web-ext lint` on `packages/extension/.output/firefox-mv3` passed with 0 errors, 0 notices (4 expected zod JIT `DANGEROUS_EVAL` warnings); installed updated host via `recmcp-install.mjs`; real bundled `recmcp-host.mjs` + `recmcp-mcp.mjs` round-trip in isolated `XDG_DATA_HOME` verified `save_recipe` (mode `0600`), `list_recipes`, immediate MCP `tools/list` discovery (`live_smoke`), and `delete_recipe`.
L4. Independent verify (`gentle-ai-verify`, Risk: item 2 security) on `43ba980..75d9396`: S1 & S3 met; S2 & S4 blocked by B1 (`onRecorderEvent` accepted stale/cross-tab `pick` and `warning` events when `tabId === null` or after `stop_picker`/`reset_draft`/`load_recipe`). Fixed RED-first in `1b416f2` (strict `tabId === null || sourceTabId !== tabId` + per-event `recording`/`picking` guards in `recorder-session.ts`; defense-in-depth `!sender.tab` check on `recmcp:sidebar` in `background.ts`; 290/290 tests green, `pnpm -r typecheck` & `pnpm -r build` green). Scoped recheck (`gentle-ai-verify` on `75d9396..1b416f2`): B1 PASS (5/5 independent probes + 15/15 suite tests). Advisories left: A2 pre-existing `recipesDir` permission/symlink check; A3 `<table><tbody><tr><th>` without `<thead>` emits null header row; A4 mid-recording URL-bar jumps don't append `goto`. Interactive Firefox GUI click-through of the sidebar/recorder remains unverified in headless mode and will be exercised live in Task 5 (S7 demo).
