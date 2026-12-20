# Zero-Config Subscription Brain & Fast Firefox Open

Enable `browser_run_goal` to run in real-time streaming using the user's already-authenticated coding-agent subscription and active model (zero extra API keys), and eliminate the 60s `browser_open` stall on Firefox.
Branch `feat/brain-subscription-zero-config` (from `feat/pill-connection-toggle` `9e5c45e`).

## Specs

S1. User request (verbatim): "se supone que usariamos la misma sus que tenemos aca conectada en esta session, no otra apikey para no complicar al usuario.." + "si dale con lo recomendado y obviamente que sea dinamico es decir si un usuario ejecuta con un agente y tiene un modelo x, la extension, el brain debe funcionar con ese modelo. Para no hacer mas lio. Todo debe funcionar perfecto y parecer magico para un usuario.."
S2. Dynamic host-agent & model inheritance: `resolveBrainProvider` inspects explicit args/env overrides first, then active host agent context (`PI_PROVIDER` / `PI_MODEL` / `PI_REASONING_LEVEL`, Claude Code `CLAUDECODE` / `ANTHROPIC_MODEL`, Antigravity `AGY_*`, Codex `CODEX_*`, and MCP `clientInfo.name` from `initialize`) so the Brain dynamically runs on the user's active provider and model without asking for separate API keys.
S3. Real-time streaming CLI backends (`agy-cli`, `claude-cli`, `codex-cli`): spawn authenticated local CLIs with `shell: false`, `windowsHide: true`, strict safe-identifier validation for `--model`/`--effort` (never starting with `-`), prompt delivered strictly over `stdin` (never argv), NDJSON live text-delta streaming into the Brain DSL loop, secret redaction on errors, and guaranteed child teardown on abort/timeout/return. For `agy-cli`, reuse a single `--input-format stream-json --output-format stream-json --disable-slash-commands` session across turns of one `runGoal` call (cleaning up in `finally`) to avoid per-turn cold starts; for `claude-cli`, strip user MCP/plugin overhead (`--tools "" --permission-mode plan --no-session-persistence --disable-slash-commands --strict-mcp-config --mcp-config '{"mcpServers":{}}'`).
S4. MCP Sampling fallback & API-key compatibility: when the connected MCP client advertises `capabilities.sampling` and no faster matching streaming CLI is available, fall back to `server.createMessage(...)` (`mcp-sampling`); if neither host CLI nor MCP Sampling is available, fall back to any auto-detected local CLI (`agy`, `claude`, `codex`) and finally existing API-key SSE (`GEMINI_API_KEY`, `OPENAI_API_KEY` + `TABPILOT_BRAIN_BASE_URL`, `ANTHROPIC_API_KEY`). All existing Mechanical Safety Gate rules (passwords, 2FA/captcha, payments/deletes, untrusted page fencing) remain strictly enforced.
S5. Fast Firefox `browser_open` without 60s timeout: eliminate stacked `waitForReady` 30s stalls and unbounded `activateStandbyAura` waits inside `case "open"` (`packages/extension/lib/agent-space.ts` and `packages/extension/lib/firefox-agent-adapter.ts`) so opening real-world sites like `starken.cl` returns promptly once interactive/loaded while still arming overlay/permission bridge cleanly.
S6. Verification & live proof: `pnpm typecheck`, full Vitest suite (`pnpm test`), `pnpm build` + `build:chrome`, independent `gentle-ai-verify` (Risk: items 2 & 4), Linux Firefox native-host reinstall, and live execution of 2 `starken.cl` emisiones via TabPilot stopping before payment with handoff.

## Tasks

T1. Shared Brain provider schema + dynamic subscription provider resolution + streaming CLI backends (`agy-cli`, `claude-cli`, `codex-cli`) + MCP Sampling fallback + `mcp.ts` wiring + `README.md` + tests (`packages/shared`, `packages/server`, `README.md`) (S1-S4, S6) — worker (Risk: items 2 & 4) — commit: a245ef0 (done; 77 focused + 28 existing brain tests + typecheck + server build)
T2. Fix Firefox `browser_open` 60s timeout (`agent-space.ts`, `firefox-agent-adapter.ts`) + focused regression tests (`packages/extension`) (S5, S6) — worker (Risk: item 4) — commit: 9bf772c (done; 92 focused tests + typecheck + firefox-mv3 & chrome-mv3 builds)
T3. Full workspace checks (`typecheck`, `test`, `build`, `build:chrome`), independent `gentle-ai-verify` (Risk: items 2 & 4), commits on `feat/brain-subscription-zero-config`, and Linux Firefox host reinstall (S6) — inline + verify — commit: in_progress
T4. Live proof: run 2 `starken.cl` emisiones (fictitious test data, stopping before payment with handoff) using the zero-config streaming Brain on Firefox (S6) — inline — commit: n/a

## Log

L1. User (verbatim): "se supone que usariamos la misma sus que tenemos aca conectada en esta session, no otra apikey para no complicar al usuario.."
L2. User (verbatim): "si dale con lo recomendado y obviamente que sea dinamico es decir si un usuario ejecuta con un agente y tiene un modelo x, la extension, el brain debe funcionar con ese modelo. Para no hacer mas lio. Todo debe funcionar perfecto y parecer magico para un usuario.."
