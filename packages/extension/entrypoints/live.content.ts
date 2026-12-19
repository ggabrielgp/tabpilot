import { LIVE_PROGRESS_MESSAGE_TYPE } from "@tabpilot/shared";
import type { LiveContentMessage } from "@/lib/agent-space";
import { createDomStream, type DomStream } from "@/lib/dom-stream";
import { normalizeLocale } from "@/lib/i18n";
import { createLiveActor } from "@/lib/live-actor";
import { normalizePillCorner } from "@/lib/live-overlay";
import type { ConnectionState } from "@/lib/native-bridge";
import { createPermissionBridge, type PermissionBridge } from "@/lib/permission-watcher";
import { pickSnapshotOptions } from "@/lib/snapshot-diff";

function isConnectionState(raw: unknown): raw is ConnectionState {
  if (!raw || typeof raw !== "object") return false;
  const status = (raw as { status?: unknown }).status;
  if (status === "connected" || status === "disconnected") return true;
  if (status === "unavailable") return typeof (raw as { cause?: unknown }).cause === "string";
  return false;
}

/**
 * Runtime-injected live agent content script (S2, S3, S4).
 * Not declared in the manifest: injected on demand only into owned Agent Space tabs.
 */
export default defineContentScript({
  registration: "runtime",
  matches: [],
  main() {
    const flag = "__tabpilotLive";
    const scope = globalThis as Record<string, unknown>;
    if (scope[flag]) return;
    scope[flag] = true;

    let domStream: DomStream | null = null;
    let connectionEpoch = 0;
    const actor = createLiveActor(document, {
      animationMs: 100,
      onPause: () => {
        void browser.runtime
          .sendMessage({ type: "tabpilot:live-event", event: "paused_by_user" })
          .catch(() => {});
      },
      onRelease: () => {
        domStream?.stop();
        permissionBridge?.clear();
        void browser.runtime
          .sendMessage({ type: "tabpilot:live-event", event: "release_tab" })
          .catch(() => {});
      },
      onCornerChange: (corner) => {
        void browser.runtime
          .sendMessage({ type: "tabpilot:live-event", event: "pill_corner_changed", corner })
          .catch(() => {});
      },
      onToggleConnection: (action) => {
        const reqEpoch = ++connectionEpoch;
        void browser.runtime
          .sendMessage({ type: "tabpilot:connection", action })
          .then((reply: unknown) => {
            if (connectionEpoch === reqEpoch && isConnectionState(reply)) {
              actor.setConnectionState(reply);
            }
          })
          .catch(() => {});
      },
    });
    let permissionBridge: PermissionBridge | null = null;

    const initialConnectionEpoch = connectionEpoch;
    void browser.runtime
      .sendMessage({ type: "tabpilot:connection", action: "get" })
      .then((reply: unknown) => {
        if (connectionEpoch === initialConnectionEpoch && isConnectionState(reply)) {
          connectionEpoch += 1;
          actor.setConnectionState(reply);
        }
      })
      .catch(() => {});

    domStream = createDomStream(
      document,
      () => actor.snapshot({ includeText: true }) as unknown as Record<string, unknown>,
      (snapshot) => {
        void browser.runtime.sendMessage({ type: "tabpilot:live-state", snapshot }).catch(() => {});
      },
    );
    domStream.start();

    const stopDomStream = () => {
      domStream?.stop();
    };
    window.addEventListener("pagehide", stopDomStream);
    window.addEventListener("beforeunload", stopDomStream);

    browser.runtime.onMessage.addListener((raw: unknown) => {
      const msg = raw as (LiveContentMessage | { type?: string; state?: unknown }) | null;
      if (!msg || typeof msg !== "object") return undefined;

      if (msg.type === "tabpilot:connection-state") {
        if (isConnectionState(msg.state)) {
          connectionEpoch += 1;
          actor.setConnectionState(msg.state);
        }
        return undefined;
      }

      if (msg.type !== "tabpilot:live") return undefined;
      const liveMsg = msg as LiveContentMessage;

      switch (liveMsg.action) {
        case "ping":
          return Promise.resolve({ ok: true });

        case "snapshot":
          return Promise.resolve(actor.snapshot(pickSnapshotOptions(liveMsg)));

        case "act":
          // Mark this document as the one running the batch, before any action: after a click navigates,
          // the background can load this script into the NEW document as well, and the readiness probe
          // (lib/firefox-agent-adapter.ts) tells the two apart by this id.
          if (liveMsg.progressId !== undefined) scope.__tabpilotBatch = liveMsg.progressId;
          if (liveMsg.locale !== undefined) actor.setLocale(normalizeLocale(liveMsg.locale));
          return actor.runBatch(liveMsg.actions, {
            ...(liveMsg.visual !== undefined ? { visual: liveMsg.visual } : {}),
            ...(liveMsg.snapshotAfter !== undefined ? { snapshotAfter: liveMsg.snapshotAfter } : {}),
            snapshotOptions: pickSnapshotOptions(liveMsg),
            ...(liveMsg.snapshotBase !== undefined ? { snapshotBase: liveMsg.snapshotBase } : {}),
            ...(liveMsg.progressId !== undefined
              ? {
                  // A click/key press may navigate and unload this script before the batch replies.
                  onProgress: (progress) => {
                    void browser.runtime
                      .sendMessage({
                        type: LIVE_PROGRESS_MESSAGE_TYPE,
                        progressId: liveMsg.progressId,
                        completedSteps: progress.completedSteps,
                        recordedSteps: progress.recordedSteps,
                      })
                      .catch(() => {});
                  },
                }
              : {}),
          });

        case "pause":
          actor.pause();
          return Promise.resolve({ ok: true });

        case "set_standby":
          if (liveMsg.locale !== undefined) actor.setLocale(normalizeLocale(liveMsg.locale));
          actor.setStandby(liveMsg.text);
          return Promise.resolve({ ok: true });

        case "hide_overlay":
          actor.hideOverlay();
          return Promise.resolve({ ok: true });

        case "start_handoff":
          if (liveMsg.locale !== undefined) actor.setLocale(normalizeLocale(liveMsg.locale));
          actor.startHandoff(liveMsg.reason, () => {
            permissionBridge?.clear();
            void browser.runtime
              .sendMessage({ type: "tabpilot:live-event", event: "handoff_resumed" })
              .catch(() => {});
          });
          return Promise.resolve({ ok: true, waiting: true });

        case "wait_for_human":
          if (liveMsg.locale !== undefined) actor.setLocale(normalizeLocale(liveMsg.locale));
          return actor.waitForHuman(liveMsg.reason, liveMsg.timeoutMs);

        case "resume_human":
          permissionBridge?.clear();
          actor.resumeHuman();
          return Promise.resolve({ ok: true, resumed: true });

        case "set_locale":
          actor.setLocale(normalizeLocale(liveMsg.locale));
          return Promise.resolve({ ok: true });

        case "set_corner":
          actor.setCorner(normalizePillCorner(liveMsg.corner));
          return Promise.resolve({ ok: true });

        case "init_permission_bridge":
          if (permissionBridge) {
            return Promise.resolve({ ok: true, reused: true });
          }
          permissionBridge = createPermissionBridge(window, liveMsg.channelToken, {
            onEvent(ev) {
              void browser.runtime
                .sendMessage({
                  type: "tabpilot:live-event",
                  event: ev.event,
                  promptType: ev.type,
                  origin: ev.origin,
                })
                .catch(() => {});
            },
          });
          return Promise.resolve({ ok: true, reused: false });

        case "check_pending_prompt":
          if (!permissionBridge) return Promise.resolve({ pending: null });
          return permissionBridge.getPending().then((pending) => ({ pending }));

        case "wait_for_paint":
          return actor.waitForPaint(liveMsg.quietMs, liveMsg.timeoutMs);
      }
    });
  },
});
