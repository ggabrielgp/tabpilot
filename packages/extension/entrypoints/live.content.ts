import { LIVE_PROGRESS_MESSAGE_TYPE } from "@tabpilot/shared";
import type { LiveContentMessage } from "@/lib/agent-space";
import { createDomStream, type DomStream } from "@/lib/dom-stream";
import { normalizeLocale } from "@/lib/i18n";
import { createLiveActor } from "@/lib/live-actor";
import { normalizePillCorner } from "@/lib/live-overlay";
import { createPermissionBridge, type PermissionBridge } from "@/lib/permission-watcher";
import { pickSnapshotOptions } from "@/lib/snapshot-diff";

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
    });
    let permissionBridge: PermissionBridge | null = null;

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
      const msg = raw as LiveContentMessage | null;
      if (!msg || typeof msg !== "object" || msg.type !== "tabpilot:live") return undefined;

      switch (msg.action) {
        case "ping":
          return Promise.resolve({ ok: true });

        case "snapshot":
          return Promise.resolve(actor.snapshot(pickSnapshotOptions(msg)));

        case "act":
          // Mark this document as the one running the batch, before any action: after a click navigates,
          // the background can load this script into the NEW document as well, and the readiness probe
          // (lib/firefox-agent-adapter.ts) tells the two apart by this id.
          if (msg.progressId !== undefined) scope.__tabpilotBatch = msg.progressId;
          if (msg.locale !== undefined) actor.setLocale(normalizeLocale(msg.locale));
          return actor.runBatch(msg.actions, {
            ...(msg.visual !== undefined ? { visual: msg.visual } : {}),
            ...(msg.snapshotAfter !== undefined ? { snapshotAfter: msg.snapshotAfter } : {}),
            snapshotOptions: pickSnapshotOptions(msg),
            ...(msg.snapshotBase !== undefined ? { snapshotBase: msg.snapshotBase } : {}),
            ...(msg.progressId !== undefined
              ? {
                  // A click/key press may navigate and unload this script before the batch replies.
                  onProgress: (progress) => {
                    void browser.runtime
                      .sendMessage({
                        type: LIVE_PROGRESS_MESSAGE_TYPE,
                        progressId: msg.progressId,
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
          if (msg.locale !== undefined) actor.setLocale(normalizeLocale(msg.locale));
          actor.setStandby(msg.text);
          return Promise.resolve({ ok: true });

        case "hide_overlay":
          actor.hideOverlay();
          return Promise.resolve({ ok: true });

        case "start_handoff":
          if (msg.locale !== undefined) actor.setLocale(normalizeLocale(msg.locale));
          actor.startHandoff(msg.reason, () => {
            permissionBridge?.clear();
            void browser.runtime
              .sendMessage({ type: "tabpilot:live-event", event: "handoff_resumed" })
              .catch(() => {});
          });
          return Promise.resolve({ ok: true, waiting: true });

        case "wait_for_human":
          if (msg.locale !== undefined) actor.setLocale(normalizeLocale(msg.locale));
          return actor.waitForHuman(msg.reason, msg.timeoutMs);

        case "resume_human":
          permissionBridge?.clear();
          actor.resumeHuman();
          return Promise.resolve({ ok: true, resumed: true });

        case "set_locale":
          actor.setLocale(normalizeLocale(msg.locale));
          return Promise.resolve({ ok: true });

        case "set_corner":
          actor.setCorner(normalizePillCorner(msg.corner));
          return Promise.resolve({ ok: true });

        case "init_permission_bridge":
          if (permissionBridge) {
            return Promise.resolve({ ok: true, reused: true });
          }
          permissionBridge = createPermissionBridge(window, msg.channelToken, {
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
          return actor.waitForPaint(msg.quietMs, msg.timeoutMs);
      }
    });
  },
});
