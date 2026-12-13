import { defineConfig } from "wxt";

// Firefox is the primary target; WXT defaults Firefox to MV2, so force MV3.
export default defineConfig({
  manifestVersion: 3,
  manifest: {
    name: "TabPilot",
    description: "Cross-browser AI copilot extension with isolated Agent Space, live visual aura, and JIT auto-learned MCP workflows.",
    action: { default_title: "TabPilot" },
    // Talks to the local TabPilot native host (packages/server), which serves MCP agents.
    // alarms: wakes a suspended background to reconnect to the host.
    // scripting + tabs: the player opens a background tab and injects its page agent.
    // storage: caches the user's selected UI locale locally.
    permissions: ["nativeMessaging", "alarms", "scripting", "tabs", "storage"],
    // Declared broadly, but every run checks access to the recipe's domain first
    // (permission_required); Firefox MV3 lets the user grant or revoke it per add-on.
    host_permissions: ["<all_urls>"],
    browser_specific_settings: {
      // Stable ID: the native messaging host manifest allow-lists it (T2).
      gecko: {
        id: "tabpilot@tabpilot.local",
        strict_min_version: "140.0",
        // Recipes and results stay on this machine; nothing is sent to remote servers.
        data_collection_permissions: { required: ["none"] },
      },
      gecko_android: { strict_min_version: "142.0" },
    },
  },
});
