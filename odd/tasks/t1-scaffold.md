# T1 — Monorepo scaffold, WXT extension, shared recipe schema

Brief task 1 of `docs/BRIEF.md`. Branch `feat/t1-scaffold`.
Open question 1 (MCP server ↔ native host bridge) resolved in L2.

## Specs

S1. "Scaffold the pnpm monorepo, WXT extension (Firefox target) and the shared zod recipe schema with tests."
S2. Monorepo: pnpm workspaces (`packages/shared`, `packages/extension`; `packages/server` deferred to T2), TypeScript everywhere, Vitest.
S3. Recipe schema (zod) refines v0 as approved in L2: snake_case `name`; `domain` is a bare hostname; every `goto` URL is on `domain` or a subdomain; every `{placeholder}` references a declared param; each locator has exactly one strategy (role+name, label, placeholder, text, css) and each target at least one; ops `goto`, `fill`, `click`, `select`, `waitFor`; params `string|number|boolean` with optional `description`, `format`, `enum`; `effects` is `read-only|side-effects`; `version` is `0`. The brief example recipe must validate.
S4. Extension: WXT, Firefox MV3 build succeeds, background imports `@recmcp/shared`.

## Tasks

T1. Root workspace + `packages/shared` schema with tests (S1-S3) — inline — commit: d5cf692 (done; 31 tests green, typecheck clean)
T2. `packages/extension` WXT Firefox build (S1, S2, S4) — inline — commit: c9896de (done; firefox-mv3 build, typecheck, web-ext lint 0 errors)

## Log

L1. User: "Lee docs/BRIEF.md completo. Empieza por la tarea 1 (crear el monorepo con pnpm, la extensión con WXT para Firefox y el esquema de recetas con zod y sus tests) en una rama nueva. Antes de escribir código, confírmame el plan y resuelve la pregunta abierta 1 del brief (cómo se conectan el servidor MCP y el host de native messaging)."
L2. Plan approved ("Aprobar y empezar"). Bridge decision: Unix socket; the native host (launched by Firefox via `connectNative` at background startup) listens on `$XDG_RUNTIME_DIR/recmcp/host.sock` (dir 0700), refuses to start without `XDG_RUNTIME_DIR`, removes a stale socket only after `ECONNREFUSED`, exits if another host answers. MCP servers are clients; NDJSON with request `id`; server sends only `name` + `args`, host loads and validates the recipe from disk; `tools/list` reads disk directly; missing socket → clear error. WebSocket rejected (web pages can reach localhost WS). To verify in T2 spike: Firefox is a snap (native messaging through xdg-desktop-portal), and that an open native port keeps the Firefox MV3 background alive.
L4. Extension build: `wxt build -b firefox` → firefox-mv3 manifest with gecko id `recmcp@recmcp.local`, `data_collection_permissions: none`, min Firefox 140 / Android 142. `web-ext lint`: 0 errors, 1 warning DANGEROUS_EVAL from zod 4's JIT probe (`new Function`, disabled under MV3 CSP) — revisit before AMO packaging (e.g. `z.config({ jitless: true })` is not enough; may need zod/mini or a build-time strip). Background bundle 94 kB (full zod). Not yet loaded in a live Firefox; first real load happens in the T2 spike.
L3. TypeScript pinned to 5.9.x (7.x is the native compiler; WXT/Vite tooling compatibility unproven).
L5. Independent verify (gentle-ai-verify): S1, S2, S4 pass; S3 failed — goto host-placeholder rule bypassable when the URL lacks a literal leading `scheme://` (`https:/{x}.airlinex.com`, leading whitespace, tabs, backslashes); a param like `evil.com/` then moves the host. Fixed by requiring a literal `http(s)://` prefix, rejecting whitespace/control chars/backslashes, and rejecting braces anywhere in the authority (host, port, userinfo). 22 regression tests added (53 total, green). Advisory, not fixed: a TLD such as `com` is accepted as `domain`; plain `http:` is allowed; the player must still re-validate the final URL and URL-encode substituted values (T3).
L6. Native review (lenses risk + reliability, base 2f159a57536c3e834d4519d40ef5cc8edf09ca98, committed-only) stopped before START: managed_assets_outdated. Its continuation `gentle-ai sync --agent pi` is human-controlled (the harness refuses it from model tools). Pending: the user runs the sync, then the review is rerun over the same range.
L7. Second independent verify on 11fa02b: S3 PASS. 94 URL shapes probed (unicode whitespace, IPv6, empty authority, @/#/? tricks, percent-encoding, fullwidth); for the 20 accepted URLs, 16 adversarial param values (raw and encoded) never produced an off-domain host. Legitimate URLs (placeholders in path/query/fragment, subdomains, uppercase host, port) still pass. Advisory test gaps: unicode-whitespace and `%7B` host cases untested; tests assert the path, not the message.
L8. Native review lineage review-fa5f0015b4b071d7 (risk + reliability, 2 reviewer runs) APPROVED and acknowledged (authority burned). Advisory, non-blocking: R3-untested-waitfor-timeout (no boundary tests for waitFor.timeoutMs, param enum min(1), extract fields); R3-weak-unknown-key-assertion (strict-object test asserts only that some issue exists; nested strictness untested). Left for later work.
