import { describe, expect, it, vi } from "vitest";
import type { PageClosedPushEvent, PageStatePushEvent, StateStreamEvent } from "@tabpilot/shared";
import { createLiveStateStore } from "../src/live-state.js";

const pushState = (
  tabId: number,
  seq: number,
  timestamp: number,
  snapshot: Record<string, unknown> = { url: `https://example.com/${tabId}/${seq}` },
): PageStatePushEvent => ({
  type: "page_state",
  tabId,
  seq,
  timestamp,
  snapshot,
});

const pushClosed = (tabId: number, timestamp: number): PageClosedPushEvent => ({
  type: "page_closed",
  tabId,
  timestamp,
});

describe("LiveStateStore", () => {
  it("stores page state per tab, tracks lastActiveTabId, and returns entries via get/list", () => {
    const store = createLiveStateStore();
    expect(store.get()).toBeNull();
    expect(store.list()).toEqual([]);

    const evt1 = store.update(pushState(10, 1, 1_000, { url: "https://a.test" }));
    expect(evt1).toEqual({
      type: "state_event",
      event: "page_state",
      tabId: 10,
      seq: 1,
      timestamp: 1_000,
      snapshot: { url: "https://a.test" },
    });
    expect(store.get()).toMatchObject({ tabId: 10, seq: 1, timestamp: 1_000, snapshot: { url: "https://a.test" } });
    expect(store.get(10)?.updatedAt).toBeTypeOf("number");

    store.update(pushState(20, 1, 1_100, { url: "https://b.test" }));
    expect(store.get()?.tabId).toBe(20);
    expect(store.get(10)?.tabId).toBe(10);
    expect(store.get(999)).toBeNull();
    expect(store.list().map((e) => e.tabId)).toEqual([10, 20]);
  });

  it("ignores stale lower seq for the same tab unless timestamp is >5s newer or seq === 1", () => {
    const store = createLiveStateStore();
    const seen: StateStreamEvent[] = [];
    store.subscribe((e) => seen.push(e));

    store.update(pushState(10, 5, 10_000, { step: "v5" }));
    expect(seen).toHaveLength(1);

    // Stale lower seq within 5s -> ignored and not fanned out
    store.update(pushState(10, 4, 12_000, { step: "stale-v4" }));
    expect(store.get(10)).toMatchObject({ seq: 5, snapshot: { step: "v5" } });
    expect(seen).toHaveLength(1);

    // Lower seq === 1 (navigation reset) -> accepted
    store.update(pushState(10, 1, 12_500, { step: "nav-v1" }));
    expect(store.get(10)).toMatchObject({ seq: 1, snapshot: { step: "nav-v1" } });
    expect(seen).toHaveLength(2);

    // Advance seq to 8
    store.update(pushState(10, 8, 13_000, { step: "v8" }));
    expect(seen).toHaveLength(3);

    // Lower seq with timestamp >5s newer -> accepted
    store.update(pushState(10, 2, 18_001, { step: "newer-ts-v2" }));
    expect(store.get(10)).toMatchObject({ seq: 2, snapshot: { step: "newer-ts-v2" } });
    expect(seen).toHaveLength(4);
  });

  it("caps stored tabs at maxTabs by evicting the oldest entry", () => {
    const store = createLiveStateStore({ maxTabs: 2 });
    store.update(pushState(1, 1, 1_000));
    store.update(pushState(2, 1, 2_000));
    store.update(pushState(3, 1, 3_000));

    expect(store.list().map((e) => e.tabId)).toEqual([2, 3]);
    expect(store.get(1)).toBeNull();
    expect(store.get()?.tabId).toBe(3);
  });

  it("removes closed tabs, updates lastActiveTabId, and fans out page_closed", () => {
    const store = createLiveStateStore();
    const seen: StateStreamEvent[] = [];
    store.subscribe((e) => seen.push(e));

    store.update(pushState(1, 1, 1_000));
    store.update(pushState(2, 1, 2_000));
    expect(store.get()?.tabId).toBe(2);

    const closed = store.closeTab(pushClosed(2, 2_500));
    expect(closed).toEqual({
      type: "state_event",
      event: "page_closed",
      tabId: 2,
      timestamp: 2_500,
    });
    expect(store.get(2)).toBeNull();
    expect(store.get()?.tabId).toBe(1);
    expect(seen.at(-1)).toEqual(closed);

    store.closeTab(pushClosed(1, 3_000));
    expect(store.get()).toBeNull();
    expect(store.list()).toEqual([]);
  });

  it("filters subscriptions by tabId, supports unsubscribe, and isolates listener errors", () => {
    const store = createLiveStateStore();
    const allEvents: StateStreamEvent[] = [];
    const tab7Events: StateStreamEvent[] = [];
    const badListener = vi.fn(() => {
      throw new Error("boom");
    });

    const unsubAll = store.subscribe((e) => allEvents.push(e));
    store.subscribe(badListener);
    const unsub7 = store.subscribe((e) => tab7Events.push(e), 7);

    store.update(pushState(7, 1, 1_000));
    store.update(pushState(8, 1, 1_100));

    expect(badListener).toHaveBeenCalledTimes(2);
    expect(allEvents.map((e) => e.tabId)).toEqual([7, 8]);
    expect(tab7Events.map((e) => e.tabId)).toEqual([7]);

    unsub7();
    unsubAll();
    store.update(pushState(7, 2, 1_200));
    expect(allEvents).toHaveLength(2);
    expect(tab7Events).toHaveLength(1);
  });

  it("clears all entries on clear()", () => {
    const store = createLiveStateStore();
    store.update(pushState(1, 1, 1_000));
    store.update(pushState(2, 1, 2_000));
    store.clear();
    expect(store.get()).toBeNull();
    expect(store.list()).toEqual([]);
  });
});
