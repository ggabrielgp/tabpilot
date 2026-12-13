# TabPilot v2 — Live Cross-Browser Agent + Compilable Recipes

TabPilot v2 evolves from a manual recorder into a **universal live browser copilot extension** (Firefox, Chrome, Brave, Edge) paired with **zero-token compiled recipes**. Instead of forcing users into a custom Chromium fork (like Ego Lite) or filling out sidebar forms by hand, an AI agent drives the user's real browser smoothly in a dedicated **Agent Space**—and can freeze any repeatable workflow into a deterministic, ~2 s recipe.

---

## Why an Extension + Hybrid Model Beats a Custom Browser Fork

| Capability | Custom Browser Fork (e.g. Ego Lite) | TabPilot v2 (Extension + Local MCP) |
|---|---|---|
| **Browser choice** | Forces migrating to a Chromium fork | Runs in Firefox, Chrome, Brave, Edge, Zen with your real extensions, password manager & security updates |
| **Repeated tasks** | Re-runs LLM/script reasoning loops every time | **Hybrid Live → Recipe**: explore live once, compile into a typed v0 recipe (0 reasoning tokens, ~2 s replay) |
| **Prompt-injection safety** | Raw page text/DOM often leaks hidden traps | Visibility firewall (`locate.ts`) strips `display:none`, `opacity:0`, `font-size:0`, `inert`, `aria-hidden` & off-screen text before tokens reach the LLM |
| **Sensitive inputs & 2FA** | Ad-hoc pause/failure | Password fields are never read or filled; native **Human Handoff** pauses on 2FA/CAPTCHA/destructive actions until you click **Continue** |
| **Visibility & trust** | Terminal logs / opaque background tabs | **Glass-Box UI**: persistent viewport aura, smooth animated cursor, target ring, unified bottom-right status/handoff pill with instant **Pause** / **Continue**, and EN/ES UI i18n |

---

## Architecture

```text
AI Agent (pi / Claude Code / Cursor)
   │  stdio MCP:
   │    • Live tools: browser_open, browser_tabs, browser_close,
   │                  browser_snapshot, browser_act (batch), browser_screenshot,
   │                  browser_wait_for_human, browser_get_trace, browser_save_recipe
   │    • Compiled recipe tools: <recipe_name>(params...)
   ▼
MCP Server (packages/server/dist/tabpilot-mcp.mjs)
   │  NDJSON over local 0600 Unix socket ($XDG_RUNTIME_DIR/tabpilot/host.sock)
   ▼
Native Messaging Host (packages/server/dist/tabpilot-host.mjs)
   │  Length-prefixed JSON over stdin/stdout
   ▼
WXT MV3 Extension (Firefox & Chromium)
   ├── Agent Space Manager (dedicated Agent Window / owned tabs; never touches user tabs)
   ├── Live Page Agent (snapshot e1..eN + batch actor + persistent aura + cursor + unified bottom-right handoff pill + EN/ES i18n)
   ├── Recipe Player (deterministic zero-token replay)
   └── Sidebar UI (Agent live status, Pause/Continue controls, EN/ES language toggle, Tools library, Studio)
```

### Runtime Stack
- **100% TypeScript now** (`packages/shared`, `packages/server`, `packages/extension`): browsers only execute JS against the DOM, and local IPC overhead is ~1–2 ms vs 1,000–5,000 ms for LLM + network latency. One language preserves shared Zod contracts across all three layers.
- **Optional Rust host later**: because the extension↔host boundary is strict versioned JSON over Native Messaging, `packages/server` can later be swapped to a single Rust binary for zero-Node end-user distribution without changing the extension.

---

## Milestone Roadmap

### Milestone 1 — Fast Live Control + Fluid Glass-Box UX *(completed)*
1. **Shared Live Protocol & MCP Tools**: strict Zod schemas for `browser_*` commands (`open`, `tabs`, `close`, `snapshot`, `act` batch, `screenshot`, `wait_for_human`), host forwarding, and MCP tool registration alongside existing recipe tools (including MCP `image` blocks for screenshots).
2. **Hardened DOM Snapshot + Batch Actor + Visual Overlay**:
   - Compact `snapshot` returning interactive/semantic refs (`e1..eN`), visible text only (prompt-injection firewall), and redacted password values.
   - `act` batch executor (`goto`, `click`, `fill`, `select`, `press`, `scroll`, `waitFor`) with persistent viewport aura (standby / active / handoff modes), smooth animated SVG cursor, element highlight ring, click ripple, and unified bottom-right status/handoff pill with **Pause** / **Continue** controls.
   - Non-blocking & blocking `wait_for_human` handoff in the bottom-right pill (with tab title indicator) for 2FA/CAPTCHA/destructive-action handoff.
3. **Agent Space Manager & Sidebar Controls**:
   - Dedicated Agent Window (shares real browser cookies without stealing focus from the user's main window; tracks owned `tabId`s so user tabs can never be closed or hijacked).
   - Live status indicator + Pause/Continue/Close space controls in the sidebar.
4. **Live Firefox E2E + Independent Security Verification**.

### Milestone 2 — Live → Recipe Compilation, EN/ES i18n & Cross-Browser Build *(completed)*
- Record every successful live `browser_act` sequence as a candidate trace with multi-locators (`locator-builder.ts`).
- Expose `browser_get_trace` and `browser_save_recipe` + MCP `notifications/tools/list_changed` so the agent freezes any repeatable live workflow into a ~2 s deterministic tool on the spot.
- English (`en`, default) and neutral Spanish (`es`) UI localization persisted in `~/.local/share/tabpilot/config.json` (`0600`) and synced across sidebar and in-page overlay.
- Chromium target build (`pnpm --filter @tabpilot/extension build:chrome`) and `tabpilot-install.mjs` manifest installer supporting Firefox, Chrome, Chromium, Brave, and Edge.

### Milestone 3 — Domain Guardrails & Packaging
- Per-domain allowlist/blocklist & confirm-before-submit rules in the sidebar.
- Optional standalone Rust native-host + MCP binary for zero-dependency distribution.

---

## Non-Negotiable Security Rules (Preserved from v0/MVP)
- **URL boundary**: `browser_open` and `goto` accept only absolute `http(s)` URLs (blocks `file://`, `javascript:`, `about:`, `chrome://`, `moz-extension://`).
- **Tab isolation**: the agent may only inspect, act on, screenshot, or close tabs owned by the **Agent Space** (never arbitrary personal user tabs).
- **Password & secret protection**: `browser_snapshot` never returns `input[type="password"]` values; `browser_act` refuses to fill password inputs and instructs using `browser_wait_for_human`.
- **Prompt-injection firewall**: hidden/invisible DOM text is stripped from snapshots and outputs are tagged as untrusted page data.
- **No CAPTCHA / 2FA bypass**: the agent pauses via `browser_wait_for_human` and lets the human complete it.
- **Local-only IPC**: stdio MCP + `0600` Unix socket + Native Messaging only.
