import type { Extract } from "@tabpilot/shared";
import { runPageCommand } from "@/lib/page";
import { createRecorder } from "@/lib/recorder";

type RecorderMessage =
  | { type: "tabpilot:recorder"; action: "start_recording" | "stop_recording" | "start_picker" | "stop_picker" }
  | { type: "tabpilot:recorder"; action: "preview_extract"; extract: Extract; domain: string };

/**
 * Runtime-injected recorder & result picker content script.
 * Only injected into the active tab when the user clicks Record or Pick Result in the sidebar.
 */
export default defineContentScript({
  registration: "runtime",
  matches: [],
  main() {
    const flag = "__tabpilotRecorder";
    const scope = globalThis as Record<string, unknown>;
    if (scope[flag]) return;
    scope[flag] = true;

    const sendEvent = (payload: Record<string, unknown>) => {
      void browser.runtime.sendMessage({ type: "tabpilot:recorder-event", ...payload }).catch(() => {});
    };

    const recorder = createRecorder(document, {
      onStep: (step) => sendEvent({ event: "step", step }),
      onWarning: (warning) => sendEvent({ event: "warning", warning }),
      onPick: ({ extract, preview }) => sendEvent({ event: "pick", extract, preview }),
      onPickCancel: () => sendEvent({ event: "pick_cancel" }),
    });

    browser.runtime.onMessage.addListener((raw: unknown) => {
      const msg = raw as RecorderMessage | null;
      if (msg?.type !== "tabpilot:recorder") return undefined;

      switch (msg.action) {
        case "start_recording":
          recorder.startRecording();
          return Promise.resolve({ ok: true });
        case "stop_recording":
          recorder.stopRecording();
          return Promise.resolve({ ok: true });
        case "start_picker":
          recorder.startPicker();
          return Promise.resolve({ ok: true });
        case "stop_picker":
          recorder.stopPicker();
          return Promise.resolve({ ok: true });
        case "preview_extract":
          return runPageCommand(document, { kind: "extract", extract: msg.extract }, { domain: msg.domain, timeoutMs: 0, pollMs: 0 }).then(
            (res) => (res.ok ? { ok: true, preview: res.value } : { ok: false, error: res.message }),
          );
      }
    });
  },
});
