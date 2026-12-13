import { runPageCommand, type PageCommand } from "@/lib/page";

/**
 * Player page agent. Not declared in the manifest: the background injects it
 * with scripting.executeScript only into the tab it opened for a run.
 */
export default defineContentScript({
  registration: "runtime",
  matches: [],
  main() {
    const flag = "__tabpilotPlayer";
    const scope = globalThis as Record<string, unknown>;
    if (scope[flag]) return;
    scope[flag] = true;

    browser.runtime.onMessage.addListener((message: unknown) => {
      const msg = message as { type?: string; command?: PageCommand; domain?: string } | null;
      if (msg?.type !== "tabpilot:page" || !msg.command || typeof msg.domain !== "string") return undefined;
      return runPageCommand(document, msg.command, { domain: msg.domain });
    });
  },
});
