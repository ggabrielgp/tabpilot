# Backlog

Items noted for later. Each becomes an `odd/tasks/<feature>.md` when work starts.

## B1. Several browsers connected at once, plus disconnect

Requested by the user (2026-12-15, verbatim): "veo que nos falta un desconectar, por si tenemos varios navegadores con la extension, actualmente nos permite solo tener 1 conexion... hay que ver como mejorar eso, anotalo para abordarlo mas tarde"

Current behavior:
- Each browser launches its own native host. All hosts share one endpoint (Windows: `%LOCALAPPDATA%\tabpilot\run\endpoint`; POSIX: the private `host.sock`). A new host refuses to start while another answers (`packages/server/src/host.ts`), so only one browser is reachable by the agent.
- With Firefox, Edge and Chrome all installed, which one the agent drives depends on which started first. There is no way to disconnect a browser or pick another from the agent or the extension UI.

Ideas to evaluate:
- A browser registry: each host registers under its own id (browser name, profile, pid) instead of owning the single endpoint; the MCP server lists connected browsers and routes each call by `browserId` (default: last used or the only one).
- MCP tools such as `browser_list_connections` and a `browser` argument on `browser_open`.
- A "Disconnect" / "Connect" toggle in the extension sidebar (Agent tab) and the in-page pill, which closes or reopens the native port without disabling the extension.
- Clear status in the sidebar: "Connected to the agent" vs "Another browser is connected".
- Keep the security rules: local-only, per-user endpoints, no predictable names.

## B3. Findings from the real-use evaluation on qa.starken.cl (Chrome)

Source, verbatim as written by the user: `odd/evaluations/2026-12-15-qa-starken-chrome.md`. Task done (3 shipments created, stopped before payment); fast actions and stable refs, but long multi-step flows are unreliable. Its recommendations, in the user's priority order:

1. Page text misses the main content (only header and footer); `waitFor` by text must search everything visible. (High)
2. Waits resolved by the extension: element appears/disappears (`waitFor { target }`, `waitFor { ref, gone: true }`) and "page stopped changing / finished loading". The agent polled 300 snapshots in ~30 s. (High)
3. Show the real disconnect cause ("another browser is already connected: Edge") or allow several browsers. Same as B1. (High)
4. Always reply in JSON, errors included, with codes (`step_failed`, `tab_lost`, `timeout`...) and `isError` set. (Medium)
5. Keep the tab owned by Agent Space after `goto` (2 cases of `browser_tabs` returning `[]`). (Medium)
6. Screenshots after the page has rendered, or a clear error instead of a stale image (`image readback failed`, one 31 s capture). (Medium)
7. Mark in each snapshot whether the page is still loading. (Medium)
8. Warn the agent on excessive polling without changes. (Low)
9. Show the selected option of antd-style selects; fix the "Firefox" text in `browser_wait_for_human`. (Low; text overlaps B2)

To confirm separately: "Crear otro envío" stopped opening its dialog the second time, probably a QA Starken site issue. Suggested: repeat the same 3 shipments in ego lite and time them for a fair comparison.

## B2. Small follow-ups from the cross-platform work

- ~~The "TabPilot is not running" error still says "open Firefox"; name the supported browsers instead (`packages/server/src/bridge-client.ts`).~~ (Resolved in `a8be035`.)
- ~~R3-002: a flagged click whose navigation starts later than 400 ms resumes the remaining actions on the old document (`packages/extension/lib/agent-space.ts`).~~ (Resolved on `feat/b2-reliability-installer`.)
- ~~On Windows, Brave, Opera and Vivaldi share Chrome's registry key and manifest, so their allowed extension ids overwrite each other.~~ (Resolved on `feat/b2-reliability-installer`.)
- Chrome, Edge, macOS and Linux have not been verified live.
