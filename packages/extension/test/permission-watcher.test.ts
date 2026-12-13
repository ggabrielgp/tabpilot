import { describe, expect, it, vi } from "vitest";
import { JSDOM } from "jsdom";
import {
  createPermissionBridge,
  installPermissionHook,
  installPermissionHookOn,
  type PermissionBridgeEvent,
} from "../lib/permission-watcher.js";

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function makeWindow(url = "https://cinemark.example/tickets") {
  const dom = new JSDOM("<!doctype html><html><body></body></html>", { url });
  const win = dom.window as unknown as Window;

  // JSDOM's built-in postMessage sets MessageEvent.source = null rather than
  // the posting window; patch it to mirror real browser same-window semantics.
  (win as unknown as { postMessage: (data: unknown, targetOrigin?: string) => void }).postMessage = (
    data: unknown,
    _targetOrigin?: string,
  ) => {
    const ev = new dom.window.MessageEvent("message", {
      data,
      origin: dom.window.location.origin,
      source: dom.window as unknown as Window,
    });
    dom.window.dispatchEvent(ev);
  };

  return { dom, win };
}

function setupGeolocation(
  win: Window,
  initialState: PermissionState,
  overrides?: {
    getCurrentPosition?: (
      success: PositionCallback,
      error?: PositionErrorCallback | null,
      options?: PositionOptions,
    ) => void;
    watchPosition?: (
      success: PositionCallback,
      error?: PositionErrorCallback | null,
      options?: PositionOptions,
    ) => number;
  },
) {
  let state: PermissionState = initialState;
  const query = vi.fn(async () => ({ state }) as PermissionStatus);

  let pendingSuccess: PositionCallback | null = null;
  let pendingError: PositionErrorCallback | null | undefined = null;

  const getCurrentPosition = vi.fn(
    overrides?.getCurrentPosition ??
      function (
        this: unknown,
        success: PositionCallback,
        error?: PositionErrorCallback | null,
      ) {
        pendingSuccess = success;
        pendingError = error;
      },
  );

  const watchPosition = vi.fn(
    overrides?.watchPosition ??
      function (
        this: unknown,
        success: PositionCallback,
        error?: PositionErrorCallback | null,
      ) {
        pendingSuccess = success;
        pendingError = error;
        return 77;
      },
  );

  const geolocation = {
    getCurrentPosition,
    watchPosition,
    clearWatch: vi.fn(),
  };

  Object.defineProperty(win.navigator, "permissions", {
    configurable: true,
    value: { query },
  });
  Object.defineProperty(win.navigator, "geolocation", {
    configurable: true,
    value: geolocation,
  });

  return {
    geolocation,
    query,
    getCurrentPosition,
    watchPosition,
    setState(next: PermissionState) {
      state = next;
    },
    triggerSuccess(pos = { coords: { latitude: -33.45, longitude: -70.66 } } as GeolocationPosition) {
      pendingSuccess?.(pos);
    },
    triggerError(err = { code: 1, message: "User denied Geolocation" } as GeolocationPositionError) {
      pendingError?.(err);
    },
  };
}

function setupNotification(
  win: Window,
  initialPermission: NotificationPermission,
) {
  let permission: NotificationPermission = initialPermission;
  let resolveRequest: ((result: NotificationPermission) => void) | null = null;

  const requestPermission = vi.fn((cb?: NotificationPermissionCallback) => {
    return new Promise<NotificationPermission>((resolve) => {
      resolveRequest = (result) => {
        permission = result;
        cb?.(result);
        resolve(result);
      };
    });
  });

  const NotificationMock = {
    get permission(): NotificationPermission {
      return permission;
    },
    requestPermission,
  };

  Object.defineProperty(win, "Notification", {
    configurable: true,
    writable: true,
    value: NotificationMock,
  });

  return {
    NotificationMock,
    requestPermission,
    setPermission(next: NotificationPermission) {
      permission = next;
    },
    resolveRequest(result: NotificationPermission) {
      resolveRequest?.(result);
    },
  };
}

describe("permission-watcher", () => {
  it("observes geolocation prompt -> allow/block -> prompt_resolved without modifying native call", async () => {
    const { win } = makeWindow("https://cinemark.example/buy");
    const geo = setupGeolocation(win, "prompt");
    const token = "tok-geo-allow-123";
    const events: PermissionBridgeEvent[] = [];

    const bridge = createPermissionBridge(win, token, {
      onEvent: (ev) => events.push(ev),
    });
    installPermissionHookOn(win, token);

    const onSuccess = vi.fn();
    const onError = vi.fn();
    const opts: PositionOptions = { enableHighAccuracy: true, timeout: 5000 };

    win.navigator.geolocation.getCurrentPosition(onSuccess, onError, opts);
    await flushMicrotasks();

    expect(geo.getCurrentPosition).toHaveBeenCalledTimes(1);
    expect(geo.getCurrentPosition.mock.instances[0]).toBe(geo.geolocation);
    expect(geo.getCurrentPosition.mock.calls[0]?.[2]).toBe(opts);
    expect(events).toEqual([
      {
        event: "prompt_requested",
        type: "geolocation",
        origin: "https://cinemark.example",
      },
    ]);
    expect(await bridge.getPending()).toMatchObject({
      type: "geolocation",
      origin: "https://cinemark.example",
    });

    // User clicks Allow
    const fakePos = { coords: { latitude: 10, longitude: 20 } } as GeolocationPosition;
    geo.setState("granted");
    geo.triggerSuccess(fakePos);

    expect(onSuccess).toHaveBeenCalledTimes(1);
    expect(onSuccess).toHaveBeenCalledWith(fakePos);
    expect(events).toEqual([
      { event: "prompt_requested", type: "geolocation", origin: "https://cinemark.example" },
      { event: "prompt_resolved", type: "geolocation", origin: "https://cinemark.example" },
    ]);
    expect(await bridge.getPending()).toBeNull();

    // Also verify user clicking Block resolves the prompt and forwards error
    geo.setState("prompt");
    win.navigator.geolocation.getCurrentPosition(onSuccess, onError);
    await flushMicrotasks();
    expect(events).toHaveLength(3);
    expect(events[2]?.event).toBe("prompt_requested");

    const fakeErr = { code: 1, message: "Permission denied" } as GeolocationPositionError;
    geo.setState("denied");
    geo.triggerError(fakeErr);

    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(fakeErr);
    expect(events).toHaveLength(4);
    expect(events[3]).toEqual({
      event: "prompt_resolved",
      type: "geolocation",
      origin: "https://cinemark.example",
    });
    expect(await bridge.getPending()).toBeNull();

    bridge.destroy();
  });

  it("observes watchPosition, preserves watchId, and emits prompt_resolved only once across updates", async () => {
    const { win } = makeWindow("https://starken.example/envios");
    const geo = setupGeolocation(win, "prompt");
    const token = "tok-watch-1";
    const events: PermissionBridgeEvent[] = [];

    const bridge = createPermissionBridge(win, token, {
      onEvent: (ev) => events.push(ev),
    });
    installPermissionHookOn(win, token);

    const onSuccess = vi.fn();
    const watchId = win.navigator.geolocation.watchPosition(onSuccess);
    expect(watchId).toBe(77);
    await flushMicrotasks();

    expect(events).toEqual([
      { event: "prompt_requested", type: "geolocation", origin: "https://starken.example" },
    ]);

    geo.setState("granted");
    geo.triggerSuccess();
    geo.triggerSuccess();

    expect(onSuccess).toHaveBeenCalledTimes(2);
    expect(events).toEqual([
      { event: "prompt_requested", type: "geolocation", origin: "https://starken.example" },
      { event: "prompt_resolved", type: "geolocation", origin: "https://starken.example" },
    ]);

    bridge.destroy();
  });

  it("emits zero prompt events when geolocation is already granted or denied", async () => {
    for (const state of ["granted", "denied"] as const) {
      const { win } = makeWindow();
      const geo = setupGeolocation(win, state);
      const token = `tok-${state}`;
      const events: PermissionBridgeEvent[] = [];

      const bridge = createPermissionBridge(win, token, {
        onEvent: (ev) => events.push(ev),
      });
      installPermissionHookOn(win, token);

      const onSuccess = vi.fn();
      const onError = vi.fn();
      win.navigator.geolocation.getCurrentPosition(onSuccess, onError);
      await flushMicrotasks();

      if (state === "granted") {
        geo.triggerSuccess();
        expect(onSuccess).toHaveBeenCalledTimes(1);
      } else {
        geo.triggerError();
        expect(onError).toHaveBeenCalledTimes(1);
      }

      expect(events).toEqual([]);
      expect(await bridge.getPending()).toBeNull();
      bridge.destroy();
    }
  });

  it("does not emit stale prompt_requested if geolocation callback settles synchronously", async () => {
    const { win } = makeWindow();
    setupGeolocation(win, "prompt", {
      getCurrentPosition(success) {
        success({ coords: { latitude: 0, longitude: 0 } } as GeolocationPosition);
      },
    });
    const token = "tok-sync";
    const events: PermissionBridgeEvent[] = [];

    const bridge = createPermissionBridge(win, token, {
      onEvent: (ev) => events.push(ev),
    });
    installPermissionHookOn(win, token);

    const onSuccess = vi.fn();
    win.navigator.geolocation.getCurrentPosition(onSuccess);
    await flushMicrotasks();

    expect(onSuccess).toHaveBeenCalledTimes(1);
    expect(events).toEqual([]);
    expect(await bridge.getPending()).toBeNull();
    bridge.destroy();
  });

  it("observes Notification.requestPermission when 'default' and stays silent when already 'granted' or 'denied'", async () => {
    const { win } = makeWindow("https://news.example/");
    const notif = setupNotification(win, "default");
    const token = "tok-notif-1";
    const events: PermissionBridgeEvent[] = [];

    const bridge = createPermissionBridge(win, token, {
      onEvent: (ev) => events.push(ev),
    });
    installPermissionHookOn(win, token);

    const legacyCb = vi.fn();
    const promise = notif.NotificationMock.requestPermission(legacyCb);

    expect(notif.requestPermission).toHaveBeenCalledTimes(1);
    expect(events).toEqual([
      { event: "prompt_requested", type: "notifications", origin: "https://news.example" },
    ]);
    expect(await bridge.getPending()).toMatchObject({
      type: "notifications",
      origin: "https://news.example",
    });

    notif.resolveRequest("granted");
    const result = await promise;
    await flushMicrotasks();

    expect(result).toBe("granted");
    expect(legacyCb).toHaveBeenCalledWith("granted");
    expect(events).toEqual([
      { event: "prompt_requested", type: "notifications", origin: "https://news.example" },
      { event: "prompt_resolved", type: "notifications", origin: "https://news.example" },
    ]);
    expect(await bridge.getPending()).toBeNull();

    // Now permission is "granted" -> subsequent call must emit zero events
    const p2 = notif.NotificationMock.requestPermission();
    notif.resolveRequest("granted");
    expect(await p2).toBe("granted");
    await flushMicrotasks();
    expect(events).toHaveLength(2);

    // Same when "denied"
    notif.setPermission("denied");
    const p3 = notif.NotificationMock.requestPermission();
    notif.resolveRequest("denied");
    expect(await p3).toBe("denied");
    await flushMicrotasks();
    expect(events).toHaveLength(2);

    bridge.destroy();
  });

  it("rejects spoofed postMessage payloads with wrong token, wrong source, or invalid shape", async () => {
    const { dom, win } = makeWindow("https://safe.example/");
    const token = "secret-nonce-xyz";
    const events: PermissionBridgeEvent[] = [];

    const bridge = createPermissionBridge(win, token, {
      onEvent: (ev) => events.push(ev),
    });

    // Wrong token
    win.postMessage(
      { __tabpilotPerm: "wrong-token", event: "prompt_requested", type: "geolocation" },
      "https://safe.example",
    );

    // Missing token
    win.postMessage(
      { event: "prompt_requested", type: "geolocation" },
      "https://safe.example",
    );

    // Non-object payload
    win.postMessage("prompt_requested", "https://safe.example");
    win.postMessage(null, "https://safe.example");

    // Invalid permission type
    win.postMessage(
      { __tabpilotPerm: token, event: "prompt_requested", type: "camera" },
      "https://safe.example",
    );

    // Invalid event name
    win.postMessage(
      { __tabpilotPerm: token, event: "prompt_hacked", type: "geolocation" },
      "https://safe.example",
    );

    // Wrong event.source (e.g. iframe or null)
    const foreignSourceEvent = new dom.window.MessageEvent("message", {
      data: { __tabpilotPerm: token, event: "prompt_requested", type: "geolocation" },
      origin: "https://safe.example",
      source: null,
    });
    dom.window.dispatchEvent(foreignSourceEvent);

    expect(events).toEqual([]);
    expect(await bridge.getPending()).toBeNull();

    bridge.destroy();
  });

  it("auto-clears pending prompt in getPending() when permission state changes or expires past staleMs", async () => {
    const { win } = makeWindow("https://shop.example/");
    const geo = setupGeolocation(win, "prompt");
    const notif = setupNotification(win, "default");
    const token = "tok-pending-check";
    let nowMs = 1_000;
    const events: PermissionBridgeEvent[] = [];

    const bridge = createPermissionBridge(
      win,
      token,
      { onEvent: (ev) => events.push(ev) },
      { staleMs: 5_000, now: () => nowMs },
    );

    // 1. Geolocation transitions to "granted" externally -> getPending auto-clears and emits prompt_resolved
    win.postMessage(
      { __tabpilotPerm: token, event: "prompt_requested", type: "geolocation" },
      "https://shop.example",
    );
    expect(await bridge.getPending()).toMatchObject({ type: "geolocation" });

    geo.setState("granted");
    expect(await bridge.getPending()).toBeNull();
    expect(events).toEqual([
      { event: "prompt_requested", type: "geolocation", origin: "https://shop.example" },
      { event: "prompt_resolved", type: "geolocation", origin: "https://shop.example" },
    ]);

    // 2. Notification transitions to "denied" externally -> getPending auto-clears and emits prompt_resolved
    win.postMessage(
      { __tabpilotPerm: token, event: "prompt_requested", type: "notifications" },
      "https://shop.example",
    );
    expect(await bridge.getPending()).toMatchObject({ type: "notifications" });

    notif.setPermission("denied");
    expect(await bridge.getPending()).toBeNull();
    expect(events).toHaveLength(4);
    expect(events[3]).toEqual({
      event: "prompt_resolved",
      type: "notifications",
      origin: "https://shop.example",
    });

    // 3. Stale prompt expires after staleMs
    geo.setState("prompt");
    win.postMessage(
      { __tabpilotPerm: token, event: "prompt_requested", type: "geolocation" },
      "https://shop.example",
    );
    expect(await bridge.getPending()).toMatchObject({ type: "geolocation" });

    nowMs += 6_000;
    expect(await bridge.getPending()).toBeNull();

    // 4. clear() drops pending prompt immediately
    win.postMessage(
      { __tabpilotPerm: token, event: "prompt_requested", type: "geolocation" },
      "https://shop.example",
    );
    bridge.clear();
    expect(await bridge.getPending()).toBeNull();

    bridge.destroy();
  });

  it("installs idempotently, never exposes channelToken on window, serializes cleanly for MAIN world, and cleans up on destroy()", async () => {
    const { win } = makeWindow("https://isolated.example/");
    setupGeolocation(win, "prompt");
    const token = "super-secret-closure-token-999";
    const events: PermissionBridgeEvent[] = [];

    const bridge = createPermissionBridge(win, token, {
      onEvent: (ev) => events.push(ev),
    });

    // Simulate browser.scripting.executeScript({ func: installPermissionHook, args: [token], world: "MAIN" })
    const serialized = installPermissionHook.toString();
    const runIsolated = new Function("channelToken", "targetWin", `return (${serialized})(channelToken, targetWin);`);
    runIsolated(token, win);
    // Second install must be a no-op (idempotent via Symbol.for("tabpilot.permissionHook"))
    installPermissionHook(token, win);

    // Verify channelToken is NEVER leaked onto window properties or symbols
    const record = win as unknown as Record<PropertyKey, unknown>;
    for (const key of Reflect.ownKeys(win)) {
      if (key === Symbol.for("tabpilot.permissionHook")) {
        expect(record[key]).toBe(true);
      } else {
        let val: unknown;
        try {
          val = record[key];
        } catch {
          continue;
        }
        expect(val).not.toBe(token);
      }
    }

    win.navigator.geolocation.getCurrentPosition(vi.fn());
    await flushMicrotasks();

    // Exactly ONE prompt_requested even after double install
    expect(events).toHaveLength(1);
    expect(events[0]?.event).toBe("prompt_requested");

    // destroy() removes listener and ignores subsequent messages
    bridge.destroy();
    expect(await bridge.getPending()).toBeNull();
    win.postMessage(
      { __tabpilotPerm: token, event: "prompt_requested", type: "notifications" },
      "https://isolated.example",
    );
    expect(events).toHaveLength(1);
    expect(await bridge.getPending()).toBeNull();
  });
});
