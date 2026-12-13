# T2 — Bridge spike: native host + Unix socket + MCP server

Brief task 2 of `docs/BRIEF.md`. Branch `feat/t2-bridge-spike` (from `feat/t1-scaffold`).
Bridge design decided in `odd/tasks/t1-scaffold.md` L2; this spike implements and proves it.

## Specs

S1. "Spike: native host + Unix socket + MCP server, proving a round trip "agent tool call → extension → reply" with a hard-coded recipe."
S2. Bridge (t1-scaffold L2): the native host, launched by Firefox via `connectNative` at background startup, listens on `$XDG_RUNTIME_DIR/recmcp/host.sock` (dir 0700); refuses to start without `XDG_RUNTIME_DIR`; removes a stale socket only after `ECONNREFUSED`; exits if another host answers. MCP servers are clients speaking NDJSON with a request `id`; the server sends only `name` + `args`; the host loads and validates the recipe from disk; `tools/list` reads disk directly; a missing socket returns a clear error; every call has a timeout.
S3. "MCP server lists recipes as tools with a JSON Schema derived from `params`." Recipes live in `~/.local/share/recmcp/recipes/<name>.json`.
S4. Security: "A recipe only runs on its recorded `domain`." "`side-effects` recipes require an explicit user confirmation in the browser before each run. The MVP may refuse to run them at all." "Return only extracted fields to the agent, never whole-page text (prompt injection risk)." "The native host and MCP server only listen locally (stdio / Unix socket)."
S5. Resolve open question 3: "Native messaging host manifest install path for Firefox on Linux: `~/.mozilla/native-messaging-hosts/<name>.json`." Also check (t1 L2) that native messaging works with the snap Firefox and whether an open native port keeps the MV3 background alive.

## Tasks

T1. Shared bridge protocol schemas + native messaging framing + NDJSON codec, with tests (S2) — inline — commit: 7d25c8d (done; 70 tests green)
T2. Server: recipe store + native host relay over the Unix socket, with tests (S2, S4) — inline — commit: 4f57b29 (done; 97 tests green)
T3. Server: MCP server (tools/list from disk, tools/call through a bridge client), with tests (S2, S3) — inline — commit: 535f655 (done; 110 tests green, stdio smoke: initialize, tools/list, bridge_unavailable)
T4. Extension background native port + host install script + live round trip in Firefox (S1, S4, S5) — inline — commit: 7070ec1 (done; 118 tests, live round trip in Firefox snap, L3-L4)

## Log

L1. User: "ADELANTE" (approving "Siguiente paso: la tarea 2 del brief, un spike con el host nativo, el socket Unix y el servidor MCP").
L2. Environment: Firefox 159 snap; xdg-desktop-portal 1.18.4 exposes `org.freedesktop.portal.WebExtensions`. MCP SDK 1.32.2 accepts zod 4; zod 4 `z.toJSONSchema` is available but the tool schema is built from `params` directly.
L3. Live round trip (Firefox 159 snap, temporary add-on via `web-ext run --firefox /snap/bin/firefox`, profile in ~/snap/firefox/common/recmcp-dev-profile): `node packages/server/dist/recmcp-install.mjs` wrote `~/.mozilla/native-messaging-hosts/recmcp.json` (open question 3: this path works for the snap too). Firefox launched the host through xdg-desktop-portal (host PPID = /usr/libexec/xdg-desktop-portal) with no permission prompt for a temporary add-on. Socket dir 0700, socket 0600. MCP stdio `tools/call spike_echo {"q":"hola desde el agente"}` returned `{"spike":true,...}` from the extension; invalid args and `../x` were refused before reaching the browser.
L4. Background liveness: the host process (and thus the native port) stayed up 3+ minutes idle and answered a call after 3 minutes of inactivity, so an open native port keeps the Firefox MV3 background alive. One host restart was seen ~20 s after the first launch (PID changed once, cause not identified: likely the initial add-on install/reload); not seen again. Follow-up: watch for it during the player work; the backoff reconnect covers it.
L5. Independent verify (gentle-ai-verify) on e0b2248..e133799: S1-S5 met. Defect D1: host close() unlinked the socket path unconditionally after draining clients (up to 100 ms), deleting the socket of a host that started meanwhile (4/4 trials; plausible cause of the L4 restart symptom). Fixed in 05a2c52 (only unlink our own inode) with a RED-first regression test; also fixed A1 (recipe files opened O_NOFOLLOW|O_NONBLOCK, must be regular files) and A4 (base dirs must be absolute). Open advisories for the player (brief task 3): A2 host/extension do not validate args against params, so the player must validate, URL-encode and re-check the final URL; A3 `format` is advertised but not enforced; A5 no host-side cap on connections/pending requests or host-side timeout; A7 the line limit only covers the incomplete tail. Unconfirmed: two hosts starting at the same instant can both unlink a stale socket.
L6. Reconnect: backoff only reset on an incoming message, so it grew across healthy sessions (observed 6 s), and one outage lasted ~2 min (likely a suspended background losing its setTimeout). Fixed: backoff restarts at 1 s after a port up ≥ 10 s, plus a 1-minute `browser.alarms` reconnect fallback (`alarms` permission). Live (rebuilt add-on): killing the host reconnected in 15.5 s, 2.6 s and 1.5 s; the first is not explained (it may be the add-on's own first-start restart seen in L4). Final MCP round trip OK.
L7. Native review lineage review-e1f803954037f249 (risk, resilience, reliability; 3 reviewer runs) APPROVED and acknowledged. Advisory, non-blocking: R3-probe-enoent (stale-socket probe exits on ENOENT if the socket vanishes between lstat and connect; same startup-race family as L5), R3-reconnect-untested (background reconnect wiring only verified live), R4-host-no-pending-cap (= A5). Left for later work.
