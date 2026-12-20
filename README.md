# TabPilot

[![Status: Pre-1.0.0](https://img.shields.io/badge/version-0.1.0--preview-blueviolet)](https://github.com/ggabrielgp/tabpilot)
[![License: MIT](https://img.shields.io/badge/license-MIT-green.svg)](LICENSE)
[![Node.js >= 24](https://img.shields.io/badge/node-%3E%3D24-339933.svg)](https://nodejs.org/)
[![MV3: Firefox & Chromium](https://img.shields.io/badge/MV3-Firefox%20%7C%20Chrome%20%7C%20Brave%20%7C%20Edge-0ea5e9.svg)](#browser-installation)

**TabPilot** is a local-first, cross-browser AI copilot extension (Firefox, Chrome, Brave, Edge) and [Model Context Protocol (MCP)](https://modelcontextprotocol.io/) server that lets AI agents drive your real browser inside an isolated **Agent Space**—transparently, safely, and with **JIT auto-learned workflows** that get faster every time you use them.

> **Pre-1.0.0 Preview (`v0.1.0`):** TabPilot is under active development. APIs, settings, and recipe formats may evolve before `1.0.0`.

---

## Visual Overview

### Live Glass-Box Control (Active Aura + Persistent Cursor + One-Click Pause)

Every action happens visibly inside a dedicated **Agent Space** window—never touching your personal tabs—with a glowing viewport aura, highlight ring, persistent agent cursor, and a unified bottom-right status pill that clearly distinguishes **active execution** from **standby**.

![TabPilot active aura, highlight ring, persistent cursor, and bottom-right status pill](docs/images/overlay-live.jpg)

### Human-in-the-Loop & Browser Permission Handoff

Whenever the agent encounters a password field, login, 2FA, CAPTCHA, irreversible checkout, or a **native browser permission prompt** (geolocation or notifications), TabPilot raises the window, shifts the aura and pill to **amber**, and pauses until you respond in the browser or reply in chat.

![TabPilot amber handoff aura and unified bottom-right waiting-for-action badge](docs/images/overlay-handoff.jpg)

### Simplified 2-Tab Sidebar (Agent Controls, Settings & Learned Flows)

The sidebar stays clean and user-first: **Agent** (live status, 4 persistent settings toggles, EN/ES language switch) and **Flows** (auto-learned workflows with `Auto · Query`, `Auto · Form`, and `Manual` badges, usage counters, LRU cache info, and one-click delete).

![TabPilot sidebar showing Agent tab with settings toggles and Learned Flows tab](docs/images/sidebar-ui.jpg)

---

## Why TabPilot?

| Capability | Typical Headless / Live Tools | TabPilot (`v0.1.0`) |
|------------|-------------------------------|---------------------|
| **Your real browser & sessions** | Separate Chromium profile, repeated logins | Runs inside your own **Firefox, Chrome, Brave, or Edge** in an isolated **Agent Space** window |
| **Transparency & takeover** | Black-box or no live stop | Living aura, persistent cursor, honest **Active / Standby / Waiting** pill, instant **Pause** & **Continue** |
| **Native permission prompts** | Ignored or timed out | Read-only `world: "MAIN"` observer detects geolocation & notification prompts without spoofing or bypassing them |
| **Repeated tasks speed** | 15–30 s & 5–10 LLM turns every time | **JIT Auto-Learned Workflows**: `Auto · Query` replays in ~2 s (~0 tokens); `Auto · Form` returns a guided Agent Space playbook |
| **Security & privacy** | Cloud relays or raw DOM leaks | 100% local (private per-user Unix socket, or an unguessably named pipe on Windows), password refusal, prompt-injection visibility firewall, zero hardcoded PII in auto-learned flows |

---

## Benchmark: TabPilot vs Alternatives (2026)

A straightforward, jargon-free comparison of **TabPilot** against the most popular browser-automation extensions and MCP tools, based on live tests on Firefox (`159`) and public 2026 documentation.

### Live Test Highlights (Firefox, Zero Extra API Keys)

| Real-World Test | Observed Result |
|---|---|
| Open a heavy production site (`starken.cl/preemision`) | **4.6 s** (down from 60 s timeout) |
| Search & navigate end-to-end on Wikipedia | **28.5 s** · 4 turns · 0 errors (smooth cursor + trail) |
| Live shipping quote (`starken.cl/cotizador`) | **70.9 s** · 25 steps · exact branch & home rates |
| Multi-order production flow (`starken.cl`, 2 shipments) | **2 orders created in cart**, automatically paused before payment (`handoff_required`) |
| Extra API keys required | **0** — dynamically inherits your active agent subscription and fast model |

### Side-by-Side Comparison

| Tool | Browsers | Uses Your Real Sessions | No Extra API Key | Mechanical Safety Gate | Compiled Fast Recipes |
|------|----------|-------------------------|------------------|------------------------|-----------------------|
| **TabPilot** | ✅ Firefox + Chromium (MV3) | ✅ Yes (isolated Agent Space) | ✅ Yes (auto subscription + fast model) | ✅ Yes (passwords, 2FA, payments) | ✅ Yes (~3–5 s replay) |
| **BrowserMCP** | ⚠️ Chrome only | ✅ Yes (active tabs) | ✅ Uses host agent | ❌ Basic | ❌ No |
| **Claude in Chrome** | ⚠️ Chrome only | ✅ Yes (active tabs) | ⚠️ Locked to Claude plan | ⚠️ Prompt approvals | ❌ No |
| **Playwright MCP** | ✅ Chromium, Firefox, WebKit | ❌ Clean profile by default | ✅ Uses host agent | ⚠️ Separate browser only | ⚠️ External scripts |
| **Chrome DevTools MCP** | ⚠️ Chrome only (CDP) | ⚠️ Dedicated / manual attach | ✅ Uses host agent | ❌ Debugger only | ❌ No |
| **Browser Use (MCP)** | ⚠️ Chrome / Chromium | ⚠️ Optional persistent / cloud | ❌ Own API key or paid cloud | ⚠️ Configurable | ❌ No |
| **Freefall** | ⚠️ Any (macOS screen vision) | ✅ Yes (live screen) | ⚠️ API key / Ollama | ⚠️ Visual dry-run | ❌ No |

### Where TabPilot Leads Today

- **True Firefox + Chromium support with your real sessions:** Most companion extensions are Chrome-only. TabPilot runs natively in Firefox and Chromium while isolating automation inside its own **Agent Space** window.
- **Zero-config, no vendor lock-in:** Reuses your active coding-agent subscription (`agy`, `claude`, `codex`, or MCP Sampling) and automatically picks the fastest available model with silent fallback.
- **Safety enforced in code + compiled speed:** Hard mechanical stops before passwords, 2FA, CAPTCHAs, and payments—plus repeatable workflows compile into local recipes that replay in seconds.

### Current Gaps (Honest Roadmap)

- **Visual fallback for non-accessible grids:** Vision-first agents (like Browser Use) handle image-only cards or `<canvas>` widgets better today; selective screenshot fallback in the Brain is a planned next step.
- **One-click store distribution:** Publishing signed builds to **Firefox Add-ons (AMO)** and the **Chrome Web Store** will remove the manual `about:debugging` setup step.
- **Cross-origin iframes & headless CI:** Playwright MCP remains stronger for headless CI test suites and complex multi-iframe flows.
- **Deep frontend diagnostics:** Chrome DevTools MCP remains the right tool for network waterfalls, memory profiling, and Lighthouse audits.

---

## Key Features

- **Isolated Agent Space:** Agents can only read, act on, screenshot, or close tabs opened inside the Agent Space. Your personal tabs are unreachable (`tab_not_owned`).
- **JIT Auto-Learned Workflows (`Auto · Query` & `Auto · Form`):**
  - **Read-only queries** (`Auto · Query`): automatically compiled into deterministic MCP tools that run in ~2 s with near-zero tokens.
  - **Form & side-effect workflows** (`Auto · Form`): never executed blindly in a background tab (`side_effects_refused`). Instead, they run as **guided live playbooks** in your visible Agent Space with pre-tested selectors and mandatory human review before final submission or payment.
  - **Automatic LRU Cache & Self-Healing:** Keeps up to 20 auto-learned workflows (LRU), prunes never-reused auto flows after 14 days, auto-prunes broken flows after 2 consecutive failures, and guides the agent to fall back to live mode and self-repair them.
  - **Zero-PII Guarantee:** Mechanically enforced by `RecipeSchema`—every non-empty `fill` and `select` value in an auto-learned workflow must be parameterized with `{param}`.
- **Automatic Selection Detection:** `browser_snapshot` detects visible dropdowns, comboboxes, listboxes, and radio groups (`selectionFields`)—including custom Ant Design / MUI styled checkboxes and options—so the agent asks intuitively whether to fill repeated runs identically or customize each one.
- **Persistent Settings (EN / ES):**
  - **Keep agent tabs open** — releases finished tabs to you with the overlay removed instead of closing them.
  - **Pause on browser permission prompts** — pauses and alerts you when a site requests location or notifications.
  - **Show visual aura and cursor** — toggles the glowing frame and cursor animations on or off in real time.
  - **Auto-learn repeatable workflows** — toggles automatic JIT workflow learning.
  - **EN / ES Language Switch** — defaults to English (`en`) with instant neutral Spanish (`es`) switching synced between sidebar and in-page overlay.

---

## Architecture

```mermaid
flowchart LR
  AI["AI Agent (Claude / Pi / Cursor)"] -->|MCP over stdio| MCP["MCP Server (tabpilot-mcp)"]
  MCP -->|"One persistent connection: private Unix socket or Windows named pipe"| HOST["Native Host (tabpilot-host)"]
  MCP -->|Reads learned flows| STORE[("~/.local/share/tabpilot\nconfig.json & recipes/")]
  HOST -->|Saves config & recipes| STORE
  HOST <-->|Native Messaging JSON| BG["Extension Background (MV3)"]
  SIDEBAR["Sidebar UI (Agent & Flows)"] <-->|Pause, Continue, Settings| BG
  BG --> SPACE["Agent Space Coordinator"]
  SPACE -->|Injects on owned tabs only| LIVE["Live Actor + Visual Overlay"]
  SPACE -->|Injects with closure nonce| HOOK["Permission Observer (world: MAIN)"]
  HOOK -.->|Nonce-checked postMessage| LIVE
  LIVE <-->|Visible DOM only| SITE["Target Website"]
```

All state stays strictly on your machine:
- Config & learned workflows: `~/.local/share/tabpilot/` (`0700` dir, `0600` files, atomic writes, symlinks refused).
- IPC bridge between the MCP server and the native host (local only, no TCP port opened):
  - **Linux / macOS:** a Unix socket, `$XDG_RUNTIME_DIR/tabpilot/host.sock` when `XDG_RUNTIME_DIR` is set (typical on Linux). Without it (macOS, minimal Linux) the host falls back to a private per-user directory, `$TMPDIR/tabpilot-<uid>/host.sock` (`os.tmpdir()` when `TMPDIR` is unset). The directory is created `0700` and the socket `0600`; both the host and the MCP server verify that the directory is a real directory owned by you (the host tightens it, the client refuses one writable by others) before using it, so there is never a bare shared path such as `/tmp/host.sock`.
  - **Windows:** a named pipe with an unpredictable name, `\\.\pipe\tabpilot-<32 random hex digits>`, created fresh every time the host starts (Node creates it with the default pipe ACL, which gives other users at most read access, and refuses remote clients). The host publishes the name in an endpoint file, `%LOCALAPPDATA%\tabpilot\run\endpoint`, which lives in your user profile and so inherits its user-only ACL (you, SYSTEM and administrators). The MCP server reads that file (refusing symlinks, junctions and anything that is not a TabPilot pipe name) and connects to the pipe it names. A predictable pipe name would let another local process start first and receive your agent's commands; with a random name and a private endpoint file it cannot. A missing or stale endpoint file means TabPilot is not running, and a second host refuses to start while the endpoint names a live one. The host removes the file on exit only if it still names its own pipe.
  - **One persistent connection:** the MCP server does not open a socket per call. It connects lazily on the first call and keeps that single connection for the whole session, multiplexing calls on it by request id (replies are matched by id, so concurrent calls may be in flight and answered out of order; messages stay newline-delimited JSON). Every (re)connect resolves the endpoint again and repeats the checks above (private-directory ownership on Unix; endpoint file validation on Windows), so a host that restarted, on Windows with a new random pipe name, is picked up automatically. If the connection drops (browser closed, host restarted), the calls in flight fail with `extension_unavailable` or `bridge_unavailable` and the next call reconnects. Each call keeps its own timeout (60 s by default, longer for `browser_wait_for_human`), and a reply that arrives after its call timed out is discarded without affecting other calls. The idle connection never keeps the MCP server process alive, and closing the MCP server closes it.

---

## Browser Installation

### Prerequisites

- **OS:** Windows 10/11, macOS or Linux. The installer registers the native messaging host on each OS (see [What the installer writes](#what-the-installer-writes)). Linux (Ubuntu/Debian) is the most tested platform; the MCP server and native host run on Windows (named pipe), macOS and Linux (Unix socket), see [Architecture](#architecture).
- **Runtime:** Node.js `>= 24` and `pnpm` `11`.
- **Browser:** Firefox `>= 140` (primary target), or a Chromium-based browser (Google Chrome, Brave, Microsoft Edge, Chromium, Opera, Vivaldi, and Arc on macOS).

### Step 1 — Clone and build

```bash
git clone https://github.com/ggabrielgp/tabpilot.git
cd tabpilot
pnpm install
pnpm build
```

If you are installing on a **Chromium-based browser** (Chrome, Brave, Edge, Chromium, Opera, Vivaldi, Arc), also build the Chromium MV3 bundle:

```bash
pnpm --filter @tabpilot/extension build:chrome
```

---

### Option A — Firefox (Recommended / Primary Target)

1. **Install the Native Messaging host:**
   ```bash
   node packages/server/dist/tabpilot-install.mjs
   ```
   The command is the same on Windows (PowerShell or cmd), macOS and Linux. It pins the Node binary that runs it, so run it with the Node you want TabPilot to use.
   - **Linux:** installs `~/.local/share/tabpilot/bin/tabpilot-host` and registers `~/.mozilla/native-messaging-hosts/tabpilot.json` for `tabpilot@tabpilot.local`. *(Works with both native Firefox and Ubuntu's **Firefox Snap**, which bridges native messaging via `xdg-desktop-portal`.)*
   - **macOS:** same launcher location; manifest in `~/Library/Application Support/Mozilla/NativeMessagingHosts/tabpilot.json`.
   - **Windows:** installs `%LOCALAPPDATA%\tabpilot\bin\tabpilot-host.cmd`, writes `%LOCALAPPDATA%\tabpilot\manifests\firefox.json` and registers it under `HKCU\Software\Mozilla\NativeMessagingHosts\tabpilot` (no administrator rights needed).

2. **Load the extension in Firefox:**
   - Open `about:debugging#/runtime/this-firefox`.
   - Click **Load Temporary Add-on…** and select:
     `packages/extension/.output/firefox-mv3/manifest.json`
   - Open `about:addons` → **TabPilot** → **Permissions** and enable **Access your data for all websites**.

3. Click the **TabPilot** toolbar icon to open the sidebar and confirm the badge reads **Connected**.

---

### Option B — Google Chrome

1. **Load the unpacked extension first** (to get its 32-character extension ID):
   - Open `chrome://extensions`.
   - Enable **Developer mode** (top right).
   - Click **Load unpacked** and select `packages/extension/.output/chrome-mv3`.
   - Copy the **ID** shown on the TabPilot card (32 lowercase letters `a–p`).

2. **Install the Native Messaging host for Chrome:**
   ```bash
   node packages/server/dist/tabpilot-install.mjs --browser chrome --extension-id <32-char-id>
   ```
   This writes the Chrome manifest (see the table in [What the installer writes](#what-the-installer-writes)).

3. Reload the extension in `chrome://extensions` and click the **TabPilot** toolbar icon to open the side panel (**Connected**).

---

### Option C — Brave

> **Important (Ubuntu / Linux Snap users):** Use Brave's **official native `.deb` / APT package**, not the community Snap package. Unlike Firefox Snap, Brave Snap runs under strict confinement without a WebExtensions native-messaging portal and blocks launching local Node hosts.

1. Open `brave://extensions`, enable **Developer mode**, click **Load unpacked**, and select `packages/extension/.output/chrome-mv3`.
2. Copy the 32-character extension ID.
3. Install the Native Messaging host for Brave:
   ```bash
   node packages/server/dist/tabpilot-install.mjs --browser brave --extension-id <32-char-id>
   ```
   This writes the Brave manifest (see the table in [What the installer writes](#what-the-installer-writes)).
4. Reload the extension in `brave://extensions` and verify the side panel shows **Connected**.

---

### Option D — Microsoft Edge, Chromium, Opera, Vivaldi or Arc

Follow the same unpacked load steps in `edge://extensions` (`chrome://extensions` for Chromium, `opera://extensions`, `vivaldi://extensions`, `arc://extensions`), copy the 32-character extension ID, and run:

```bash
# Microsoft Edge
node packages/server/dist/tabpilot-install.mjs --browser edge --extension-id <32-char-id>

# Chromium
node packages/server/dist/tabpilot-install.mjs --browser chromium --extension-id <32-char-id>

# Opera / Vivaldi
node packages/server/dist/tabpilot-install.mjs --browser opera --extension-id <32-char-id>
node packages/server/dist/tabpilot-install.mjs --browser vivaldi --extension-id <32-char-id>

# Arc (macOS only)
node packages/server/dist/tabpilot-install.mjs --browser arc --extension-id <32-char-id>
```

---

### What the installer writes

The launcher pins the absolute path of the Node binary that ran the installer; a copy of the bundled host is stored next to it so the install survives rebuilds. The data directory is `%LOCALAPPDATA%\tabpilot` on Windows (`XDG_DATA_HOME` is ignored there, so the host Firefox starts and an MCP server started from any shell always agree) and `$XDG_DATA_HOME/tabpilot` (default `~/.local/share/tabpilot`) on macOS and Linux; the installer and the server compute it with the same code. On Windows the `.cmd` launcher refers to the host relative to itself (`%~dp0..\lib\tabpilot-host.mjs`), so a profile path with accents such as `C:\Users\José` works; a Node binary whose own path is not ASCII makes the launcher run `chcp 65001` first. Paths with quotes, newlines, `$`, backticks or backslashes (POSIX), or quotes, `%`, `!` or control characters (Windows), are refused because they would break the launcher.

| Browser | Linux manifest dir (under `~/.config` or `$XDG_CONFIG_HOME`) | macOS manifest dir (under `~/Library/Application Support`) | Windows registry key (HKCU; value = manifest path) |
|---------|------|------|------|
| Firefox | `~/.mozilla/native-messaging-hosts/` | `Mozilla/NativeMessagingHosts/` | `Software\Mozilla\NativeMessagingHosts\tabpilot` |
| Chrome | `google-chrome/NativeMessagingHosts/` | `Google/Chrome/NativeMessagingHosts/` | `Software\Google\Chrome\NativeMessagingHosts\tabpilot` |
| Chromium | `chromium/NativeMessagingHosts/` | `Chromium/NativeMessagingHosts/` | `Software\Chromium\NativeMessagingHosts\tabpilot` |
| Edge | `microsoft-edge/NativeMessagingHosts/` | `Microsoft Edge/NativeMessagingHosts/` | `Software\Microsoft\Edge\NativeMessagingHosts\tabpilot` |
| Brave | `BraveSoftware/Brave-Browser/NativeMessagingHosts/` | `BraveSoftware/Brave-Browser/NativeMessagingHosts/` | Chrome key (shared) |
| Opera | `opera/NativeMessagingHosts/` | `com.operasoftware.Opera/NativeMessagingHosts/` | Chrome key (shared) |
| Vivaldi | `vivaldi/NativeMessagingHosts/` | `Vivaldi/NativeMessagingHosts/` | Chrome key (shared) |
| Arc | not available | `Arc/User Data/NativeMessagingHosts/` | not available |

On Windows the manifests live in `%LOCALAPPDATA%\tabpilot\manifests\` (`firefox.json`, `chrome.json`, `chromium.json`, `edge.json`). Brave, Opera and Vivaldi read the Chrome key, so they share the Chrome manifest: installing one of Chrome/Brave/Opera/Vivaldi replaces the extension ID allowed by the others. Use one browser from that group, or load the extension so it gets the same ID in each.

### Uninstall

```bash
node packages/server/dist/tabpilot-install.mjs --uninstall                    # Firefox (default)
node packages/server/dist/tabpilot-install.mjs --uninstall --browser chrome   # any other target
```

This removes that browser's manifest and, on Windows, its registry key (only when it still points at TabPilot's manifest). The launcher and the copied host are shared by all browsers, so they are removed only once no other browser is installed. Recipes and config in the data directory are never touched.

> **Note:** Currently one browser owns the bridge endpoint (the Unix socket, or the Windows endpoint file and its pipe) at a time. If you install TabPilot in multiple browsers, keep only the active browser connected while running MCP sessions.

---

## Connect to Your MCP Client

Add `tabpilot` as a `stdio` MCP server in **Claude Code**, **Cursor**, **Claude Desktop**, or **Pi** (replace `/ABSOLUTE/PATH/TO/tabpilot` with your local path):

```json
{
  "mcpServers": {
    "tabpilot": {
      "command": "node",
      "args": ["/ABSOLUTE/PATH/TO/tabpilot/packages/server/dist/tabpilot-mcp.mjs"]
    }
  }
}
```

### Quick verification checklist

- [ ] The **TabPilot** sidebar opens and shows **Connected**.
- [ ] Your AI client lists the 10 built-in `browser_*` tools.
- [ ] Asking your agent to open a site opens a dedicated **Agent Space** window with the visual overlay and persistent cursor.

---

## Built-in MCP Tools

| Tool | Purpose | Key arguments |
|------|---------|---------------|
| `browser_open` | Open an `http(s)` URL in Agent Space (also returns `matchingRecipes` if learned flows exist for that domain) | `url`, `newTab?` |
| `browser_tabs` | List tabs owned by Agent Space | — |
| `browser_close` | Close an owned tab (or release it cleanly if **Keep agent tabs open** is enabled unless `force: true`) | `tabId`, `force?` |
| `browser_release` | Release an owned tab back to the user WITHOUT closing it (removes overlay and drops agent ownership when a task is done) | `tabId?` |
| `browser_snapshot` | Capture a full, compact snapshot (visible interactive elements with stable refs `e1..eN`, a `revision`, and detected `selectionFields`) through the visibility firewall; it becomes the base for the diffs `browser_act` returns | `tabId?`, `maxElements?`, `includeText?`, `includeBbox?`, `interactiveOnly?`, `mode?` (`"compact"` \| `"full"`) |
| `browser_act` | Execute 1–20 batched actions (`goto`, `click`, `fill`, `select`, `press`, `scroll`, `waitFor`) with reactive SPA settle; replies with a snapshot **diff** by default | `actions`, `tabId?`, `visual?`, `snapshotAfter?` (`true` \| `"diff"` \| `"full"` \| `false`), plus the snapshot options above |
| `browser_screenshot` | Capture a JPEG screenshot of an owned tab | `tabId?`, `quality?` |
| `browser_wait_for_human` | Raise the browser window and switch the aura/badge to amber for login, 2FA, CAPTCHA, or confirmation | `reason`, `mode?` (`"notify"` \| `"block"`), `tabId?`, `timeoutMs?` |
| `browser_get_trace` | Retrieve recorded multi-locator steps and `hasSelections` from an Agent Space tab | `tabId?` |
| `browser_save_recipe` | Validate and save a parameterized JIT workflow (`read-only` or `side-effects`), enforcing LRU & emitting `tools/list_changed` | `recipe` |
| `browser_run_goal` | Run a multi-step browser goal autonomously in real time via the local streaming Brain over live DOM push state (eliminating turn-by-turn MCP latency) | `goal`, `url?`, `tabId?`, `browser?`, `maxTurns?`, `maxSeconds?`, `provider?`, `model?`, `effort?` |

### Real-Time DOM Push & Local Streaming Brain (`browser_run_goal`)

For multi-step tasks where turn-by-turn MCP round-trips feel slow, owned Agent Space tabs continuously push structural DOM updates (guarded by an owned-tab-only `ChangeGate` and debounce) into the native host's in-RAM live state store. Calling `browser_run_goal` runs TabPilot's local streaming Brain directly over that live push stream: it streams compact single-line DSL actions as the model generates tokens, dispatches them sequentially while the model continues streaming, and waits reactively on push events between turns instead of polling.

**Zero-config provider resolution (no extra API key required when running under a coding agent):**

1. **Explicit override:** `provider` / `model` tool arguments or `TABPILOT_BRAIN_PROVIDER` / `TABPILOT_BRAIN_MODEL`.
2. **Active host agent & model inheritance:** detects the current agent environment (`PI_PROVIDER` / `PI_MODEL` / `PI_REASONING_LEVEL`, Claude Code `CLAUDECODE` / `ANTHROPIC_MODEL`, Antigravity `AGY_*`, Codex `CODEX_*`, and MCP `clientInfo.name`) and streams directly through the matching authenticated local CLI (`agy-cli`, `claude-cli`, or `codex-cli`).
   - `agy-cli` keeps one persistent `--input-format stream-json --output-format stream-json` session warm across turns of a single goal.
   - `claude-cli` disables tools, session persistence, slash commands, and MCP config to stay fast and isolated.
   - All CLI invocations use `shell: false`, strict `--model`/`--effort` identifier validation, and send prompts strictly over `stdin`.
3. **MCP Sampling fallback:** when the connected MCP client advertises `capabilities.sampling`, uses `server.createMessage(...)` (`mcp-sampling`).
4. **Local CLI auto-detection:** falls back to any installed CLI on `PATH` (`agy` → `claude` → `codex`).
5. **API-key SSE fallback (environment variables only — never stored in config files, never echoed in logs or errors):**

| Environment variable | Purpose |
|----------------------|---------|
| `TABPILOT_BRAIN_PROVIDER` | Optional explicit backend (`auto`, `agy-cli`, `claude-cli`, `codex-cli`, `mcp-sampling`, `gemini`, `openai`, or `anthropic`) |
| `TABPILOT_BRAIN_MODEL` | Optional model override for the selected backend |
| `AGY_BIN` / `CLAUDE_BIN` / `CODEX_BIN` | Optional binary path overrides for `agy`, `claude`, or `codex` CLIs |
| `GEMINI_API_KEY` | Google Gemini API key fallback (default model: `gemini-2.5-flash`, sent via `x-goog-api-key` header) |
| `OPENAI_API_KEY` | OpenAI-compatible API key fallback (default model: `gpt-4o-mini`, sent via `Authorization: Bearer` header) |
| `ANTHROPIC_API_KEY` | Anthropic API key fallback (default model: `claude-3-5-haiku-latest`, sent via `x-api-key` header) |
| `TABPILOT_BRAIN_BASE_URL` | Optional `http(s)` base URL for OpenAI-compatible endpoints (e.g., OpenRouter, Ollama, LM Studio) |

**3-layer fast-model selection & silent fallback:**

1. **Agent hint:** the calling agent can pass `model` (and optional `effort`, e.g. `"low"` or `"medium"`) when it knows a faster model slug in the current subscription (`helium`, `flash`, `haiku`, `mini`).
2. **Automatic fast-model discovery:** when `model` and `TABPILOT_BRAIN_MODEL` are omitted, TabPilot queries `agy models` (cached in memory for 5 minutes) to pick the fastest available `agy-cli` base slug (`helium` → `hydrogen` → `flash` → `mini`/`lite`/`fast`), uses the stable `haiku` alias for `claude-cli` (default effort `"medium"`), and sends `speedPriority: 1` (`costPriority: 0.7`, `intelligencePriority: 0.5`) for `mcp-sampling`.
3. **Silent turn-1 fallback:** if a hinted or auto-selected fast model fails on turn 1 before any browser action executes, TabPilot silently retries once with the inherited session model / CLI default and reports the model that actually ran.

**Mechanical safety gate (always enforced in code before every turn and every action):**
- **Passwords & payment fields:** Refuses filling password, PIN, CVV/CVC, or card inputs and stops immediately with `status: "handoff_required"`.
- **2FA / OTP / CAPTCHA:** Detects verification and anti-bot challenges on the live page before calling the model and pauses with `handoff_required`.
- **Irreversible payments & account deletions:** Blocks clicking or submitting checkout/payment/account-deletion buttons (EN & ES) and raises the browser handoff alert with `handoff_required`.
- **URL & prompt-injection boundaries:** Enforces `http(s)`-only navigation and wraps all page content in `<<<UNTRUSTED PAGE DATA>>>` fences.

### Snapshots: compact, stable refs, diffs by default

To keep each agent turn small, snapshots are **compact** by default and `browser_act` does not resend the whole page after every batch.

- **Compact by default:** only interactive elements (links, buttons, fields, selects, contenteditable, ARIA widgets), no `bbox`, empty fields omitted. Pass `mode: "full"` to get headings, `bbox` and every field (same as `includeBbox: true` + `interactiveOnly: false`), or pick one option at a time: `includeBbox` (adds each element's `{x,y,w,h}`), `interactiveOnly: false` (also lists headings), `includeText` (visible page text, capped at about 4000 characters; on by default for full snapshots, off for diffs), `maxElements` (1–300, default 150).
- **Stable refs and revisions:** refs (`e1..eN`) stay the same across snapshots of the same document, so a ref from an earlier snapshot is still valid after a diff. Every snapshot carries a `revision` number.
- **`snapshotAfter` on `browser_act`:** `true` or `"diff"` (the default) returns a diff against the last snapshot you received for that tab; `"full"` always returns a full snapshot; `false` returns no snapshot.
- **Diff shape:** `kind: "diff"`, `baseRevision` (the snapshot it applies to), `revision`, and `added` (full elements), `removed` (refs) and `changed` (ref plus only the changed fields; `null` means the field is gone). Refs not mentioned are unchanged. A diff carries no page text unless you pass `includeText: true`, and it does not repeat `selectionFields` (selects appear as elements).
- **Full snapshot fallback:** when the page navigated, your base revision is unknown or stale, or the change is large, `browser_act` returns a full snapshot instead (no `kind`, with `elements`). Call `browser_snapshot` any time you need the whole page again.
- **Navigation inside a batch:** a click on a link, a submit button, or `press Enter` in a form field that loads a new page makes `browser_act` wait for the new document and run the remaining actions there; `completedSteps` counts only actions that actually ran.
- **Late renders:** the diff is taken once the DOM has been quiet for a short moment. Content that appears later (lazy panels, delayed fetches) can be missing from it: add a `waitFor` action for the element you expect, or call `browser_snapshot`.

---

## Security & Privacy Model

- **Local-only transport:** No cloud proxy, no telemetry, no remote storage (`data_collection_permissions: none`).
- **Strict tab isolation:** Every browser command verifies `ownedTabs.has(tabId)`; personal tabs are never accessed.
- **Password protection:** Password inputs are redacted from snapshots, refused during `fill` (`handoff_required`), and never recorded in traces or workflows.
- **Prompt-injection firewall:** Hidden elements (`display: none`, `visibility: hidden`, `opacity: 0`, `font-size: 0`, `inert`, `aria-hidden`, zero-size, off-screen, zero-clipped mirrors) are stripped from snapshots and extraction.
- **Read-only permission observer:** Geolocation and notification detection injects a self-contained `world: "MAIN"` observer with a per-tab closure-only nonce token (never written to `window`); it never blocks, spoofs, or alters native browser dialogs.
- **Defense in depth for side effects:** Background recipe replay (`runRecipe`) strictly refuses `side-effects` (`side_effects_refused`). Learned form workflows run only as domain-verified guided playbooks in your visible Agent Space.

---

## Development

```bash
# Run full test suite (shared, server, extension + jsdom)
pnpm test

# Typecheck all packages
pnpm typecheck

# Build server + Firefox MV3 extension
pnpm build

# Build Chrome / Brave / Edge MV3 extension
pnpm --filter @tabpilot/extension build:chrome

# Lint Firefox MV3 bundle
pnpm dlx web-ext@latest lint --source-dir packages/extension/.output/firefox-mv3
```

---

## License

Released under the [MIT License](LICENSE).
