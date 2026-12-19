# Realtime DOM Push & Streaming Local Brain

Eliminate turn-by-turn MCP latency by pushing live DOM state from owned Agent Space tabs to the native host and adding a local streaming Brain (`browser_run_goal`) inspired by Freefall.
Branch `feat/realtime-push-brain` (from `main` 1acc605).

## Specs

S1. User request (verbatim): "siento que aun tarda demasiado la comuniacion... https://github.com/walidboulanouar/freefall explora este repo, a ver si encontramos como se comunica el agente con la herramienta para hacer todo mas instantaneo en tiempo real. Necesitamos que este conectado con lo que sucede en tiempo real con la pantalla... no a pregunta respuesta consulta respuesta, etc, eso lo hace lento, demasiado..." + "dale con las mejoras, olvidate de las 3 emisiones...".
S2. Approved scope (user choice): "Push DOM + Brain streaming (Recomendado)" — Continuous push stream Extension -> Host (`LivePageState` in RAM + reactive event subscription) and MCP tool `browser_run_goal` driven by a local streaming Brain executing compact DSL lines as the model streams.
S3. Approved LLM provider strategy (user choice): "Multi-proveedor ligero (Recomendado)" — Lightweight pure-`fetch` SSE streaming supporting Gemini (`GEMINI_API_KEY`), OpenAI-compatible (`OPENAI_API_KEY` + optional `TABPILOT_BRAIN_BASE_URL` for OpenAI/OpenRouter/Ollama/LM Studio), and Anthropic (`ANTHROPIC_API_KEY`) via environment variables only (never stored in config files, never echoed in logs or errors; API key sent in headers, never URL query strings).
S4. Approved Brain safety policy (user choice): "Passwords, 2FA y pagos/borrados (Recomendado)" — Mechanical code-enforced safety gate before every dispatched action: stops immediately with `handoff_required` on password fields, 2FA/OTP/captcha detection, and irreversible payment/purchase/delete actions (EN + ES), plus `http`/`https`-only URL enforcement and untrusted page-data fencing against prompt injection.
S5. Owned-tab isolation & push ChangeGate: continuous DOM push runs ONLY in owned Agent Space tabs (never user tabs), ignores mutations inside TabPilot's own overlay, debounces bursts, and drops pushes when the structural fingerprint (URL, loading state, elements, main text) has not changed.
S6. Compact line DSL + streaming dispatch + `StreamGuard`: the Brain parses each `\n`-terminated command line (`goto`, `click`, `fill`, `select`, `press`, `scroll`, `wait`, `handoff`, `done`) as tokens stream, resolves `@"target"` semantically against live elements or passes locators, dispatches lines sequentially while the model continues streaming, prevents duplicate execution on stream retries, and waits reactively on push state events between turns (no busy polling).
S7. Backwards compatibility & verification: all existing MCP tools (`browser_open`, `browser_snapshot`, `browser_act`, `browser_screenshot`, `browser_browsers`, recipes, etc.) keep their exact contracts; `pnpm typecheck`, full Vitest suite, `firefox-mv3` + `chrome-mv3` + server builds, and independent `gentle-ai-verify` (Risk: items 2 & 4) pass.

## Tasks

T1. Shared schemas for push state events, host live-state queries/subscriptions, and Brain goal inputs (`packages/shared`) (S2, S5, S6, S7) — worker — commit: 0f811b3 (done; 188 shared tests + typecheck)
T2. Extension continuous DOM push stream (`dom-stream.ts` with ChangeGate/debounce + `live.content.ts` + `background.ts` + `native-bridge.ts` owned-tab-only push relay) + tests (`packages/extension`) (S2, S5, S7) — worker — commit: f31f560 (done; 93 focused tests + typecheck; kept domStream alive on `hide_overlay`)
T3. Host `LiveStateStore`, push fan-out & `BridgeClient` live state / stream subscription (`live-state.ts`, `host.ts`, `bridge-client.ts`) + tests (`packages/server`) — Risk: item 4 (concurrency) — worker — commit: 91eae25 (done; 94 focused tests + typecheck)
T4. Local Streaming Brain: compact line DSL + `StreamGuard`, Mechanical Safety Gate (passwords, 2FA/captcha, payments/deletes), pure-`fetch` multi-provider SSE client (Gemini, OpenAI-compatible, Anthropic), and Streaming Brain Loop (`packages/server/src/brain/*`) + tests — Risk: item 2 (security), item 4 (concurrency) — worker — commit: a9a5183 (done; 28 Brain tests + typecheck)
T5. MCP `browser_run_goal` tool wiring (`mcp.ts`, `mcp-main.ts`), `README.md` docs, full checks (`typecheck`, `test`, `build` + `chrome-mv3`), and independent `gentle-ai-verify` (S2-S7) — worker + inline + verify — commit: 15d117b (done; S2-S7 all `met` by independent `gentle-ai-verify`; 36/36 test files, 890 passed / 31 skipped; `typecheck` + `server` + `firefox-mv3` + `chrome-mv3` builds green)

## Log

L1. User (verbatim): "siento que aun tarda demasiado la comuniacion... https://github.com/walidboulanouar/freefall explora este repo, a ver si encontramos como se comunica el agente con la herramienta para hacer todo mas instantaneo en tiempo real. Necesitamos que este conectado con lo que sucede en tiempo real con la pantalla... no a pregunta respuesta consulta respuesta, etc, eso lo hace lento, demasiado..."
L2. User (verbatim): "dale con las mejoras, olvidate de las 3 emisiones..."
L3. User answered design questionnaire (`ask_user_question`):
  - Scope: "Push DOM + Brain streaming (Recomendado)"
  - Provider: "Multi-proveedor ligero (Recomendado)"
  - Safety: "Passwords, 2FA y pagos/borrados (Recomendado)"
