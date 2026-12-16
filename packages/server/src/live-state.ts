import type { PageClosedPushEvent, PageStatePushEvent, StateStreamEvent } from "@tabpilot/shared";

export interface LivePageEntry {
  tabId: number;
  seq: number;
  timestamp: number;
  updatedAt: number;
  snapshot: Record<string, unknown>;
}

export interface LiveStateStore {
  update(event: PageStatePushEvent): StateStreamEvent;
  closeTab(event: PageClosedPushEvent): StateStreamEvent;
  get(tabId?: number): LivePageEntry | null;
  list(): LivePageEntry[];
  subscribe(listener: (event: StateStreamEvent) => void, tabId?: number): () => void;
  clear(): void;
}

const DEFAULT_MAX_TABS = 32;
const STALE_TIMESTAMP_OVERRIDE_MS = 5_000;

interface Subscriber {
  listener: (event: StateStreamEvent) => void;
  tabId: number | undefined;
}

export function createLiveStateStore(options?: { maxTabs?: number }): LiveStateStore {
  const maxTabs = Math.max(1, Math.floor(options?.maxTabs ?? DEFAULT_MAX_TABS));
  const entries = new Map<number, LivePageEntry>();
  const subscribers = new Set<Subscriber>();
  let lastActiveTabId: number | undefined;

  const fanOut = (stateEvent: StateStreamEvent): void => {
    for (const sub of [...subscribers]) {
      if (sub.tabId !== undefined && sub.tabId !== stateEvent.tabId) continue;
      try {
        sub.listener(stateEvent);
      } catch {
        // Isolate listener errors so one bad subscriber never breaks others.
      }
    }
  };

  return {
    update(event: PageStatePushEvent): StateStreamEvent {
      const stateEvent: StateStreamEvent = {
        type: "state_event",
        event: "page_state",
        tabId: event.tabId,
        seq: event.seq,
        timestamp: event.timestamp,
        snapshot: event.snapshot,
      };

      const existing = entries.get(event.tabId);
      if (
        existing &&
        event.seq < existing.seq &&
        event.seq !== 1 &&
        event.timestamp - existing.timestamp <= STALE_TIMESTAMP_OVERRIDE_MS
      ) {
        return stateEvent;
      }

      const entry: LivePageEntry = {
        tabId: event.tabId,
        seq: event.seq,
        timestamp: event.timestamp,
        updatedAt: Date.now(),
        snapshot: event.snapshot,
      };

      entries.delete(event.tabId);
      entries.set(event.tabId, entry);
      lastActiveTabId = event.tabId;

      while (entries.size > maxTabs) {
        const oldestKey = entries.keys().next().value;
        if (oldestKey === undefined) break;
        entries.delete(oldestKey);
        if (lastActiveTabId === oldestKey) {
          lastActiveTabId = undefined;
        }
      }

      fanOut(stateEvent);
      return stateEvent;
    },

    closeTab(event: PageClosedPushEvent): StateStreamEvent {
      const stateEvent: StateStreamEvent = {
        type: "state_event",
        event: "page_closed",
        tabId: event.tabId,
        timestamp: event.timestamp,
      };

      entries.delete(event.tabId);
      if (lastActiveTabId === event.tabId) {
        let latest: number | undefined;
        for (const tabId of entries.keys()) latest = tabId;
        lastActiveTabId = latest;
      }

      fanOut(stateEvent);
      return stateEvent;
    },

    get(tabId?: number): LivePageEntry | null {
      if (tabId !== undefined) {
        return entries.get(tabId) ?? null;
      }
      if (lastActiveTabId === undefined) return null;
      return entries.get(lastActiveTabId) ?? null;
    },

    list(): LivePageEntry[] {
      return [...entries.values()];
    },

    subscribe(listener: (event: StateStreamEvent) => void, tabId?: number): () => void {
      const sub: Subscriber = { listener, tabId };
      subscribers.add(sub);
      return () => {
        subscribers.delete(sub);
      };
    },

    clear(): void {
      entries.clear();
      lastActiveTabId = undefined;
    },
  };
}
