# recMCP — Project brief

recMCP turns any website into MCP tools. The user performs a task once in the
browser; a browser extension records it as a declarative JSON **recipe**; a local
MCP server exposes every recipe as a tool that AI agents (Claude Code, pi,
Cursor) can call with parameters. The extension replays the recipe in the
user's own browser session and returns only the extracted data.

## Why it matters

Generic browser-control MCP servers (Playwright MCP and similar) make the agent
improvise every run: slow, token-hungry, and flaky. recMCP moves the
intelligence to **recording time**. The agent only passes parameters; replay is
deterministic, fast, cheap, and reusable. It works on sites the user is already
logged into (bank, intranet, university portal) without API keys.

## Architecture

```
User ──records──▶ Extension: Recorder ─▶ Recipe editor (sidebar)
                                              │ save
                                              ▼
Agent ──stdio MCP──▶ MCP server ◀──reads── Recipes (JSON files on disk)
                        │  ▲
          run recipe    │  │ extracted result
                        ▼  │
              Native messaging host  ◀──▶  Extension: Player ──▶ Real website
```

Components:

1. **Recorder** (content script): captures clicks, text input, selects and
   navigations; stores several locators per element (see Recipe format).
2. **Recipe editor** (sidebar / side panel): name and describe the tool, turn
   typed values into parameters, pick the result region with the mouse, mark
   the recipe `read-only` or `side-effects`.
3. **Player** (content script + background): an interpreter that executes a
   recipe step by step in a tab, waits for elements, fills inputs in a way
   framework-driven pages accept (dispatch `input`/`change` events, not only
   set `.value`), extracts the result, and reports the failing step on error.
4. **Native messaging host**: small process the browser launches; writes and
   reads recipe files (the extension cannot touch the filesystem) and relays
   run requests between the MCP server and the extension.
5. **MCP server**: launched by the agent over stdio; lists recipes as tools
   (name, description, JSON Schema built from `params`) and forwards
   `tools/call` to the extension through the native host.

Recipes live in `~/.local/share/recmcp/recipes/<name>.json`.

## Recipe format (v0, to refine in T1)

```json
{
  "version": 0,
  "name": "search_flight",
  "description": "Search flights on Airline X",
  "domain": "airlinex.com",
  "effects": "read-only",
  "params": {
    "origin": { "type": "string", "description": "Origin city" },
    "destination": { "type": "string" },
    "date": { "type": "string", "format": "date" }
  },
  "steps": [
    { "op": "goto", "url": "https://airlinex.com" },
    {
      "op": "fill",
      "target": {
        "locators": [
          { "role": "combobox", "name": "Origin" },
          { "label": "Origin city" },
          { "placeholder": "From where?" },
          { "css": "#from-input" }
        ],
        "context": "Search form, first field, next to 'Destination'"
      },
      "value": "{origin}"
    },
    { "op": "click", "target": { "locators": [{ "role": "button", "name": "Search" }] } },
    { "op": "waitFor", "target": { "locators": [{ "css": ".results" }] } }
  ],
  "extract": {
    "target": { "locators": [{ "css": ".results .flight" }] },
    "many": true,
    "fields": { "time": ".time", "price": ".price" }
  }
}
```

Locators are tried in order: accessible role + name, label, placeholder, text,
then CSS as last resort. `context` is plain-language text kept for future
AI-assisted self-repair.

## Stack (decided)

| Part | Choice | Why |
|---|---|---|
| Language | **TypeScript** everywhere | Content scripts must be JS; one language lets extension, host and server share the recipe types and validation. |
| Extension framework | **WXT** (Vite-based) | MV3, hot reload, builds Firefox and Chromium from one codebase. |
| Target browser | **Firefox first** (only browser installed), Chromium compatible | Use content scripts, not `chrome.debugger` (unavailable in Firefox). Firefox uses `sidebar_action`, Chromium `side_panel`; WXT abstracts it. |
| Recipe schema | **zod** | One schema → runtime validation + TS types + JSON Schema for MCP tools. |
| MCP server | **Node + `@modelcontextprotocol/sdk`**, stdio | Official SDK, minimal code. |
| Native host | Node script (same package family) | Shares the schema. |
| Monorepo | **pnpm workspaces** (`packages/shared`, `packages/extension`, `packages/server`) | pnpm 11 is installed. |
| Tests | **Vitest** (+ jsdom for player/recorder logic) | Same toolchain as Vite/WXT. |

Rust was considered: it cannot replace JS for content scripts (DOM access),
and WASM adds build cost without benefit here. Rust (`rmcp` crate) remains a
later option for the native host + MCP server as one distributable binary.
Not for the MVP.

## MVP scope

S1. Record clicks, text input, selects and navigation on one page flow.
S2. Edit a recording: name, description, parameters, result region, effects flag.
S3. Save the recipe as JSON on disk through the native host.
S4. MCP server lists recipes as tools with a JSON Schema derived from `params`.
S5. An agent tool call replays the recipe in Firefox with the user's session
    and returns only the extracted fields as JSON.
S6. A failed step returns an error naming the step index, op and locators tried.
S7. One end-to-end demo with a read-only recipe on a real, harmless site
    (e.g. a search on a public website).

## Security rules (non-negotiable, even in the MVP)

- A recipe only runs on its recorded `domain`.
- `side-effects` recipes require an explicit user confirmation in the browser
  before each run. The MVP may refuse to run them at all.
- Return only extracted fields to the agent, never whole-page text (prompt
  injection risk).
- Never automate captchas or 2FA; pause and ask the user.
- The native host and MCP server only listen locally (stdio / Unix socket).

## Out of scope for the MVP

AI self-repair of locators, recipe sharing, MCP discovery ("Radar"), multi-tab
flows, file uploads, iframes, Chromium store packaging.

## Open technical questions (resolve in the first spike)

1. Bridge between the agent-launched MCP server and the browser-launched native
   host: Unix socket in `$XDG_RUNTIME_DIR/recmcp.sock` (preferred) vs a
   localhost WebSocket. Note that Firefox MV3 background scripts can be
   suspended; an open native messaging port keeps them alive.
2. How the player opens the tab: reuse an existing tab on the domain or open a
   background tab and close it afterwards.
3. Native messaging host manifest install path for Firefox on Linux:
   `~/.mozilla/native-messaging-hosts/<name>.json`.

## Suggested first tasks

1. Scaffold the pnpm monorepo, WXT extension (Firefox target) and the shared
   zod recipe schema with tests.
2. Spike: native host + Unix socket + MCP server, proving a round trip
   "agent tool call → extension → reply" with a hard-coded recipe.
3. Player for `goto`, `fill`, `click`, `waitFor`, `extract`, tested on fixture
   HTML.
4. Recorder producing v0 recipes, then the editor sidebar.
5. End-to-end demo (S7) and a README with install steps (load temporary add-on
   in `about:debugging`, install native host manifest, add the MCP server to
   the agent config).
