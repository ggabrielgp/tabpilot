import { describe, expect, it, vi } from "vitest";
import type { Extract, Recipe } from "@tabpilot/shared";
import { createRecorderSession, type RecorderBrowserAdapter } from "../lib/recorder-session.js";

const sampleExtract: Extract = {
  target: { locators: [{ css: ".flight" }] },
  many: true,
  fields: { time: ".time", price: ".price" },
};

function makeHarness(initialTab = { id: 7, url: "http://localhost:8765/", title: "Demo Flights" }) {
  let tab: { id: number; url: string; title?: string } | null = initialTab;
  const injected: number[] = [];
  const sentToTab: Array<{ tabId: number; message: unknown }> = [];
  const stateUpdates: unknown[] = [];
  const stored: Recipe[] = [];

  const browser: RecorderBrowserAdapter = {
    getActiveTab: async () => tab,
    injectRecorder: async (tabId) => {
      injected.push(tabId);
    },
    sendToTab: async (tabId, message) => {
      sentToTab.push({ tabId, message });
      if ((message as { action?: string }).action === "preview_extract") {
        return { ok: true, preview: [{ time: "08:15", price: "120 €" }] };
      }
      return { ok: true };
    },
    isHostConnected: () => true,
    saveRecipe: async (recipe) => {
      const idx = stored.findIndex((r) => r.name === recipe.name);
      if (idx >= 0) stored[idx] = recipe;
      else stored.push(recipe);
      return recipe;
    },
    listRecipes: async () => [...stored],
    deleteRecipe: async (name) => {
      const idx = stored.findIndex((r) => r.name === name);
      if (idx < 0) return false;
      stored.splice(idx, 1);
      return true;
    },
    onStateChange: (state) => {
      stateUpdates.push(state);
    },
  };

  return {
    browser,
    session: createRecorderSession(browser),
    injected,
    sentToTab,
    stateUpdates,
    stored,
    setTab(next: { id: number; url: string; title?: string } | null) {
      tab = next;
    },
  };
}

describe("createRecorderSession", () => {
  it("starts recording on the active http(s) tab, injects the recorder, and captures steps", async () => {
    const h = makeHarness();
    const res = await h.session.handleSidebarCommand({ kind: "start_recording" });
    expect(res.ok).toBe(true);
    expect(h.injected).toEqual([7]);
    expect(h.sentToTab).toEqual([{ tabId: 7, message: { type: "tabpilot:recorder", action: "start_recording" } }]);

    const state = h.session.getState();
    expect(state.recording).toBe(true);
    expect(state.draft.domain).toBe("localhost");
    expect(state.draft.steps).toEqual([{ op: "goto", url: "http://localhost:8765/" }]);

    h.session.onRecorderEvent(7, {
      event: "step",
      step: { op: "fill", target: { locators: [{ label: "Origin" }] }, value: "Lima" },
    });
    // Steps from other tabs are ignored.
    h.session.onRecorderEvent(99, {
      event: "step",
      step: { op: "click", target: { locators: [{ css: "#other" }] } },
    });

    expect(h.session.getState().draft.steps).toHaveLength(2);
    expect(h.stateUpdates.length).toBeGreaterThan(0);
  });

  it("refuses to start recording on non-http(s) tabs like about:blank", async () => {
    const h = makeHarness({ id: 7, url: "about:blank", title: "Blank" });
    const res = await h.session.handleSidebarCommand({ kind: "start_recording" });
    expect(res.ok).toBe(false);
    expect(h.injected).toEqual([]);
    expect(h.session.getState().recording).toBe(false);
  });

  it("re-injects the recorder after same-domain navigation and refuses injection off-domain (S4)", async () => {
    const h = makeHarness();
    await h.session.handleSidebarCommand({ kind: "start_recording" });
    h.injected.length = 0;
    h.sentToTab.length = 0;

    // Same-domain navigation -> re-injects and keeps recording
    await h.session.onTabUpdated(7, "http://localhost:8765/results?origin=Lima");
    expect(h.injected).toEqual([7]);
    expect(h.sentToTab).toEqual([{ tabId: 7, message: { type: "tabpilot:recorder", action: "start_recording" } }]);

    // Off-domain navigation -> warns, does NOT inject into foreign domain
    h.injected.length = 0;
    h.sentToTab.length = 0;
    await h.session.onTabUpdated(7, "https://other.example/login");
    expect(h.injected).toEqual([]);
    expect(h.session.getState().warnings.some((w) => /other\.example|domain/i.test(w))).toBe(true);
  });

  it("picks an extract region with preview, saves via native host, lists and deletes", async () => {
    const h = makeHarness();
    await h.session.handleSidebarCommand({ kind: "start_recording" });
    await h.session.handleSidebarCommand({ kind: "stop_recording" });

    const pickStart = await h.session.handleSidebarCommand({ kind: "start_picker" });
    expect(pickStart.ok).toBe(true);
    expect(h.session.getState().picking).toBe(true);

    h.session.onRecorderEvent(7, {
      event: "pick",
      extract: sampleExtract,
      preview: [{ time: "08:15", price: "120 €" }],
    });

    expect(h.session.getState().picking).toBe(false);
    expect(h.session.getState().draft.extract).toEqual(sampleExtract);
    expect(h.session.getState().preview).toEqual([{ time: "08:15", price: "120 €" }]);

    // Complete required metadata and save
    const draft = {
      ...h.session.getState().draft,
      name: "demo_flights",
      description: "Search local demo flights",
    };
    await h.session.handleSidebarCommand({ kind: "update_draft", draft });

    const saved = await h.session.handleSidebarCommand({ kind: "save_recipe" });
    expect(saved.ok).toBe(true);
    expect(h.stored).toHaveLength(1);
    expect(h.stored[0]!.name).toBe("demo_flights");
    expect(h.session.getState().savedRecipes).toHaveLength(1);

    // Delete recipe
    const del = await h.session.handleSidebarCommand({ kind: "delete_recipe", name: "demo_flights" });
    expect(del.ok).toBe(true);
    expect(h.stored).toHaveLength(0);
    expect(h.session.getState().savedRecipes).toHaveLength(0);
  });

  it("records warnings from the page and cleans up when the recording tab closes", async () => {
    const h = makeHarness();
    await h.session.handleSidebarCommand({ kind: "start_recording" });
    h.session.onRecorderEvent(7, { event: "warning", warning: "Skipped password field." });
    expect(h.session.getState().warnings).toEqual(["Skipped password field."]);

    h.session.onTabRemoved(7);
    expect(h.session.getState().recording).toBe(false);
    expect(h.session.getState().tabId).toBeNull();
  });

  it("previews manual extract edits against the active tab", async () => {
    const h = makeHarness();
    await h.session.handleSidebarCommand({ kind: "start_recording" });
    const draft = { ...h.session.getState().draft, extract: sampleExtract };
    await h.session.handleSidebarCommand({ kind: "update_draft", draft });

    const preview = await h.session.handleSidebarCommand({ kind: "preview_extract" });
    expect(preview.ok).toBe(true);
    expect(h.session.getState().preview).toEqual([{ time: "08:15", price: "120 €" }]);
  });

  it("refuses to save an incomplete draft without calling the host", async () => {
    const h = makeHarness();
    const saveSpy = vi.spyOn(h.browser, "saveRecipe");
    const res = await h.session.handleSidebarCommand({ kind: "save_recipe" });
    expect(res.ok).toBe(false);
    expect(saveSpy).not.toHaveBeenCalled();
  });

  it("ignores stale or cross-tab pick and warning events after reset_draft, stop_picker, or load_recipe (S2, S4)", async () => {
    const h = makeHarness();
    await h.session.handleSidebarCommand({ kind: "start_picker" });
    await h.session.handleSidebarCommand({ kind: "reset_draft" });
    expect(h.session.getState().tabId).toBeNull();
    expect(h.session.getState().picking).toBe(false);

    h.session.onRecorderEvent(7, { event: "pick", extract: sampleExtract, preview: "stale" });
    h.session.onRecorderEvent(99, { event: "warning", warning: "stray warning" });
    expect(h.session.getState().draft.extract).toBeNull();
    expect(h.session.getState().preview).toBeNull();
    expect(h.session.getState().warnings).toEqual([]);

    // Also when tabId is still bound (after stop_picker)
    await h.session.handleSidebarCommand({ kind: "start_picker" });
    await h.session.handleSidebarCommand({ kind: "stop_picker" });
    h.session.onRecorderEvent(7, { event: "pick", extract: sampleExtract, preview: "late" });
    expect(h.session.getState().draft.extract).toBeNull();
    expect(h.session.getState().preview).toBeNull();
  });

  it("refuses start_picker and preview_extract on off-domain tabs and parent domains (S4)", async () => {
    const h = makeHarness({ id: 7, url: "https://app.example.com/start", title: "App" });
    await h.session.handleSidebarCommand({ kind: "start_recording" });
    h.injected.length = 0;

    for (const badUrl of [
      "https://example.com/",
      "https://app.example.com.evil.com/",
      "https://evil.com/",
      "about:blank",
      "file:///etc/passwd",
    ]) {
      await h.session.onTabUpdated(7, badUrl);
    }
    expect(h.injected).toEqual([]);

    h.setTab({ id: 8, url: "https://evil.com/phish", title: "Evil" });
    expect((await h.session.handleSidebarCommand({ kind: "start_picker" })).ok).toBe(false);
    await h.session.handleSidebarCommand({
      kind: "update_draft",
      draft: { ...h.session.getState().draft, extract: sampleExtract },
    });
    expect((await h.session.handleSidebarCommand({ kind: "preview_extract" })).ok).toBe(false);
    expect(h.injected).toEqual([]);
  });
});
