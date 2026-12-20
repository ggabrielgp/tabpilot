import { describe, expect, it, vi } from "vitest";
import type { BrowserCommand } from "@tabpilot/shared";
import {
  createAgentSpace,
  type AgentBrowserAdapter,
  type AgentSpaceStatus,
  type AgentTabInfo,
  type LiveContentMessage,
} from "../lib/agent-space.js";
import type { BatchResult, HumanWaitResult } from "../lib/live-actor.js";

interface FakeTab extends AgentTabInfo {
  closed?: boolean;
}

function createFakeAdapter(options: {
  deniedHosts?: Set<string>;
  onLiveMessage?: (tabId: number, msg: LiveContentMessage, tabs: Map<number, FakeTab>) => Promise<unknown> | unknown;
  captureData?: string;
} = {}) {
  let nextId = 10;
  const tabs = new Map<number, FakeTab>();
  const deniedHosts = options.deniedHosts ?? new Set<string>();
  const calls: Array<{ method: string; args: unknown[] }> = [];

  const adapter: AgentBrowserAdapter = {
    async hasHostAccess(url: string) {
      calls.push({ method: "hasHostAccess", args: [url] });
      const host = new URL(url).hostname;
      return !deniedHosts.has(host);
    },
    async openTab(url: string) {
      calls.push({ method: "openTab", args: [url] });
      const tabId = nextId++;
      const tab: FakeTab = { tabId, url, title: `Title for ${url}`, windowId: 100 };
      tabs.set(tabId, tab);
      return { ...tab };
    },
    async navigate(tabId: number, url: string) {
      calls.push({ method: "navigate", args: [tabId, url] });
      const existing = tabs.get(tabId);
      if (!existing) throw new Error(`No tab with id ${tabId}`);
      existing.url = url;
      existing.title = `Title for ${url}`;
      return { ...existing };
    },
    async getTab(tabId: number) {
      calls.push({ method: "getTab", args: [tabId] });
      const existing = tabs.get(tabId);
      return existing ? { ...existing } : null;
    },
    async closeTab(tabId: number) {
      calls.push({ method: "closeTab", args: [tabId] });
      tabs.delete(tabId);
    },
    async injectLiveScript(tabId: number) {
      calls.push({ method: "injectLiveScript", args: [tabId] });
    },
    async sendLiveMessage(tabId: number, message: LiveContentMessage) {
      calls.push({ method: "sendLiveMessage", args: [tabId, message] });
      if (options.onLiveMessage) {
        return options.onLiveMessage(tabId, message, tabs);
      }
      if (message.action === "snapshot") {
        const tab = tabs.get(tabId);
        return {
          untrustedPageData: true,
          url: tab?.url ?? "",
          title: tab?.title ?? "",
          elements: [{ ref: "e1", role: "button", name: "Search" }],
        };
      }
      if (message.action === "act") {
        return { ok: true, completedSteps: message.actions.length } satisfies BatchResult;
      }
      if (message.action === "wait_for_human") {
        const tab = tabs.get(tabId);
        return { ok: true, resumed: true, url: tab?.url ?? "", title: tab?.title ?? "" } satisfies HumanWaitResult;
      }
      return { ok: true };
    },
    async captureTab(tabId: number, quality?: number) {
      calls.push({ method: "captureTab", args: [tabId, quality] });
      return {
        data: options.captureData ?? "data:image/jpeg;base64,ZmFrZS1qcGVn",
        mimeType: "image/jpeg",
      };
    },
    async focusTab(tabId: number) {
      calls.push({ method: "focusTab", args: [tabId] });
    },
  };

  return { adapter, tabs, calls };
}

describe("createAgentSpace", () => {
  it("opens tabs in Agent Space, reuses activeTabId when newTab is false, lists owned tabs, and closes them (S1, S4)", async () => {
    const { adapter, tabs } = createFakeAdapter();
    const statuses: AgentSpaceStatus[] = [];
    const space = createAgentSpace(adapter, { onStatusChange: (s) => statuses.push(s) });

    expect(space.getStatus()).toEqual({ status: "idle", tabCount: 0, activeTabId: null });

    const opened1 = await space.execute({ action: "open", url: "https://example.com/start" });
    expect(opened1).toEqual({
      ok: true,
      result: { tabId: 10, url: "https://example.com/start", title: "Title for https://example.com/start" },
    });
    expect(space.getStatus()).toEqual({ status: "idle", tabCount: 1, activeTabId: 10 });

    // Reuse active tab when newTab === false
    const reused = await space.execute({ action: "open", url: "https://example.com/page2", newTab: false });
    expect(reused).toEqual({
      ok: true,
      result: { tabId: 10, url: "https://example.com/page2", title: "Title for https://example.com/page2" },
    });
    expect(space.getStatus().tabCount).toBe(1);

    // Open second tab by default
    const opened2 = await space.execute({ action: "open", url: "https://example.org/docs" });
    expect(opened2).toEqual({
      ok: true,
      result: { tabId: 11, url: "https://example.org/docs", title: "Title for https://example.org/docs" },
    });
    expect(space.getStatus()).toEqual({ status: "idle", tabCount: 2, activeTabId: 11 });

    // List owned tabs (drops vanished tabs automatically)
    const listed = await space.execute({ action: "tabs" });
    expect(listed).toEqual({
      ok: true,
      result: {
        tabs: [
          { tabId: 10, url: "https://example.com/page2", title: "Title for https://example.com/page2", active: false },
          { tabId: 11, url: "https://example.org/docs", title: "Title for https://example.org/docs", active: true },
        ],
      },
    });

    // Simulate tab 10 disappearing externally -> tabs prunes it
    tabs.delete(10);
    const listedAfterVanish = await space.execute({ action: "tabs" });
    expect(listedAfterVanish).toEqual({
      ok: true,
      result: {
        tabs: [
          { tabId: 11, url: "https://example.org/docs", title: "Title for https://example.org/docs", active: true },
        ],
      },
    });
    expect(space.getStatus().tabCount).toBe(1);

    // Close remaining owned tab
    const closed = await space.execute({ action: "close", tabId: 11 });
    expect(closed).toEqual({ ok: true, result: { closed: true, tabId: 11 } });
    expect(space.getStatus()).toEqual({ status: "idle", tabCount: 0, activeTabId: null });
    expect(statuses.length).toBeGreaterThan(0);
  });

  it("strictly enforces tab ownership (S4): never reads, acts on, screenshots, focuses, or closes unowned tabs", async () => {
    const { adapter, tabs, calls } = createFakeAdapter();
    // Simulate a personal user tab outside Agent Space
    tabs.set(999, { tabId: 999, url: "https://bank.example/account", title: "My Bank", windowId: 1 });
    const space = createAgentSpace(adapter);
    await space.execute({ action: "open", url: "https://example.com/" });
    calls.length = 0;

    const commands: BrowserCommand[] = [
      { action: "close", tabId: 999 },
      { action: "snapshot", tabId: 999 },
      { action: "act", tabId: 999, actions: [{ op: "click", ref: "e1" }] },
      { action: "screenshot", tabId: 999 },
      { action: "wait_for_human", tabId: 999, reason: "Confirm" },
    ];

    for (const cmd of commands) {
      const outcome = await space.execute(cmd);
      expect(outcome).toMatchObject({ ok: false, error: { code: "tab_not_owned" } });
    }

    // Adapter must NEVER have been called for user tab 999
    expect(calls).toEqual([]);
    expect(tabs.has(999)).toBe(true);
  });

  it("rejects omitted tabId when no Agent Space tab is open yet", async () => {
    const { adapter } = createFakeAdapter();
    const space = createAgentSpace(adapter);

    for (const cmd of [
      { action: "snapshot" },
      { action: "act", actions: [{ op: "scroll", direction: "down" }] },
      { action: "screenshot" },
      { action: "wait_for_human", reason: "2FA" },
    ] satisfies BrowserCommand[]) {
      const res = await space.execute(cmd);
      expect(res).toMatchObject({ ok: false, error: { code: "invalid_request" } });
    }
  });

  it("enforces host permissions and http(s)-only URLs before open, snapshot, act, screenshot, and wait_for_human (S4)", async () => {
    const { adapter, tabs, calls } = createFakeAdapter({ deniedHosts: new Set(["blocked.example"]) });
    const space = createAgentSpace(adapter);

    // Non-http(s) URL rejected before host check
    const badUrl = await space.execute({ action: "open", url: "file:///etc/passwd" });
    expect(badUrl).toMatchObject({ ok: false, error: { code: "invalid_request" } });

    // Denied host rejected with permission_required naming hostname and about:addons path
    const denied = await space.execute({ action: "open", url: "https://blocked.example/secret" });
    expect(denied.ok).toBe(false);
    if (!denied.ok) {
      expect(denied.error.code).toBe("permission_required");
      expect(denied.error.message).toContain("blocked.example");
      expect(denied.error.message).toContain("about:addons -> TabPilot -> Permissions");
    }

    // Open allowed tab, then simulate it redirecting to blocked host
    await space.execute({ action: "open", url: "https://allowed.example/" });
    tabs.get(10)!.url = "https://blocked.example/redirected";
    calls.length = 0;

    for (const cmd of [
      { action: "snapshot" },
      { action: "act", actions: [{ op: "scroll", direction: "down" }] },
      { action: "screenshot" },
      { action: "wait_for_human", reason: "Login" },
    ] satisfies BrowserCommand[]) {
      const res = await space.execute(cmd);
      expect(res).toMatchObject({ ok: false, error: { code: "permission_required" } });
    }
    expect(calls.some((c) => c.method === "injectLiveScript" || c.method === "captureTab")).toBe(false);
  });

  it("executes snapshot and screenshot (stripping data-URI prefix) on owned tabs (S1)", async () => {
    const { adapter, calls } = createFakeAdapter({
      captureData: "data:image/jpeg;base64,QUJDREVGRw==",
    });
    const space = createAgentSpace(adapter);
    await space.execute({ action: "open", url: "https://example.com/search" });

    const snap = await space.execute({ action: "snapshot", maxElements: 40, includeText: true });
    expect(snap).toMatchObject({
      ok: true,
      result: { untrustedPageData: true, url: "https://example.com/search" },
    });
    expect(calls).toContainEqual({
      method: "sendLiveMessage",
      args: [10, { type: "tabpilot:live", action: "snapshot", maxElements: 40, includeText: true }],
    });

    const shot = await space.execute({ action: "screenshot", quality: 75 });
    expect(shot).toEqual({
      ok: true,
      result: {
        tabId: 10,
        url: "https://example.com/search",
        title: "Title for https://example.com/search",
        mimeType: "image/jpeg",
        data: "QUJDREVGRw==",
      },
    });
  });

  it("handles multi-step act batches with goto handoff, permission check, completedSteps offset, and trailing snapshot (S3, S4)", async () => {
    let actCallCount = 0;
    const { adapter, calls } = createFakeAdapter({
      onLiveMessage(_tabId, msg, tabs) {
        if (msg.action === "act") {
          actCallCount++;
          if (actCallCount === 1) {
            // Completed step 0 (click), then hit goto at step 1
            return {
              ok: true,
              completedSteps: 1,
              navigateTo: "https://example.com/step2",
              nextIndex: 2,
              remainingActions: msg.actions.slice(2),
            } satisfies BatchResult;
          }
          return {
            ok: true,
            completedSteps: msg.actions.length,
            snapshot: {
              untrustedPageData: true,
              revision: 1,
              url: tabs.get(10)!.url,
              title: tabs.get(10)!.title,
              elements: [],
              elementCount: 0,
              truncated: false,
            },
          } satisfies BatchResult;
        }
        return { ok: true };
      },
    });

    const space = createAgentSpace(adapter);
    await space.execute({ action: "open", url: "https://example.com/step1" });

    const res = await space.execute({
      action: "act",
      actions: [
        { op: "click", ref: "e1" },
        { op: "goto", url: "https://example.com/step2" },
        { op: "fill", ref: "e2", value: "hello" },
      ],
      snapshotAfter: true,
    });

    expect(res).toEqual({
      ok: true,
      result: {
        tabId: 10,
        url: "https://example.com/step2",
        title: "Title for https://example.com/step2",
        completedSteps: 3,
        snapshot: {
          untrustedPageData: true,
          revision: 1,
          url: "https://example.com/step2",
          title: "Title for https://example.com/step2",
          elements: [],
          elementCount: 0,
          truncated: false,
        },
      },
    });
    expect(calls.filter((c) => c.method === "navigate")).toHaveLength(1);
    expect(calls.filter((c) => c.method === "injectLiveScript")).toHaveLength(3);
    expect(space.getStatus().status).toBe("idle");
  });

  it("captures a fresh snapshot after a trailing goto when snapshotAfter is enabled", async () => {
    const { adapter } = createFakeAdapter({
      onLiveMessage(_tabId, msg, tabs) {
        if (msg.action === "act") {
          return {
            ok: true,
            completedSteps: 0,
            navigateTo: "https://example.com/final",
            nextIndex: 1,
            remainingActions: [],
          } satisfies BatchResult;
        }
        if (msg.action === "snapshot") {
          const tab = tabs.get(10)!;
          return {
            untrustedPageData: true,
            url: tab.url,
            title: tab.title,
            elements: [],
            elementCount: 0,
            truncated: false,
          };
        }
        return { ok: true };
      },
    });

    const space = createAgentSpace(adapter);
    await space.execute({ action: "open", url: "https://example.com/start" });

    const res = await space.execute({
      action: "act",
      actions: [{ op: "goto", url: "https://example.com/final" }],
      snapshotAfter: true,
    });

    expect(res).toEqual({
      ok: true,
      result: {
        tabId: 10,
        url: "https://example.com/final",
        title: "Title for https://example.com/final",
        completedSteps: 1,
        snapshot: {
          untrustedPageData: true,
          url: "https://example.com/final",
          title: "Title for https://example.com/final",
          elements: [],
          elementCount: 0,
          truncated: false,
        },
      },
    });
  });

  it("offsets step index on failure after a goto handoff and blocks goto to unpermitted host (S3, S4)", async () => {
    let callNum = 0;
    const { adapter } = createFakeAdapter({
      deniedHosts: new Set(["denied.example"]),
      onLiveMessage(_tabId, msg) {
        if (msg.action !== "act") return { ok: true };
        callNum++;
        if (callNum === 1) {
          return {
            ok: true,
            completedSteps: 1,
            navigateTo: "https://example.com/next",
            nextIndex: 2,
            remainingActions: msg.actions.slice(2),
          } satisfies BatchResult;
        }
        if (callNum === 2) {
          return {
            ok: false,
            code: "handoff_required",
            message: "Refused to fill password field",
            completedSteps: 0,
            step: { index: 0, op: "fill", locatorsTried: [] },
          } satisfies BatchResult;
        }
        // Third call: goto to denied host
        return {
          ok: true,
          completedSteps: 0,
          navigateTo: "https://denied.example/login",
          nextIndex: 1,
          remainingActions: [],
        } satisfies BatchResult;
      },
    });

    const space = createAgentSpace(adapter);
    await space.execute({ action: "open", url: "https://example.com/" });

    const failed = await space.execute({
      action: "act",
      actions: [
        { op: "click", ref: "e1" },
        { op: "goto", url: "https://example.com/next" },
        { op: "fill", ref: "e3", value: "pw" },
      ],
    });
    expect(failed).toEqual({
      ok: false,
      error: {
        code: "handoff_required",
        message: "Refused to fill password field",
        step: { index: 2, op: "fill", locatorsTried: [] },
      },
    });

    const blockedGoto = await space.execute({
      action: "act",
      actions: [{ op: "goto", url: "https://denied.example/login" }],
    });
    expect(blockedGoto).toMatchObject({ ok: false, error: { code: "permission_required" } });
  });

  it("supports Pause from the sidebar during act and maps paused_by_user cleanly (S3)", async () => {
    let resolveAct!: (val: BatchResult) => void;
    const { adapter, calls } = createFakeAdapter({
      onLiveMessage(_tabId, msg) {
        if (msg.action === "act") {
          return new Promise<BatchResult>((resolve) => {
            resolveAct = resolve;
          });
        }
        if (msg.action === "pause") {
          resolveAct({
            ok: false,
            code: "paused_by_user",
            paused: true,
            completedSteps: 1,
            message: "Paused by user — waiting for human takeover",
          });
          return { ok: true };
        }
        return { ok: true };
      },
    });

    const space = createAgentSpace(adapter);
    await space.execute({ action: "open", url: "https://example.com/" });

    const actPromise = space.execute({
      action: "act",
      actions: [
        { op: "click", ref: "e1" },
        { op: "click", ref: "e2" },
      ],
    });

    // Wait a tick for act to enter running state
    await new Promise((r) => setTimeout(r, 10));
    expect(space.getStatus().status).toBe("running");

    await space.pause();
    const outcome = await actPromise;
    expect(outcome).toMatchObject({
      ok: false,
      error: { code: "paused_by_user" },
    });
    expect(space.getStatus().status).toBe("paused");
    expect(calls).toContainEqual({
      method: "sendLiveMessage",
      args: [10, { type: "tabpilot:live", action: "pause" }],
    });
  });

  it("pauses an in-flight act batch on an explicit non-active owned tab (S3)", async () => {
    let resolveAct!: (val: BatchResult) => void;
    const { adapter, calls } = createFakeAdapter({
      onLiveMessage(tabId, msg) {
        if (tabId === 10 && msg.action === "act") {
          return new Promise<BatchResult>((resolve) => {
            resolveAct = resolve;
          });
        }
        if (tabId === 10 && msg.action === "pause") {
          resolveAct({
            ok: false,
            code: "paused_by_user",
            paused: true,
            completedSteps: 0,
            message: "Paused by user — waiting for human takeover",
          });
          return { ok: true };
        }
        return { ok: true };
      },
    });

    const space = createAgentSpace(adapter);
    await space.execute({ action: "open", url: "https://example.com/tab-10" });
    await space.execute({ action: "open", url: "https://example.com/tab-11" });
    expect(space.getStatus().activeTabId).toBe(11);

    const actPromise = space.execute({
      action: "act",
      tabId: 10,
      actions: [
        { op: "click", ref: "e1" },
        { op: "click", ref: "e2" },
      ],
    });

    await new Promise((r) => setTimeout(r, 10));
    expect(space.getStatus().status).toBe("running");

    await space.pause();

    const pauseCalls = calls.filter(
      (c) => c.method === "sendLiveMessage" && (c.args[1] as LiveContentMessage).action === "pause",
    );
    try {
      expect(pauseCalls).toContainEqual({
        method: "sendLiveMessage",
        args: [10, { type: "tabpilot:live", action: "pause" }],
      });
      expect(pauseCalls).not.toContainEqual({
        method: "sendLiveMessage",
        args: [11, { type: "tabpilot:live", action: "pause" }],
      });
    } finally {
      resolveAct({
        ok: false,
        code: "paused_by_user",
        paused: true,
        completedSteps: 0,
        message: "Paused by user — waiting for human takeover",
      });
    }

    const outcome = await actPromise;
    expect(outcome).toMatchObject({
      ok: false,
      error: { code: "paused_by_user" },
    });
    expect(space.getStatus().status).toBe("paused");
  });

  it("handles blocking wait_for_human (mode: block) with focusTab, status updates, sidebar resumeHuman, and restores idle (S4)", async () => {
    let resolveWait!: (val: HumanWaitResult) => void;
    const statuses: AgentSpaceStatus[] = [];
    const { adapter, calls } = createFakeAdapter({
      onLiveMessage(_tabId, msg, tabs) {
        if (msg.action === "wait_for_human") {
          return new Promise<HumanWaitResult>((resolve) => {
            resolveWait = resolve;
          });
        }
        if (msg.action === "resume_human") {
          const tab = tabs.get(10)!;
          resolveWait({ ok: true, resumed: true, url: tab.url, title: tab.title });
          return { ok: true };
        }
        return { ok: true };
      },
    });

    const space = createAgentSpace(adapter, { onStatusChange: (s) => statuses.push(s) });
    await space.execute({ action: "open", url: "https://example.com/2fa" });

    const waitPromise = space.execute({
      action: "wait_for_human",
      reason: "Enter 2FA code",
      mode: "block",
      timeoutMs: 60_000,
    });

    await new Promise((r) => setTimeout(r, 10));
    expect(space.getStatus()).toMatchObject({
      status: "waiting_for_human",
      detail: "Enter 2FA code",
    });
    expect(calls).toContainEqual({ method: "focusTab", args: [10] });

    await space.resumeHuman();
    const outcome = await waitPromise;
    expect(outcome).toEqual({
      ok: true,
      result: {
        tabId: 10,
        resumed: true,
        url: "https://example.com/2fa",
        title: "Title for https://example.com/2fa",
      },
    });
    expect(space.getStatus().status).toBe("idle");
    expect(space.getStatus().detail).toBeUndefined();
    expect(statuses.some((s) => s.status === "waiting_for_human" && s.detail === "Enter 2FA code")).toBe(true);
  });

  it("activates standby aura immediately on open (non-fatally) and re-applies it on onTabUpdated for owned tabs only", async () => {
    let failNextInject = false;
    const { adapter, tabs, calls } = createFakeAdapter({ deniedHosts: new Set(["blocked.example"]) });
    const origInject = adapter.injectLiveScript.bind(adapter);
    adapter.injectLiveScript = async (tabId: number) => {
      if (failNextInject) {
        failNextInject = false;
        throw new Error("cannot inject on transitional page");
      }
      return origInject(tabId);
    };

    tabs.set(999, { tabId: 999, url: "https://personal.example/", title: "Personal", windowId: 1 });
    const space = createAgentSpace(adapter);

    // open injects live script and activates standby aura
    const opened = await space.execute({ action: "open", url: "https://example.com/start" });
    expect(opened.ok).toBe(true);
    expect(calls).toContainEqual({ method: "injectLiveScript", args: [10] });
    expect(calls).toContainEqual({
      method: "sendLiveMessage",
      args: [10, { type: "tabpilot:live", action: "set_standby", locale: "en" }],
    });

    // Injection failure during open standby activation must NOT fail open
    failNextInject = true;
    const openedDespiteInjectFail = await space.execute({ action: "open", url: "https://example.com/second" });
    expect(openedDespiteInjectFail.ok).toBe(true);

    calls.length = 0;

    // onTabUpdated ignores unowned tabs completely (S4)
    await space.onTabUpdated(999, "https://personal.example/page2");
    expect(calls).toEqual([]);

    // onTabUpdated ignores unpermitted or non-http(s) URLs on owned tabs (S4)
    await space.onTabUpdated(10, "about:blank");
    await space.onTabUpdated(10, "https://blocked.example/secret");
    expect(calls.some((c) => c.method === "injectLiveScript" || c.method === "sendLiveMessage")).toBe(false);

    // onTabUpdated re-applies standby aura on owned permitted tab
    calls.length = 0;
    await space.onTabUpdated(10, "https://example.com/navigated");
    expect(calls).toContainEqual({ method: "injectLiveScript", args: [10] });
    expect(calls).toContainEqual({
      method: "sendLiveMessage",
      args: [10, { type: "tabpilot:live", action: "set_standby", locale: "en" }],
    });

    // When paused, onTabUpdated must NOT re-apply standby aura
    let resolveAct!: (val: BatchResult) => void;
    const { adapter: pauseAdapter, calls: pauseCalls } = createFakeAdapter({
      onLiveMessage(_tabId, msg) {
        if (msg.action === "act") {
          return new Promise<BatchResult>((resolve) => {
            resolveAct = resolve;
          });
        }
        if (msg.action === "pause") {
          resolveAct({
            ok: false,
            code: "paused_by_user",
            paused: true,
            completedSteps: 0,
            message: "Paused by user — waiting for human takeover",
          });
        }
        return { ok: true };
      },
    });
    const pausedSpace = createAgentSpace(pauseAdapter);
    await pausedSpace.execute({ action: "open", url: "https://example.com/" });
    const actPromise = pausedSpace.execute({ action: "act", actions: [{ op: "click", ref: "e1" }] });
    await new Promise((r) => setTimeout(r, 10));
    await pausedSpace.pause();
    await actPromise;
    expect(pausedSpace.getStatus().status).toBe("paused");

    pauseCalls.length = 0;
    await pausedSpace.onTabUpdated(10, "https://example.com/after-pause");
    expect(pauseCalls.some((c) => c.method === "sendLiveMessage")).toBe(false);
  });

  it("supports dual-channel wait_for_human (notify default): returns immediately and resumes via browser OR chat", async () => {
    const statuses: AgentSpaceStatus[] = [];
    const { adapter, calls } = createFakeAdapter();
    const space = createAgentSpace(adapter, { onStatusChange: (s) => statuses.push(s) });

    await space.execute({ action: "open", url: "https://example.com/login" });
    calls.length = 0;

    // Default mode is "notify": focuses tab, starts non-blocking handoff banner, returns immediately
    const notifyRes = await space.execute({
      action: "wait_for_human",
      reason: "Please log in to Starken",
    });
    expect(notifyRes).toEqual({
      ok: true,
      result: {
        waiting: true,
        tabId: 10,
        url: "https://example.com/login",
        title: "Title for https://example.com/login",
        reason: "Please log in to Starken",
        mode: "notify",
        nextStep:
          "Inform the user in chat what decision or input is needed. They can either click 'Continue agent' in the browser or reply in chat; your next browser_snapshot or browser_act will resume automatically.",
      },
    });
    expect(space.getStatus()).toMatchObject({
      status: "waiting_for_human",
      detail: "Please log in to Starken",
    });
    expect(calls).toContainEqual({ method: "focusTab", args: [10] });
    expect(calls).toContainEqual({
      method: "sendLiveMessage",
      args: [10, { type: "tabpilot:live", action: "start_handoff", reason: "Please log in to Starken", locale: "en" }],
    });

    // Unowned tab cannot clear handoff state
    await space.onHandoffResumed(999);
    expect(space.getStatus().status).toBe("waiting_for_human");

    // Path A: User clicks 'Continue agent' in Firefox -> onHandoffResumed clears waiting state & restores honest standby hint
    calls.length = 0;
    await space.onHandoffResumed(10);
    expect(space.getStatus()).toMatchObject({
      status: "idle",
      detail: "Resumed by user in browser",
    });
    expect(calls).toContainEqual({
      method: "sendLiveMessage",
      args: [
        10,
        {
          type: "tabpilot:live",
          action: "set_standby",
          locale: "en",
          text: "Ready — reply in chat to continue",
        },
      ],
    });

    // Path B: User replies in chat -> next browser_snapshot automatically clears waiting_for_human
    await space.execute({ action: "wait_for_human", reason: "Choose shipping option", mode: "notify" });
    expect(space.getStatus().status).toBe("waiting_for_human");
    const snapRes = await space.execute({ action: "snapshot" });
    expect(snapRes.ok).toBe(true);
    expect(space.getStatus().status).toBe("idle");

    // Path C: User replies in chat -> next browser_act automatically clears waiting_for_human
    await space.execute({ action: "wait_for_human", reason: "Confirm checkout", mode: "notify" });
    expect(space.getStatus().status).toBe("waiting_for_human");
    const actRes = await space.execute({ action: "act", actions: [{ op: "click", ref: "e1" }] });
    expect(actRes.ok).toBe(true);
    expect(space.getStatus().status).toBe("idle");
    expect(statuses.some((s) => s.status === "waiting_for_human")).toBe(true);
  });

  it("closeAll closes every owned tab and onTabRemoved updates owned set without touching unowned tabs", async () => {
    const { adapter, tabs } = createFakeAdapter();
    tabs.set(999, { tabId: 999, url: "https://personal.example/", title: "Personal", windowId: 1 });
    const closeSpy = vi.spyOn(adapter, "closeTab");
    const space = createAgentSpace(adapter);

    await space.execute({ action: "open", url: "https://example.com/1" });
    await space.execute({ action: "open", url: "https://example.com/2" });
    expect(space.getStatus().tabCount).toBe(2);

    // Ignoring unowned tab removal
    space.onTabRemoved(999);
    expect(space.getStatus().tabCount).toBe(2);

    // Removing active owned tab switches activeTabId to remaining owned tab
    space.onTabRemoved(11);
    expect(space.getStatus()).toEqual({ status: "idle", tabCount: 1, activeTabId: 10 });

    // closeAll closes remaining owned tab only
    await space.closeAll();
    expect(closeSpy).toHaveBeenCalledWith(10);
    expect(closeSpy).not.toHaveBeenCalledWith(999);
    expect(space.getStatus()).toEqual({ status: "idle", tabCount: 0, activeTabId: null });
    expect(tabs.has(999)).toBe(true);
  });

  it("accumulates per-tab live trace (open + act recordedSteps + goto coalescing), enforces tab_not_owned, and cleans up on close/remove/closeAll (S2)", async () => {
    let actCall = 0;
    const { adapter, tabs } = createFakeAdapter({
      onLiveMessage(_tabId, msg) {
        if (msg.action !== "act") return { ok: true };
        actCall++;
        if (actCall === 1) {
          return {
            ok: true,
            completedSteps: 1,
            navigateTo: "https://example.com/results",
            nextIndex: 2,
            remainingActions: msg.actions.slice(2),
            recordedSteps: [
              { op: "fill", target: { locators: [{ label: "Origin" }, { css: "#origin" }] }, value: "SCL" },
            ],
          } satisfies BatchResult;
        }
        return {
          ok: true,
          completedSteps: 1,
          recordedSteps: [
            { op: "click", target: { locators: [{ role: "button", name: "Search" }] } },
          ],
        } satisfies BatchResult;
      },
    });
    tabs.set(999, { tabId: 999, url: "https://personal.example/", title: "Personal", windowId: 1 });

    const space = createAgentSpace(adapter);
    await space.execute({ action: "open", url: "https://Example.COM/search" });
    // Consecutive identical goto on tab reuse is coalesced
    await space.execute({ action: "open", url: "https://Example.COM/search", newTab: false });

    await space.execute({
      action: "act",
      actions: [
        { op: "fill", ref: "e1", value: "SCL" },
        { op: "goto", url: "https://example.com/results" },
        { op: "click", ref: "e2" },
      ],
    });

    const traceRes = await space.execute({ action: "get_trace" });
    expect(traceRes).toEqual({
      ok: true,
      result: {
        tabId: 10,
        url: "https://example.com/results",
        title: "Title for https://example.com/results",
        domain: "example.com",
        steps: [
          { op: "goto", url: "https://Example.COM/search" },
          { op: "fill", target: { locators: [{ label: "Origin" }, { css: "#origin" }] }, value: "SCL" },
          { op: "goto", url: "https://example.com/results" },
          { op: "click", target: { locators: [{ role: "button", name: "Search" }] } },
        ],
      },
    });

    // Unowned tab fails with tab_not_owned
    const denied = await space.execute({ action: "get_trace", tabId: 999 });
    expect(denied).toMatchObject({ ok: false, error: { code: "tab_not_owned" } });

    // Open a second tab so we can verify close + onTabRemoved + closeAll cleanup
    await space.execute({ action: "open", url: "https://other.example/page" });
    await space.execute({ action: "close", tabId: 10 });
    expect(await space.execute({ action: "get_trace", tabId: 10 })).toMatchObject({
      ok: false,
      error: { code: "tab_not_owned" },
    });

    space.onTabRemoved(11);
    expect(await space.execute({ action: "get_trace", tabId: 11 })).toMatchObject({
      ok: false,
      error: { code: "tab_not_owned" },
    });

    await space.execute({ action: "open", url: "https://third.example/" });
    await space.closeAll();
    expect(await space.execute({ action: "get_trace", tabId: 12 })).toMatchObject({
      ok: false,
      error: { code: "tab_not_owned" },
    });
  });

  it("caps per-tab live trace at 200 steps (S2)", async () => {
    const manySteps = Array.from({ length: 210 }, (_, i) => ({
      op: "click" as const,
      target: { locators: [{ css: `#btn-${i}` }] },
    }));
    const { adapter } = createFakeAdapter({
      onLiveMessage(_tabId, msg) {
        if (msg.action === "act") {
          return { ok: true, completedSteps: 210, recordedSteps: manySteps } satisfies BatchResult;
        }
        return { ok: true };
      },
    });
    const space = createAgentSpace(adapter);
    await space.execute({ action: "open", url: "https://example.com/" });
    await space.execute({ action: "act", actions: [{ op: "click", ref: "e1" }] });

    const res = await space.execute({ action: "get_trace" });
    expect(res.ok).toBe(true);
    if (res.ok) {
      const trace = res.result as { steps: unknown[] };
      expect(trace.steps).toHaveLength(200);
      expect(trace.steps[0]).toEqual({ op: "goto", url: "https://example.com/" });
    }
  });

  it("tracks locale (default en), broadcasts set_locale to owned tabs, and includes locale on live content messages (S4)", async () => {
    const { adapter, calls } = createFakeAdapter();
    const space = createAgentSpace(adapter);

    expect(space.getLocale()).toBe("en");
    await space.execute({ action: "open", url: "https://example.com/a" });
    await space.execute({ action: "open", url: "https://example.com/b" });

    calls.length = 0;
    await space.setLocale("es");
    expect(space.getLocale()).toBe("es");

    expect(calls).toContainEqual({
      method: "sendLiveMessage",
      args: [10, { type: "tabpilot:live", action: "set_locale", locale: "es" }],
    });
    expect(calls).toContainEqual({
      method: "sendLiveMessage",
      args: [11, { type: "tabpilot:live", action: "set_locale", locale: "es" }],
    });

    calls.length = 0;
    await space.execute({ action: "open", url: "https://example.com/c" });
    expect(calls).toContainEqual({
      method: "sendLiveMessage",
      args: [12, { type: "tabpilot:live", action: "set_standby", locale: "es" }],
    });

    calls.length = 0;
    await space.execute({ action: "act", actions: [{ op: "click", ref: "e1" }] });
    expect(calls).toContainEqual({
      method: "sendLiveMessage",
      args: [12, { type: "tabpilot:live", action: "act", actions: [{ op: "click", ref: "e1" }], locale: "es" }],
    });

    calls.length = 0;
    await space.execute({ action: "wait_for_human", reason: "Confirma", mode: "notify" });
    expect(calls).toContainEqual({
      method: "sendLiveMessage",
      args: [12, { type: "tabpilot:live", action: "start_handoff", reason: "Confirma", locale: "es" }],
    });

    calls.length = 0;
    await space.execute({ action: "wait_for_human", reason: "Ingresa 2FA", mode: "block" });
    expect(calls).toContainEqual({
      method: "sendLiveMessage",
      args: [12, { type: "tabpilot:live", action: "wait_for_human", reason: "Ingresa 2FA", locale: "es" }],
    });
  });

  it("releases tabs instead of closing when keepTabsOpen is true, unless force is true or closeAll is called (S2)", async () => {
    const { adapter, tabs, calls } = createFakeAdapter();
    const closeSpy = vi.spyOn(adapter, "closeTab");
    const space = createAgentSpace(adapter, { config: { keepTabsOpen: true } });

    expect(space.getConfig()).toEqual({
      locale: "en",
      keepTabsOpen: true,
      pauseOnBrowserPrompts: true,
      showVisualOverlay: true,
      autoLearnRecipes: true,
    });

    await space.execute({ action: "open", url: "https://example.com/keep" });
    await space.execute({ action: "open", url: "https://example.com/force" });
    await space.execute({ action: "open", url: "https://example.com/space" });
    calls.length = 0;

    // Normal browser_close releases ownership and hides overlay without closing the tab
    const released = await space.execute({ action: "close", tabId: 10 });
    expect(released).toEqual({
      ok: true,
      result: { closed: false, keptOpen: true, released: true, tabId: 10 },
    });
    expect(closeSpy).not.toHaveBeenCalledWith(10);
    expect(tabs.has(10)).toBe(true);
    expect(calls).toContainEqual({
      method: "sendLiveMessage",
      args: [10, { type: "tabpilot:live", action: "hide_overlay" }],
    });
    // Released tab is no longer owned by Agent Space
    expect(await space.execute({ action: "snapshot", tabId: 10 })).toMatchObject({
      ok: false,
      error: { code: "tab_not_owned" },
    });

    // force: true still closes the tab even when keepTabsOpen is true
    const forced = await space.execute({ action: "close", tabId: 11, force: true });
    expect(forced).toEqual({ ok: true, result: { closed: true, tabId: 11 } });
    expect(closeSpy).toHaveBeenCalledWith(11);
    expect(tabs.has(11)).toBe(false);

    // Sidebar "Close space" (closeAll) still closes remaining owned tabs
    await space.closeAll();
    expect(closeSpy).toHaveBeenCalledWith(12);
    expect(tabs.has(12)).toBe(false);
    expect(tabs.has(10)).toBe(true);
  });

  it("respects showVisualOverlay toggle on open, act, and live setConfig updates (S2)", async () => {
    const { adapter, calls } = createFakeAdapter();
    const hookCalls: Array<{ tabId: number; token: string }> = [];
    adapter.injectPermissionHook = async (tabId, token) => {
      hookCalls.push({ tabId, token });
    };

    const space = createAgentSpace(adapter, { config: { showVisualOverlay: false } });
    await space.execute({ action: "open", url: "https://example.com/quiet" });

    // Live script and permission hook are still injected, but set_standby is skipped
    expect(calls).toContainEqual({ method: "injectLiveScript", args: [10] });
    expect(hookCalls).toHaveLength(1);
    expect(
      calls.some((c) => c.method === "sendLiveMessage" && (c.args[1] as LiveContentMessage).action === "set_standby"),
    ).toBe(false);

    // act forces visual: false when showVisualOverlay is disabled
    calls.length = 0;
    await space.execute({ action: "act", actions: [{ op: "click", ref: "e1" }], visual: true });
    expect(calls).toContainEqual({
      method: "sendLiveMessage",
      args: [
        10,
        { type: "tabpilot:live", action: "act", actions: [{ op: "click", ref: "e1" }], locale: "en", visual: false },
      ],
    });

    // Enabling showVisualOverlay broadcasts set_standby to owned tabs
    calls.length = 0;
    await space.setConfig({ showVisualOverlay: true });
    expect(calls).toContainEqual({
      method: "sendLiveMessage",
      args: [10, { type: "tabpilot:live", action: "set_standby", locale: "en" }],
    });

    // Disabling showVisualOverlay broadcasts hide_overlay to owned tabs
    calls.length = 0;
    await space.setConfig({ showVisualOverlay: false });
    expect(calls).toContainEqual({
      method: "sendLiveMessage",
      args: [10, { type: "tabpilot:live", action: "hide_overlay" }],
    });
  });

  it("wires nonce-matched permission observer and pauses/gates on browser permission prompts until resolved or resumed (S3)", async () => {
    let pendingOnPage: { type: "geolocation" | "notifications"; origin: string; requestedAt: number } | null = null;
    let bridgeInitialized = false;
    const hookTokens: Array<{ tabId: number; token: string }> = [];

    const { adapter, calls } = createFakeAdapter({
      onLiveMessage(_tabId, msg) {
        if (msg.action === "init_permission_bridge") {
          const reused = bridgeInitialized;
          bridgeInitialized = true;
          return { ok: true, reused };
        }
        if (msg.action === "check_pending_prompt") {
          return { pending: pendingOnPage };
        }
        if (msg.action === "snapshot") {
          return { untrustedPageData: true, url: "https://cinemark.cl/", title: "Cinemark", elements: [] };
        }
        if (msg.action === "act") {
          return { ok: true, completedSteps: msg.actions.length } satisfies BatchResult;
        }
        return { ok: true };
      },
    });
    adapter.injectPermissionHook = async (tabId, token) => {
      hookTokens.push({ tabId, token });
    };

    const space = createAgentSpace(adapter, { config: { locale: "es", pauseOnBrowserPrompts: true } });
    await space.execute({ action: "open", url: "https://cinemark.cl/" });

    // Token sent to init_permission_bridge matches the token passed to injectPermissionHook
    const initCall = calls.find(
      (c) => c.method === "sendLiveMessage" && (c.args[1] as LiveContentMessage).action === "init_permission_bridge",
    );
    expect(initCall).toBeDefined();
    const sentToken = (initCall!.args[1] as { channelToken: string }).channelToken;
    expect(sentToken.length).toBeGreaterThanOrEqual(16);
    expect(hookTokens).toEqual([{ tabId: 10, token: sentToken }]);

    // Same-document onTabUpdated reuses existing bridge without re-injecting hook with mismatched token
    await space.onTabUpdated(10, "https://cinemark.cl/#cartelera");
    expect(hookTokens).toHaveLength(1);

    // Unowned tab prompt event is ignored
    await space.onBrowserPromptEvent(999, {
      event: "prompt_requested",
      type: "geolocation",
      origin: "https://evil.example",
    });
    expect(space.getStatus().status).toBe("idle");

    // Owned tab triggers geolocation permission prompt -> focuses tab, enters waiting_for_human with localized Spanish reason, starts handoff
    calls.length = 0;
    pendingOnPage = { type: "geolocation", origin: "https://cinemark.cl", requestedAt: Date.now() };
    await space.onBrowserPromptEvent(10, {
      event: "prompt_requested",
      type: "geolocation",
      origin: "https://cinemark.cl",
    });

    expect(space.getStatus()).toMatchObject({
      status: "waiting_for_human",
      detail: expect.stringMatching(/ubicación/i),
    });
    expect(calls).toContainEqual({ method: "focusTab", args: [10] });
    expect(calls).toContainEqual({
      method: "sendLiveMessage",
      args: [
        10,
        {
          type: "tabpilot:live",
          action: "start_handoff",
          reason: expect.stringMatching(/ubicación/i),
          locale: "es",
        },
      ],
    });

    // While still pending, snapshot and act return handoff_required instead of bypassing the prompt
    const blockedSnap = await space.execute({ action: "snapshot" });
    expect(blockedSnap).toMatchObject({ ok: false, error: { code: "handoff_required" } });
    const blockedAct = await space.execute({ action: "act", actions: [{ op: "click", ref: "e1" }] });
    expect(blockedAct).toMatchObject({ ok: false, error: { code: "handoff_required" } });

    // Resolving the prompt automatically clears waiting_for_human and restores standby
    calls.length = 0;
    pendingOnPage = null;
    await space.onBrowserPromptEvent(10, {
      event: "prompt_resolved",
      type: "geolocation",
      origin: "https://cinemark.cl",
    });
    expect(space.getStatus().status).toBe("idle");
    expect(calls).toContainEqual({
      method: "sendLiveMessage",
      args: [10, { type: "tabpilot:live", action: "set_standby", locale: "es" }],
    });

    // Now snapshot succeeds normally
    expect((await space.execute({ action: "snapshot" })).ok).toBe(true);

    // If user disables pauseOnBrowserPrompts, prompt events do not pause or block snapshot
    await space.setConfig({ pauseOnBrowserPrompts: false });
    pendingOnPage = { type: "notifications", origin: "https://cinemark.cl", requestedAt: Date.now() };
    await space.onBrowserPromptEvent(10, {
      event: "prompt_requested",
      type: "notifications",
      origin: "https://cinemark.cl",
    });
    expect(space.getStatus().status).toBe("idle");
    expect((await space.execute({ action: "snapshot" })).ok).toBe(true);
  });

  it("pauses an in-flight act batch as handoff_required when a browser permission prompt fires mid-batch (S3)", async () => {
    let resolveAct!: (val: BatchResult) => void;
    const { adapter } = createFakeAdapter({
      onLiveMessage(_tabId, msg) {
        if (msg.action === "act") {
          return new Promise<BatchResult>((resolve) => {
            resolveAct = resolve;
          });
        }
        if (msg.action === "pause") {
          resolveAct({
            ok: false,
            code: "paused_by_user",
            paused: true,
            completedSteps: 1,
            message: "Paused by user — waiting for human takeover",
          });
          return { ok: true };
        }
        if (msg.action === "check_pending_prompt") {
          return { pending: { type: "geolocation", origin: "https://starken.cl", requestedAt: Date.now() } };
        }
        return { ok: true };
      },
    });

    const space = createAgentSpace(adapter);
    await space.execute({ action: "open", url: "https://starken.cl/" });

    const actPromise = space.execute({
      action: "act",
      actions: [
        { op: "click", ref: "e1" },
        { op: "fill", ref: "e2", value: "Viña del Mar" },
      ],
    });

    await new Promise((r) => setTimeout(r, 10));
    await space.onBrowserPromptEvent(10, {
      event: "prompt_requested",
      type: "geolocation",
      origin: "https://starken.cl",
    });

    const outcome = await actPromise;
    expect(outcome).toMatchObject({ ok: false, error: { code: "handoff_required" } });
    expect(space.getStatus().status).toBe("waiting_for_human");

    // Clicking Continue (onHandoffResumed) unblocks pending prompt even if browser callback never fired
    await space.onHandoffResumed(10);
    expect(space.getStatus().status).toBe("idle");
  });

  it("releases a tab via action 'release' without closing it, drops ownership, hides overlay, and never re-attaches on navigation", async () => {
    const { adapter, tabs, calls } = createFakeAdapter();
    const closeSpy = vi.spyOn(adapter, "closeTab");
    const space = createAgentSpace(adapter, { config: { keepTabsOpen: false } });

    await space.execute({ action: "open", url: "https://starken.cl/cart" });
    expect(space.getStatus().tabCount).toBe(1);
    calls.length = 0;

    // Release active tab (default tabId) without closing
    const res = await space.execute({ action: "release" });
    expect(res).toEqual({
      ok: true,
      result: { released: true, keptOpen: true, tabId: 10 },
    });
    expect(closeSpy).not.toHaveBeenCalled();
    expect(tabs.has(10)).toBe(true);
    expect(space.getStatus()).toMatchObject({ status: "idle", tabCount: 0, activeTabId: null });
    expect(calls).toContainEqual({
      method: "sendLiveMessage",
      args: [10, { type: "tabpilot:live", action: "hide_overlay" }],
    });

    // Security S4: agent can no longer access the released tab
    const afterSnap = await space.execute({ action: "snapshot", tabId: 10 });
    expect(afterSnap).toMatchObject({ ok: false, error: { code: "tab_not_owned" } });

    // Navigating the released tab does NOT re-inject the overlay
    calls.length = 0;
    await space.onTabUpdated(10, "https://starken.cl/checkout");
    expect(calls).toHaveLength(0);

    // Refuses releasing an unowned tab
    const badRelease = await space.execute({ action: "release", tabId: 999 });
    expect(badRelease).toMatchObject({ ok: false, error: { code: "tab_not_owned" } });
  });

  it("handles in-page releaseTab, releaseAll, and onTabPaused / pause even while idle or waiting_for_human", async () => {
    const { adapter, tabs, calls } = createFakeAdapter();
    const space = createAgentSpace(adapter);

    await space.execute({ action: "open", url: "https://starken.cl/a" });
    await space.execute({ action: "open", url: "https://starken.cl/b" });
    calls.length = 0;

    // Pause while idle with owned tabs transitions status to paused and sends pause to tab
    await space.pause();
    expect(space.getStatus().status).toBe("paused");
    expect(calls).toContainEqual({
      method: "sendLiveMessage",
      args: [11, { type: "tabpilot:live", action: "pause" }],
    });

    // Waiting for human -> in-page onTabPaused transitions cleanly to paused and clears waiting state
    await space.execute({ action: "wait_for_human", tabId: 10, reason: "Log in", mode: "notify" });
    expect(space.getStatus().status).toBe("waiting_for_human");
    await space.onTabPaused(10);
    expect(space.getStatus().status).toBe("paused");

    // In-page releaseTab drops ownership of tab 10 without closing it
    await space.releaseTab(10);
    expect(tabs.has(10)).toBe(true);
    expect(space.getStatus().tabCount).toBe(1);

    // Sidebar releaseAll releases remaining owned tabs without closing them
    await space.releaseAll();
    expect(tabs.has(11)).toBe(true);
    expect(space.getStatus()).toMatchObject({ status: "idle", tabCount: 0, activeTabId: null });
  });

  it("persists and broadcasts pill corner across owned tabs and newly opened tabs", async () => {
    const { adapter, calls } = createFakeAdapter();
    const space = createAgentSpace(adapter);

    expect(space.getPillCorner()).toBe("bottom-right");
    await space.execute({ action: "open", url: "https://sodimac.cl/" });
    calls.length = 0;

    await space.setPillCorner("top-left");
    expect(space.getPillCorner()).toBe("top-left");
    expect(calls).toContainEqual({
      method: "sendLiveMessage",
      args: [10, { type: "tabpilot:live", action: "set_corner", corner: "top-left" }],
    });

    // Newly opened tab automatically receives the saved corner
    calls.length = 0;
    await space.execute({ action: "open", url: "https://sodimac.cl/basket", newTab: true });
    expect(calls).toContainEqual({
      method: "sendLiveMessage",
      args: [11, { type: "tabpilot:live", action: "set_corner", corner: "top-left" }],
    });
  });

  it("runs the remaining actions after the adapter reports a click-triggered navigation and sums completedSteps (S4)", async () => {
    const sent: unknown[][] = [];
    let actCallCount = 0;
    const { adapter, calls } = createFakeAdapter({
      onLiveMessage(_tabId, msg) {
        if (msg.action !== "act") return { ok: true };
        sent.push(msg.actions);
        actCallCount++;
        if (actCallCount === 1) {
          return {
            ok: true,
            completedSteps: 1,
            navigated: true,
            remainingActions: msg.actions.slice(1),
            recordedSteps: [{ op: "click", target: { locators: [{ kind: "text", value: "Next" }] } }],
          } as unknown as BatchResult;
        }
        return { ok: true, completedSteps: msg.actions.length } satisfies BatchResult;
      },
    });
    const space = createAgentSpace(adapter);
    await space.execute({ action: "open", url: "https://example.com/start" });

    const res = await space.execute({
      action: "act",
      actions: [
        { op: "click", ref: "e1" },
        { op: "fill", ref: "e2", value: "hello" },
      ],
      snapshotAfter: false,
    });

    expect(sent).toEqual([
      [
        { op: "click", ref: "e1" },
        { op: "fill", ref: "e2", value: "hello" },
      ],
      [{ op: "fill", ref: "e2", value: "hello" }],
    ]);
    expect(res).toMatchObject({ ok: true, result: { completedSteps: 2 } });
    expect(calls.filter((c) => c.method === "navigate")).toHaveLength(0);
  });

  it("names the confirmed completed count when the adapter could not resume after a click-triggered navigation (S4)", async () => {
    const { adapter } = createFakeAdapter({
      onLiveMessage(_tabId, msg) {
        if (msg.action !== "act") return { ok: true };
        return {
          ok: false,
          code: "step_failed",
          message: "A click or key press navigated the page but the remaining actions could not be resumed: timeout.",
          completedSteps: 1,
          navigationInterrupted: true,
        } satisfies BatchResult;
      },
    });
    const space = createAgentSpace(adapter);
    await space.execute({ action: "open", url: "https://example.com/start" });

    const res = await space.execute({
      action: "act",
      actions: [
        { op: "click", ref: "e1" },
        { op: "fill", ref: "e2", value: "hello" },
      ],
    });

    expect(res).toEqual({
      ok: false,
      error: {
        code: "step_failed",
        message:
          "A click or key press navigated the page but the remaining actions could not be resumed: timeout. Confirmed completed: 1 of 2 actions; the rest did not run.",
      },
    });
  });
});

describe("snapshot revisions in the Agent Space (S6, S7)", () => {
  const fullSnap = (revision: number, documentId = "docA") => ({
    untrustedPageData: true,
    revision,
    documentId,
    url: "https://example.com/",
    title: "T",
    elementCount: 1,
    elements: [{ ref: "e1", role: "button", name: "Go" }],
  });
  const diffSnap = (baseRevision: number, revision: number, documentId = "docA") => ({
    untrustedPageData: true,
    kind: "diff",
    documentId,
    baseRevision,
    revision,
    elementCount: 1,
    changed: [{ ref: "e1", name: "Done" }],
  });

  function setup() {
    let revision = 0;
    const actMessages: Array<Extract<LiveContentMessage, { action: "act" }>> = [];
    const harness = createFakeAdapter({
      onLiveMessage(_tabId, msg) {
        if (msg.action === "snapshot") return fullSnap(++revision);
        if (msg.action === "act") {
          actMessages.push(msg);
          const base = msg.snapshotBase;
          const reply =
            msg.snapshotAfter === "full" || !base || base.revision !== revision
              ? fullSnap(++revision)
              : diffSnap(revision, ++revision);
          return { ok: true, completedSteps: msg.actions.length, snapshot: reply };
        }
        return { ok: true };
      },
    });
    return { ...harness, actMessages };
  }

  it("sends the last delivered revision as the base of the next act and hides the document id from the agent", async () => {
    const { adapter, actMessages } = setup();
    const space = createAgentSpace(adapter);
    await space.execute({ action: "open", url: "https://example.com/" });

    const act: BrowserCommand = { action: "act", actions: [{ op: "click", ref: "e1" }] };
    const first = await space.execute(act);
    expect(actMessages[0]).not.toHaveProperty("snapshotBase");
    expect(first).toMatchObject({ ok: true, result: { snapshot: { revision: 1, elements: [{ ref: "e1" }] } } });
    expect(JSON.stringify(first)).not.toContain("documentId");

    const second = await space.execute(act);
    expect(actMessages[1]!.snapshotBase).toEqual({ documentId: "docA", revision: 1 });
    expect(second).toMatchObject({
      ok: true,
      result: { snapshot: { kind: "diff", baseRevision: 1, revision: 2, changed: [{ ref: "e1", name: "Done" }] } },
    });
    expect(JSON.stringify(second)).not.toContain("documentId");

    // The diff became the new base.
    await space.execute(act);
    expect(actMessages[2]!.snapshotBase).toEqual({ documentId: "docA", revision: 2 });
  });

  it("uses an explicit browser_snapshot as the new base", async () => {
    const { adapter, actMessages } = setup();
    const space = createAgentSpace(adapter);
    await space.execute({ action: "open", url: "https://example.com/" });

    const snap = await space.execute({ action: "snapshot" });
    expect(snap).toMatchObject({ ok: true, result: { revision: 1 } });
    expect(JSON.stringify(snap)).not.toContain("documentId");

    await space.execute({ action: "act", actions: [{ op: "click", ref: "e1" }] });
    expect(actMessages[0]!.snapshotBase).toEqual({ documentId: "docA", revision: 1 });
  });

  it("sends no base for snapshotAfter 'full' and forwards snapshot options", async () => {
    const { adapter, actMessages } = setup();
    const space = createAgentSpace(adapter);
    await space.execute({ action: "open", url: "https://example.com/" });
    await space.execute({ action: "snapshot", mode: "full" });

    await space.execute({
      action: "act",
      actions: [{ op: "click", ref: "e1" }],
      snapshotAfter: "full",
      includeBbox: true,
      interactiveOnly: false,
      includeText: false,
    });
    expect(actMessages[0]).toMatchObject({
      snapshotAfter: "full",
      includeBbox: true,
      interactiveOnly: false,
      includeText: false,
    });
    expect(actMessages[0]).not.toHaveProperty("snapshotBase");
  });

  it("forgets the base when the tab is reopened or closed", async () => {
    const { adapter, actMessages } = setup();
    const space = createAgentSpace(adapter);
    await space.execute({ action: "open", url: "https://example.com/" });
    await space.execute({ action: "snapshot" });

    await space.execute({ action: "open", url: "https://example.com/other", newTab: false });
    await space.execute({ action: "act", actions: [{ op: "click", ref: "e1" }] });
    expect(actMessages[0]).not.toHaveProperty("snapshotBase");
  });

  it("does not record a base when the page snapshot carries no revision", async () => {
    const actMessages: Array<Extract<LiveContentMessage, { action: "act" }>> = [];
    const { adapter } = createFakeAdapter({
      onLiveMessage(_tabId, msg) {
        if (msg.action === "act") {
          actMessages.push(msg);
          return { ok: true, completedSteps: 1, snapshot: { untrustedPageData: true, elements: [] } };
        }
        return { ok: true };
      },
    });
    const space = createAgentSpace(adapter);
    await space.execute({ action: "open", url: "https://example.com/" });
    await space.execute({ action: "act", actions: [{ op: "click", ref: "e1" }] });
    await space.execute({ action: "act", actions: [{ op: "click", ref: "e1" }] });
    expect(actMessages[1]).not.toHaveProperty("snapshotBase");
  });
});

describe("createAgentSpace: ownership survives navigation (S5)", () => {
  const gotoReply = (url: string) => ({
    ok: true,
    completedSteps: 0,
    navigateTo: url,
    remainingActions: [{ op: "click", ref: "e1" }],
  });

  it("keeps the tab after a goto in the same tab even when the browser swaps its id (open newTab:false)", async () => {
    const { adapter, tabs } = createFakeAdapter();
    const space = createAgentSpace(adapter);
    await space.execute({ action: "open", url: "https://example.com/a" });
    const navigate = adapter.navigate;
    adapter.navigate = async (tabId, url) => {
      const info = await navigate(tabId, url);
      // Chrome replaced tab 10 by tab 50 while it loaded.
      tabs.delete(10);
      const swapped = { ...info, tabId: 50 };
      tabs.set(50, swapped);
      return swapped;
    };

    const reused = await space.execute({ action: "open", url: "https://example.com/b", newTab: false });
    expect(reused).toMatchObject({ ok: true, result: { tabId: 50, url: "https://example.com/b" } });
    expect(space.getStatus()).toMatchObject({ tabCount: 1, activeTabId: 50 });
    const listed = await space.execute({ action: "tabs" });
    expect(listed).toMatchObject({ ok: true, result: { tabs: [{ tabId: 50, active: true }] } });
    expect(await space.execute({ action: "snapshot" })).toMatchObject({ ok: true });
    // The id the agent still holds keeps working.
    expect(await space.execute({ action: "snapshot", tabId: 10 })).toMatchObject({ ok: true });
  });

  it("keeps the tab after a goto step inside browser_act when the tab id is swapped", async () => {
    let first = true;
    const { adapter, tabs, calls } = createFakeAdapter({
      onLiveMessage: (_id, msg) => {
        if (msg.action === "act") {
          if (first) {
            first = false;
            return gotoReply("https://example.com/next");
          }
          return { ok: true, completedSteps: 1, snapshot: { untrustedPageData: true, elements: [] } };
        }
        return { ok: true };
      },
    });
    const space = createAgentSpace(adapter);
    await space.execute({ action: "open", url: "https://example.com/a" });
    const navigate = adapter.navigate;
    adapter.navigate = async (tabId, url) => {
      const info = await navigate(tabId, url);
      tabs.delete(10);
      tabs.set(60, { ...info, tabId: 60 });
      return { ...info, tabId: 60 };
    };

    const outcome = await space.execute({ action: "act", actions: [{ op: "goto", url: "https://example.com/next" }, { op: "click", ref: "e1" }] });
    expect(outcome).toMatchObject({ ok: true, result: { tabId: 60 } });
    expect(space.getStatus()).toMatchObject({ tabCount: 1, activeTabId: 60 });
    // The rest of the batch ran in the new tab.
    expect(calls.filter((c) => c.method === "sendLiveMessage" && (c.args[1] as { action: string }).action === "act").map((c) => c.args[0])).toEqual([10, 60]);
    expect(await space.execute({ action: "tabs" })).toMatchObject({ ok: true, result: { tabs: [{ tabId: 60 }] } });
  });

  it("onTabReplaced moves ownership, active tab, trace and waiting state to the new id", async () => {
    const { adapter, tabs } = createFakeAdapter();
    const space = createAgentSpace(adapter);
    await space.execute({ action: "open", url: "https://example.com/a" });
    await space.execute({ action: "open", url: "https://example.org/b" });
    await space.execute({ action: "act", actions: [{ op: "click", ref: "e1" }], tabId: 11 });
    tabs.set(70, { ...tabs.get(11)!, tabId: 70 });
    tabs.delete(11);

    space.onTabReplaced(70, 11);

    expect(space.getStatus()).toMatchObject({ tabCount: 2, activeTabId: 70 });
    const listed = await space.execute({ action: "tabs" });
    expect(listed).toMatchObject({ ok: true, result: { tabs: [{ tabId: 10 }, { tabId: 70, active: true }] } });
    expect(await space.execute({ action: "snapshot" })).toMatchObject({ ok: true });
    expect(await space.execute({ action: "get_trace", tabId: 11 })).toMatchObject({ ok: true, result: { tabId: 70 } });
    // The stale removal event for the old id must not touch the new tab.
    space.onTabRemoved(11);
    expect(space.getStatus()).toMatchObject({ tabCount: 2, activeTabId: 70 });
  });

  it("adopts the new id when the adapter resolves a swapped id on lookup", async () => {
    const { adapter, tabs } = createFakeAdapter();
    const space = createAgentSpace(adapter);
    await space.execute({ action: "open", url: "https://example.com/a" });
    const getTab = adapter.getTab;
    tabs.set(80, { ...tabs.get(10)!, tabId: 80 });
    tabs.delete(10);
    adapter.getTab = async (id) => (id === 10 ? getTab(80) : getTab(id));

    expect(await space.execute({ action: "tabs" })).toMatchObject({ ok: true, result: { tabs: [{ tabId: 80, active: true }] } });
    expect(space.getStatus()).toMatchObject({ tabCount: 1, activeTabId: 80 });
  });

  it("does not drop a tab because one lookup failed", async () => {
    const { adapter } = createFakeAdapter();
    const space = createAgentSpace(adapter);
    await space.execute({ action: "open", url: "https://example.com/a" });
    const getTab = adapter.getTab;
    adapter.getTab = async () => {
      throw new Error("transient browser error");
    };
    expect(await space.execute({ action: "tabs" })).toMatchObject({ ok: true, result: { tabs: [] } });
    adapter.getTab = getTab;
    expect(space.getStatus()).toMatchObject({ tabCount: 1, activeTabId: 10 });
    expect(await space.execute({ action: "snapshot" })).toMatchObject({ ok: true });
  });

  it("returns tab_lost when the owned tab was really closed, on every later default call", async () => {
    const { adapter, tabs } = createFakeAdapter();
    const space = createAgentSpace(adapter);
    await space.execute({ action: "open", url: "https://example.com/a" });
    tabs.delete(10);

    const snap = await space.execute({ action: "snapshot" });
    expect(snap).toMatchObject({ ok: false, error: { code: "tab_lost" } });
    expect((snap as { error: { message: string } }).error.message).toContain("10");
    expect(await space.execute({ action: "act", actions: [{ op: "click", ref: "e1" }] })).toMatchObject({ ok: false, error: { code: "tab_lost" } });
    expect(await space.execute({ action: "screenshot" })).toMatchObject({ ok: false, error: { code: "tab_lost" } });

    // Opening a new tab starts over.
    expect(await space.execute({ action: "open", url: "https://example.com/c" })).toMatchObject({ ok: true });
    expect(await space.execute({ action: "snapshot" })).toMatchObject({ ok: true });
  });

  it("returns tab_lost after the browser reports the removal of the active tab, but invalid_request when nothing was ever open", async () => {
    const { adapter } = createFakeAdapter();
    const space = createAgentSpace(adapter);
    expect(await space.execute({ action: "snapshot" })).toMatchObject({ ok: false, error: { code: "invalid_request" } });

    await space.execute({ action: "open", url: "https://example.com/a" });
    space.onTabRemoved(10);
    expect(await space.execute({ action: "snapshot" })).toMatchObject({ ok: false, error: { code: "tab_lost" } });
  });

  it("a tab the agent closed itself is not reported as lost", async () => {
    const { adapter } = createFakeAdapter();
    const space = createAgentSpace(adapter);
    await space.execute({ action: "open", url: "https://example.com/a" });
    await space.execute({ action: "close", tabId: 10 });
    space.onTabRemoved(10); // the browser event that follows the close
    expect(await space.execute({ action: "snapshot" })).toMatchObject({ ok: false, error: { code: "invalid_request" } });
  });

  it("propagates afterPendingNavigation only on the round following navigationLikely without navigated", async () => {
    let round = 0;
    const seenMessages: Array<Extract<LiveContentMessage, { action: "act" }>> = [];
    const { adapter } = createFakeAdapter({
      onLiveMessage(_tabId, msg) {
        if (msg.action !== "act") return { ok: true };
        seenMessages.push(msg);
        round++;
        if (round === 1) {
          // Flagged click timed out without navigating yet: next round must carry afterPendingNavigation: true
          return {
            ok: true,
            completedSteps: 1,
            navigationLikely: true,
            remainingActions: msg.actions.slice(1),
          } satisfies BatchResult;
        }
        if (round === 2) {
          // Confirmed navigation: next round must NOT carry afterPendingNavigation
          return {
            ok: true,
            completedSteps: 1,
            navigated: true,
            navigationLikely: true,
            remainingActions: msg.actions.slice(1),
          } satisfies BatchResult;
        }
        return { ok: true, completedSteps: msg.actions.length } satisfies BatchResult;
      },
    });

    const space = createAgentSpace(adapter);
    await space.execute({ action: "open", url: "https://example.com/start" });

    const res = await space.execute({
      action: "act",
      actions: [
        { op: "click", ref: "e1" },
        { op: "click", ref: "e2" },
        { op: "scroll", direction: "down" },
      ],
      snapshotAfter: false,
    });

    expect(res).toMatchObject({ ok: true, result: { completedSteps: 3 } });
    expect(seenMessages).toHaveLength(3);
    expect(seenMessages[0]!.afterPendingNavigation).toBeUndefined();
    expect(seenMessages[1]!.afterPendingNavigation).toBe(true);
    expect(seenMessages[2]!.afterPendingNavigation).toBeUndefined();
  });

  it("returns currently owned tab IDs via getOwnedTabIds() across open, replace, release, remove, and closeAll", async () => {
    const { adapter } = createFakeAdapter();
    const space = createAgentSpace(adapter);

    expect(space.getOwnedTabIds()).toEqual([]);

    await space.execute({ action: "open", url: "https://example.com/a" });
    await space.execute({ action: "open", url: "https://example.com/b" });
    await space.execute({ action: "open", url: "https://example.com/c" });
    expect(space.getOwnedTabIds()).toEqual([10, 11, 12]);

    // Returned array is a defensive copy
    const snapshot = space.getOwnedTabIds();
    snapshot.push(999);
    expect(space.getOwnedTabIds()).toEqual([10, 11, 12]);

    // Tab replacement preserves order with the new id
    space.onTabReplaced(21, 11);
    expect(space.getOwnedTabIds()).toEqual([10, 21, 12]);

    // Releasing and removing drop those ids
    await space.releaseTab(10);
    expect(space.getOwnedTabIds()).toEqual([21, 12]);

    space.onTabRemoved(21);
    expect(space.getOwnedTabIds()).toEqual([12]);

    await space.closeAll();
    expect(space.getOwnedTabIds()).toEqual([]);
  });
});

describe("createAgentSpace: bounded standby aura and setup (S5)", () => {
  it("returns ok from open promptly even when injectLiveScript stalls indefinitely during standby setup", async () => {
    vi.useFakeTimers();
    try {
      const { adapter } = createFakeAdapter();
      adapter.injectLiveScript = () => new Promise(() => {});
      const space = createAgentSpace(adapter);

      let settled = false;
      const opening = space.execute({ action: "open", url: "https://www.starken.cl/" }).then((res) => {
        settled = true;
        return res;
      });

      await vi.advanceTimersByTimeAsync(5_500);
      expect(settled).toBe(true);
      const res = await opening;
      expect(res).toEqual({
        ok: true,
        result: { tabId: 10, url: "https://www.starken.cl/", title: "Title for https://www.starken.cl/" },
      });
      expect(space.isTabOwned(10)).toBe(true);
      expect(space.getStatus()).toMatchObject({ status: "idle", tabCount: 1, activeTabId: 10 });
    } finally {
      vi.useRealTimers();
    }
  });

  it("returns ok from open promptly even when init_permission_bridge stalls indefinitely", async () => {
    vi.useFakeTimers();
    try {
      const { adapter } = createFakeAdapter({
        onLiveMessage(_tabId, msg) {
          if (msg.action === "init_permission_bridge") return new Promise(() => {});
          return { ok: true };
        },
      });
      const space = createAgentSpace(adapter);

      let settled = false;
      const opening = space.execute({ action: "open", url: "https://www.starken.cl/" }).then((res) => {
        settled = true;
        return res;
      });

      await vi.advanceTimersByTimeAsync(5_500);
      expect(settled).toBe(true);
      expect(await opening).toEqual({
        ok: true,
        result: { tabId: 10, url: "https://www.starken.cl/", title: "Title for https://www.starken.cl/" },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("bounds onTabUpdated handoff restoration when setup stalls", async () => {
    vi.useFakeTimers();
    try {
      const { adapter } = createFakeAdapter();
      const space = createAgentSpace(adapter);
      await space.execute({ action: "open", url: "https://www.starken.cl/" });
      await space.execute({ action: "wait_for_human", reason: "Complete verification", mode: "notify" });

      adapter.injectLiveScript = () => new Promise(() => {});
      let settled = false;
      const updating = space.onTabUpdated(10, "https://www.starken.cl/redirect").then(() => {
        settled = true;
      });

      await vi.advanceTimersByTimeAsync(5_500);
      expect(settled).toBe(true);
      await updating;
    } finally {
      vi.useRealTimers();
    }
  });

  it("allows act starting with goto when the owned tab is transiently on about:blank", async () => {
    const { adapter } = createFakeAdapter();
    const space = createAgentSpace(adapter);
    await space.execute({ action: "open", url: "https://www.starken.cl/cart" });

    // Simulate a tab mid-transition reporting about:blank before navigating to the goto target.
    const origGetTab = adapter.getTab;
    let firstLookup = true;
    adapter.getTab = async (tabId) => {
      const tab = await origGetTab(tabId);
      if (tab && firstLookup) {
        firstLookup = false;
        return { ...tab, url: "about:blank" };
      }
      return tab;
    };

    const res = await space.execute({
      action: "act",
      tabId: 10,
      actions: [{ op: "goto", url: "https://www.starken.cl/preemision" }],
      snapshotAfter: false,
    });
    expect(res).toMatchObject({ ok: true });
    expect((await origGetTab(10))?.url).toBe("https://www.starken.cl/preemision");
  });
});
