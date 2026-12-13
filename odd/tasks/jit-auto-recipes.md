# TabPilot — JIT Auto-Learned Workflows (LRU Cache, Self-Healing & Simplified Sidebar)

Branch `feat/jit-auto-recipes` (from `feat/settings-permission-handoff`).
Transforms recipes from a manual record-and-save workflow into a transparent JIT compiled workflow cache: TabPilot learns repeatable `read-only` workflows automatically, enforces zero-PII parameterization and LRU/failure pruning, self-heals on site changes, and lets the user view or delete learned workflows in a simplified 2-tab sidebar.

## Specs

S1. User request: "Pero no seria bueno que los recipes funcionen de forma automatica? no que el usuario los decida guardar, sino que los pueda ver y eliminar quizas?" + "exacto vamos con eso, quizas seria bueno una autolimpieza por antiguedad? o cantidad? que conviene?..." + approved direction ("Si , me gusta ese enfoque. Adelante con ese").
S2. Schema & Config (`@tabpilot/shared`):
  - Extend `RecipeSchema` with optional `meta?: { source: "manual" | "auto", createdAt?, lastUsedAt?, useCount, failCount }` (100% backwards-compatible with existing recipes without `meta`).
  - Extend `UserConfigSchema` with `autoLearnRecipes: boolean` (default `true`, backwards-compatible with existing `config.json`).
S3. JIT Auto-Learning, Privacy Guards, LRU + Cold TTL + Self-Healing (`@tabpilot/server`):
  - Privacy & safety invariants for `source: "auto"` recipes (mechanically enforced, never prompt-only):
    - MUST be `effects: "read-only"` (`side-effects` rejected with `invalid_recipe`).
    - Every non-empty `fill` and `select` step value MUST contain a `{param}` placeholder (rejects hardcoded literal personal data/PII with `invalid_recipe`).
  - Cache retention & cleanup (`pruneAutoRecipes`):
    - Cap `source: "auto"` recipes at `MAX_AUTO_RECIPES = 20` using LRU (`lastUsedAt ?? createdAt` oldest evicted first). Manual recipes are never evicted by the auto cap.
    - Cold unused TTL: prune `source: "auto"` recipes with `useCount === 0` older than `COLD_AUTO_TTL_MS` (14 days).
    - Failure pruning: track consecutive `step_failed` / `domain_mismatch` failures via `failCount`; auto-prune `source: "auto"` recipes at `MAX_CONSECUTIVE_FAILS = 2`.
  - Self-healing & usage tracking in `mcp.ts`:
    - Successful replay increments `useCount`, resets `failCount = 0`, updates `lastUsedAt`.
    - Failed replay increments `failCount` (pruning + emitting `tools/list_changed` when threshold reached) and guides the agent to fall back to live `browser_*` and overwrite the same recipe name to self-heal.
    - Respect `autoLearnRecipes` from `config.json`: when `false`, `browser_save_recipe` for `auto` skips saving cleanly (`{ saved: false, skipped: true }`).
    - `browser_save_recipe` preserves `createdAt` and `useCount` when updating/repairing an existing recipe, resets `failCount = 0`, prunes cache, and emits `tools/list_changed`.
S4. Simplified User-First Sidebar (`@tabpilot/extension`):
  - Two primary top-level tabs: **Agent** (`agent`) and **Flows** (`recipes`) — manual Studio is collapsed behind an optional **Advanced Studio** toggle instead of cluttering the header.
  - Add 4th Settings checkbox in **Agent**: `autoLearnRecipes` (`"Auto-learn repeatable workflows"` / `"Aprender flujos repetitivos automáticamente"`).
  - **Flows** tab displays each workflow with `Auto` / `Manual` badge, domain, usage count, LRU cache note, and **Delete** action (zero `innerHTML`, EN + neutral ES).
S5. Verified with Vitest + jsdom unit tests, `pnpm -r typecheck`, Firefox + Chrome MV3 builds, `web-ext lint`, host reinstall, and independent security verification (`gentle-ai-verify`, Risk: item 2).

## Tasks

T1. Shared + Server: `RecipeMetaSchema`, `UserConfigSchema.autoLearnRecipes`, auto-recipe privacy/read-only guards, `pruneAutoRecipes` (LRU/TTL/failCount), `recordRecipeSuccess`/`recordRecipeFailure`, and `mcp.ts` JIT self-healing wiring + tests (S2, S3) — inline — commit: 2652db0 (done; 262 shared+server tests)
T2. Extension: i18n EN/ES strings, `autoLearnRecipes` toggle in Settings, simplified 2-tab sidebar (**Agent** | **Flows** + optional **Advanced Studio**), flow metadata badges & delete + tests (S4) — inline — commit: 206b2e0 (done; 462 total tests, tsc + Firefox & Chrome builds green, `web-ext lint` 0 errors, host reinstalled)
T3. Full verification: Vitest, typecheck, Firefox + Chrome MV3 builds, `web-ext lint`, host reinstall, and `gentle-ai-verify` (Risk: item 2) (S5) — inline + verify — commit: done (`ffa784e`, 465/465 tests, tsc + Firefox & Chrome builds green, `web-ext lint` 0 errors, host reinstalled, `gentle-ai-verify` PASS after B1/B2 fix & scoped recheck)

## Log

L1. User approved JIT Auto-Recipes with LRU cleanup + simplified sidebar ("Si , me gusta ese enfoque. Adelante con ese").
L2. Technical decisions (agent-owned):
  - Mechanical privacy guard: `source: "auto"` rejects `side-effects` and rejects any `fill`/`select` step with a non-empty literal lacking `{param}` so user PII (RUT, email, address) can never be hardcoded into auto-learned JSON files.
  - Retention policy: LRU cap of 20 `source: "auto"` workflows + 14-day cold TTL only for never-reused (`useCount === 0`) auto workflows + auto-prune after 2 consecutive execution failures. Manual recipes remain untouched by auto-eviction.
  - Sidebar simplification: 2 top-level tabs (`Agent` | `Flows`) with Studio available on demand via an **Advanced Studio** toggle inside `Flows`, preserving existing power-user capabilities without cluttering the default UX.
L3. First `gentle-ai-verify` on `6b11902..a131873` reported 2 security blockers in `browser_save_recipe`: B1 (caller-forged `meta.createdAt`/`useCount` could pin LRU/TTL and non-object `meta` was silently dropped) and B2 (`browser_save_recipe` could overwrite manual/legacy recipes and downgrade them to `source: "auto"`).
L4. Fixed B1, B2, A1, and A3 RED-first in `ffa784e` (465/465 tests, rebuilt Firefox + Chrome MV3, reinstalled host). Scoped `gentle-ai-verify` recheck on `a131873..ffa784e` returned **PASS** (8/8 independent B1/B2 probes passed, 0 blockers).
