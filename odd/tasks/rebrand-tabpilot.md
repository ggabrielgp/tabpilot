# Rebrand — recMCP → TabPilot

Branch `feat/rebrand-tabpilot` (from `feat/v2-m2-compile-i18n`).
Renames the project, workspace packages, extension identity, native messaging host, IPC paths, DOM attributes, and documentation from `recMCP` / `recmcp` to `TabPilot` / `tabpilot`.

## Specs

S1. User request: "bien colocale TabPilot".
S2. Consistent canonical identifiers across all active code, configs, tests, and manifests:
  - Display name: `TabPilot`
  - Package names: `tabpilot` (root), `@tabpilot/shared`, `@tabpilot/server`, `@tabpilot/extension`
  - Extension ID (Firefox Gecko): `tabpilot@tabpilot.local`
  - Native messaging host name & manifest: `tabpilot` (`~/.mozilla/native-messaging-hosts/tabpilot.json`, Chromium `NativeMessagingHosts/tabpilot.json`)
  - Local paths: `~/.local/share/tabpilot/` (`recipes/`, `config.json`, `lib/tabpilot-host.mjs`, `bin/tabpilot-host`), `$XDG_RUNTIME_DIR/tabpilot/host.sock`
  - Bundled server binaries: `packages/server/dist/tabpilot-mcp.mjs`, `tabpilot-host.mjs`, `tabpilot-install.mjs`
  - Extension runtime messages, storage keys, globals & DOM attributes: `tabpilot:*`, `data-tabpilot-*`, `tabpilot-` CSS keyframes/classes, `__tabpilot*`
S3. Updated `README.md` and `docs/ARCHITECTURE-V2.md` reflecting TabPilot v2 (live cross-browser agent, persistent aura, unified bottom-right handoff badge, EN/ES i18n, optional compiled recipes, Firefox + Chrome/Brave/Edge install). Historical logs (`odd/tasks/t1..t5`, `v2-*`, `docs/BRIEF.md`) stay intact as project history.
S4. User's local config (`locale: "es"`) and saved recipes migrated to `~/.local/share/tabpilot/` (`0600`), new `tabpilot` native host installed, full test suite/typecheck/Firefox+Chrome builds/`web-ext lint` green, and independent verification (`gentle-ai-verify`, Risk: items 3 & 5) PASS.

## Tasks

T1. Rebrand codebase (`package.json`, `packages/shared`, `packages/server`, `packages/extension`, `AGENTS.md`, `docs/ARCHITECTURE-V2.md`, `pnpm-lock.yaml`) from recMCP to TabPilot with full tests & Firefox+Chrome builds (S1, S2) — bounded writer — commit: a993eff (done; 440/440 tests, 0 legacy matches)
T2. Rewrite `README.md` for TabPilot v2 following `cognitive-doc-design` (S3) — bounded writer — commit: ac945f9 (done; 0 legacy matches)
T3. Local migration (`~/.local/share/tabpilot/` + `tabpilot-install.mjs`), `web-ext lint`, and independent verification (`gentle-ai-verify`) (S4) — inline + verify — commit: this commit (done; PASS 0 blockers, 440/440 tests, 0 legacy matches, Firefox+Chrome builds, web-ext lint 0 errors)

## Log

L1. User: "bien colocale TabPilot" (choosing `TabPilot` from the proposed naming shortlist).
L2. Verification & local migration (T3): cleaned stale `recmcp-*.mjs` dist bundles; `./node_modules/.bin/vitest run` 440/440 passed (23 files); `pnpm -r typecheck`, `pnpm -r build` (Firefox MV3 `tabpilot@tabpilot.local`), `pnpm --filter @tabpilot/extension build:chrome` (Chrome MV3 `side_panel`), and `web-ext lint` (0 errors, 0 notices) all green; `git grep -i recmcp` returned 0 matches across source, manifests, bundles, and `README.md`. Installed Firefox native host manifest (`~/.mozilla/native-messaging-hosts/tabpilot.json` -> `~/.local/share/tabpilot/bin/tabpilot-host`) and migrated Gabriel's `~/.local/share/tabpilot/config.json` (`{"locale":"es"}`, `0600`) + 6 recipes (`0600`). Independent verify (`gentle-ai-verify`, Risk: items 3 & 5) on `f2b267b..b87057d`: **PASS** (S1–S4 all met, 0 blockers).
