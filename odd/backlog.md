# Backlog

Items noted for later. Each becomes an `odd/tasks/<feature>.md` when work starts.

## B1. Several browsers connected at once, plus disconnect — DONE

Resolved across `feat/agent-reliability` (per-browser host endpoints and registry, `browser_browsers` MCP tool and `browser` routing param, real `ConnectionState` + sidebar Connect/Disconnect toggle) and `feat/pill-connection-toggle` (in-page pill connection status + Connect/Disconnect/Retry toggle with owned-tab-only broadcast and ownership-checked control).

## B3. Findings from the real-use evaluation on qa.starken.cl (Chrome) — DONE

Source: `odd/evaluations/2026-12-15-qa-starken-chrome.md`. All 9 recommendations were implemented in `feat/agent-reliability` (and the remaining in-page pill toggle in `feat/pill-connection-toggle`), plus realtime DOM push + `browser_run_goal` in `feat/realtime-push-brain`.

Remaining manual follow-up: repeat the 3-shipment flow on `qa.starken.cl` to compare end-to-end timing and confirm whether the second "Crear otro envío" click was a site-side issue.

## B2. Small follow-ups from the cross-platform work

- ~~The "TabPilot is not running" error still says "open Firefox"; name the supported browsers instead (`packages/server/src/bridge-client.ts`).~~ (Resolved in `a8be035`.)
- ~~R3-002: a flagged click whose navigation starts later than 400 ms resumes the remaining actions on the old document (`packages/extension/lib/agent-space.ts`).~~ (Resolved on `feat/b2-reliability-installer`.)
- ~~On Windows, Brave, Opera and Vivaldi share Chrome's registry key and manifest, so their allowed extension ids overwrite each other.~~ (Resolved on `feat/b2-reliability-installer`.)
- Chrome, Edge, macOS and Linux have not been verified live.
