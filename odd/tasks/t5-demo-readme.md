# T5 — End-to-End Demo (S7) & README

Brief task 5 of `docs/BRIEF.md`. Branch `feat/t5-demo-readme` (from `feat/t4-recorder-editor`).
Delivers a real public-site read-only recipe verified live in Firefox through MCP and a concise install/usage README.

## Specs

S1. Brief MVP S7: "One end-to-end demo with a read-only recipe on a real, harmless site (e.g. a search on a public website)."
S2. Brief Task 5: "End-to-end demo (S7) and a README with install steps (load temporary add-on in `about:debugging`, install native host manifest, add the MCP server to the agent config)."
S3. Security (non-negotiable): read-only recipe restricted to its recorded `domain`, returning only extracted fields as JSON (no whole-page text), no CAPTCHA/2FA automation, local-only stdio/Unix socket.

## Tasks

T1. Author & validate real public-site read-only demo recipe (`examples/wikipedia_search.json`) + schema test + live E2E replay in Firefox through MCP (S1, S3) — inline — commit: 075c92b (done; live MCP tools/list + tools/call on en.wikipedia.org returned 20 results in 3.5 s)
T2. Write `README.md` (following `cognitive-doc-design`) with quickstart, `about:debugging` load steps, native host install, agent MCP config, recording workflow, recipe schema, and security model (S2, S3) — inline — commit: this commit (done)
T3. Final verification: full test suite, typecheck, build, `web-ext lint`, live MCP replay proof (S1-S3) — inline — commit: this commit (done; 291/291 tests, typecheck, build, web-ext lint 0 errors)

## Log

L1. User: "dale!" (approving "El siguiente paso del BRIEF.md es la tarea 5: demo end-to-end en vivo en Firefox sobre un sitio público inofensivo (grabando desde la barra lateral y replaying por MCP) + README.md con instrucciones de instalación. ¿Seguimos con T5?").
L2. Live E2E proof (S7): installed `examples/wikipedia_search.json` to `~/.local/share/recmcp/recipes/wikipedia_search.json` (`0600`), loaded rebuilt `packages/extension/.output/firefox-mv3` into Firefox (`web-ext run`), ran real bundled `packages/server/dist/recmcp-mcp.mjs`: `tools/list` exposed `wikipedia_search` (`readOnlyHint: true`, required `query`), and `tools/call` with `{"query":"Model Context Protocol"}` replayed `goto` -> `fill` -> `click` -> `waitFor` -> `extract` on `https://en.wikipedia.org/wiki/Special:Search` in Firefox and returned 20 `{title, snippet}` items in 3511 ms (`isError: false`).
L3. Final checks: `pnpm test` 291/291 passed (17 files); `pnpm typecheck` green; `pnpm build` green; `web-ext lint` 0 errors, 0 notices (4 expected zod 4 warnings). `README.md` written following `cognitive-doc-design`.
