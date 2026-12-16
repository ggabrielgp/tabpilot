import { createEmptyDraft } from "@/lib/draft";
import type { ConnectionState } from "@/lib/native-bridge";
import type { SidebarCommand, SidebarResponse, SidebarState } from "@/lib/recorder-session";
import { mountSidebar, type ConnectionTransport, type SidebarTransport } from "@/lib/sidebar-controller";

const root = document.getElementById("app");
if (root) {
  let lastState: SidebarState = {
    recording: false,
    picking: false,
    tabId: null,
    hostConnected: false,
    draft: createEmptyDraft(),
    preview: null,
    warnings: [],
    savedRecipes: [],
  };

  const askConnection = async (action: "get" | "connect" | "disconnect"): Promise<ConnectionState> => {
    const reply = (await browser.runtime.sendMessage({ type: "tabpilot:connection", action })) as ConnectionState | undefined;
    if (!reply || typeof reply !== "object" || !("status" in reply)) {
      throw new Error("Background service did not respond.");
    }
    return reply;
  };

  const connection: ConnectionTransport = {
    get: () => askConnection("get"),
    connect: () => askConnection("connect"),
    disconnect: () => askConnection("disconnect"),
    subscribe(listener) {
      const onMessage = (raw: unknown) => {
        const msg = raw as { type?: string; state?: ConnectionState } | null;
        if (msg?.type === "tabpilot:connection-state" && msg.state) listener(msg.state);
      };
      browser.runtime.onMessage.addListener(onMessage);
      return () => {
        browser.runtime.onMessage.removeListener(onMessage);
      };
    },
  };

  const transport: SidebarTransport = {
    connection,
    async send(command: SidebarCommand): Promise<SidebarResponse> {
      try {
        const reply = (await browser.runtime.sendMessage({
          type: "tabpilot:sidebar",
          command,
        })) as SidebarResponse | undefined;
        if (reply && typeof reply === "object" && "state" in reply) {
          lastState = reply.state;
          return reply;
        }
        return {
          ok: false,
          error: "Background service did not respond.",
          state: lastState,
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          ok: false,
          error: message,
          state: lastState,
        };
      }
    },

    subscribe(listener) {
      const onMessage = (raw: unknown) => {
        const msg = raw as { type?: string; state?: SidebarState } | null;
        if (msg?.type === "tabpilot:state" && msg.state) {
          lastState = msg.state;
          listener(msg.state);
        }
      };
      browser.runtime.onMessage.addListener(onMessage);
      return () => {
        browser.runtime.onMessage.removeListener(onMessage);
      };
    },
  };

  mountSidebar(root, transport);
}
