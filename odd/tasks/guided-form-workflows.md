# TabPilot — Guided Auto-Learned Form Workflows & Selection Detection

Branch `feat/guided-form-workflows` (from `feat/overlay-cursor-ant-controls`).
Extends JIT auto-learning to cover **all** repeatable workflows (both `read-only` lookups and `side-effects` form/action workflows) safely, adds automatic selection-control detection in snapshots, and enforces an intuitive user-first rule for repeated/form workflows (ask whether to run all with the same/test data or customize each run and selection individually).

## Specs

S1. User request: "mmm me gustaria que tambien la extension 'aprendiera' de todos los flujos, no solo los read-only, y que por ej si tuviera que repetir flujos en formulario, establecer una regla a seguir, que sería preguntarle al usuario que datos usar y si usará los mismos en todas la veces de los flujos, o sino, indicar los datos de cada flujo." + "me parece bien, pero la extension debe detectar selecciones y preguntarle al usuario si hacerlos todos iguales con datos de prueba o todos diferente y elegir cada uno... Que sea muy intuitivo".
S2. Schema (`@tabpilot/shared`):
  - `RecipeSchema` permits `meta.source = "auto"` for both `effects: "read-only"` and `effects: "side-effects"`.
  - Strict zero-PII privacy invariant stays enforced on ALL `source: "auto"` recipes: every non-empty `fill` and `select` step value MUST contain a `{param}` placeholder.
S3. Guided Live Playbooks & Selection Rules (`@tabpilot/server`):
  - `runRecipe` (background player) STILL strictly refuses `side-effects` (`side_effects_refused`).
  - In `mcp.ts` (live mode), calling a `side-effects` recipe tool validates arguments, checks every resolved `goto` URL against `recipe.domain` (using `navigationUrlProblem` / `fillTemplate`), does NOT execute blindly in a background tab, increments `useCount`, and returns a structured `guided_live_playbook` containing:
    - `mode: "guided_live_playbook"`
    - `recipe`: `{ name, domain, effects, description }`
    - `resolvedSteps`: concrete steps with `{param}` substituted, ready for visible Agent Space execution (`browser_act`)
    - `selectionFields`: extracted `select` steps and `enum` parameters (so choices are explicit)
    - `executionRules`: explicit rules to run in visible Agent Space, ask before repeating/choosing options (same/test data vs different per run), and stop via `browser_wait_for_human` before final irreversible submit/payment.
  - `LIVE_SERVER_INSTRUCTIONS` and `toolFromRecipe` clearly enforce the intuitive selection & repetition rule (detect selections, ask the user whether to run all the same/with test data or customize each one and pick every option individually).
S4. Extension Selection Detection & Sidebar Badges (`@tabpilot/extension`):
  - `takeSnapshot` detects interactive selection controls (`select`, `combobox`, `listbox`, `radio`) and attaches `selectionFields` to `PageSnapshot` whenever present (omitted when none exist).
  - `agent-space.ts` `get_trace` includes `hasSelections` boolean when recorded steps include `select` actions.
  - Sidebar **Flows** tab distinguishes `Auto · Query` / `Auto · Consulta` (`read-only`) vs `Auto · Form` / `Auto · Formulario` (`side-effects`) vs `Manual`, with updated EN & neutral ES settings copy.
S5. Verified with Vitest + jsdom unit tests, `pnpm -r typecheck`, Firefox + Chrome MV3 builds, `web-ext lint`, host reinstall, and independent `gentle-ai-verify` (Risk: item 2).

## Tasks

T1. Shared + Server: allow parameterized `side-effects` on `source: "auto"` in `RecipeSchema`, return domain-verified `guided_live_playbook` with `selectionFields` & rules in `mcp.ts`, update `LIVE_SERVER_INSTRUCTIONS` & `toolFromRecipe` + tests (S2, S3) — inline — commit: 7660c50 (done; 264 shared+server tests)
T2. Extension: add `selectionFields` detection to `live-snapshot.ts`, `hasSelections` in `agent-space.ts` trace, and `Auto · Query` / `Auto · Form` badges + EN/ES i18n in `sidebar-controller.ts` + tests (S4) — inline — commit: 720e9de (done; 467 total tests, tsc + Firefox & Chrome builds green, `web-ext lint` 0 errors, host reinstalled)
T3. Full verification: Vitest, typecheck, Firefox + Chrome MV3 builds, `web-ext lint`, host reinstall, and `gentle-ai-verify` (Risk: item 2) (S5) — inline + verify — commit: done (`gentle-ai-verify` PASS, 0 blockers, 6/6 adversarial probes passed)

## Log

L1. User approved learning both read-only and form/side-effects workflows with automatic selection detection and intuitive same-vs-different prompting for repeated flows.
L2. Technical decisions (agent-owned):
  - Never weaken background safety: `runRecipe` continues to return `side_effects_refused` for `side-effects`. Instead, `mcp.ts` serves `side-effects` recipes as domain-validated `guided_live_playbook`s executed transparently in the visible Agent Space with human checkpoints.
  - Every resolved `goto` URL inside `guided_live_playbook.resolvedSteps` is checked against `navigationUrlProblem(url, recipe.domain)` before returning, preserving the recipe-domain security invariant.
L3. Independent `gentle-ai-verify` on `7d487f9..720e9de` (Risk: item 2) in isolated scratch clone returned **PASS** (0 blockers, 6/6 adversarial probes passed, 467/467 Vitest, tsc + Firefox & Chrome MV3 builds green). Non-blocking advisories logged for future polish (`styledControlHost` fallback on bare `<body>`, empty-state wording in `i18n.ts`).
