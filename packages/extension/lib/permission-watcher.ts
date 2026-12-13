/**
 * Read-only browser permission prompt observer and nonce-authenticated bridge (S3).
 *
 * Strictly observes native geolocation and notification permission requests without
 * ever blocking, spoofing, or modifying the browser's native permission dialog.
 *
 * Pure DOM/window TypeScript: zero browser.* APIs and zero external imports so
 * `installPermissionHook` can be serialized cleanly into `world: "MAIN"`.
 */

export type BrowserPromptKind = "geolocation" | "notifications";

export interface PendingBrowserPrompt {
  type: BrowserPromptKind;
  origin: string;
  requestedAt: number;
}

export interface PermissionBridgeEvent {
  event: "prompt_requested" | "prompt_resolved";
  type: BrowserPromptKind;
  origin: string;
}

export interface PermissionBridgeCallbacks {
  onEvent(ev: PermissionBridgeEvent): void;
}

export interface PermissionBridgeOptions {
  staleMs?: number;
  now?: () => number;
}

export interface PermissionBridge {
  getPending(): Promise<PendingBrowserPrompt | null>;
  clear(): void;
  destroy(): void;
}

const DEFAULT_STALE_MS = 120_000;

/**
 * Self-contained observer executed in the page's `world: "MAIN"` via
 * `browser.scripting.executeScript({ func: installPermissionHook, args: [token], world: "MAIN" })`.
 *
 * MUST remain 100% self-contained: no module-level closures, helpers, or imports.
 * Keeps `channelToken` strictly inside its closure and never stores it on `window`.
 */
export function installPermissionHook(channelToken: string, targetWin?: Window): void {
  const win: Window | undefined = targetWin ?? (typeof window !== "undefined" ? window : undefined);
  if (!win) return;

  const guardKey = Symbol.for("tabpilot.permissionHook");
  const host = win as unknown as Record<PropertyKey, unknown>;
  if (host[guardKey]) return;
  host[guardKey] = true;

  const notify = (
    event: "prompt_requested" | "prompt_resolved",
    type: "geolocation" | "notifications",
  ): void => {
    try {
      const origin =
        win.location && win.location.origin && win.location.origin !== "null"
          ? win.location.origin
          : "*";
      win.postMessage({ __tabpilotPerm: channelToken, event, type }, origin);
    } catch {
      // Never disrupt host page execution if postMessage throws.
    }
  };

  // Observe navigator.geolocation.getCurrentPosition and watchPosition.
  const geo = win.navigator && win.navigator.geolocation;
  if (geo) {
    const geoRecord = geo as unknown as Record<string, unknown>;
    for (const methodName of ["getCurrentPosition", "watchPosition"] as const) {
      const origFn = geoRecord[methodName];
      if (typeof origFn !== "function") continue;

      const wrapped = function (this: unknown, ...args: unknown[]): unknown {
        let settled = false;
        let prompted = false;
        let resolvedEmitted = false;

        const markSettled = (): void => {
          settled = true;
          if (prompted && !resolvedEmitted) {
            resolvedEmitted = true;
            notify("prompt_resolved", "geolocation");
          }
        };

        try {
          const perms = win.navigator && win.navigator.permissions;
          if (perms && typeof perms.query === "function") {
            const queryPromise = perms.query({ name: "geolocation" as PermissionName });
            if (queryPromise && typeof queryPromise.then === "function") {
              queryPromise.then(
                (status) => {
                  if (!settled && status && status.state === "prompt") {
                    prompted = true;
                    notify("prompt_requested", "geolocation");
                  }
                },
                () => {},
              );
            }
          }
        } catch {
          // Ignore permissions query errors and invoke native geolocation untouched.
        }

        const callArgs = args.slice();
        if (typeof callArgs[0] === "function") {
          const origSuccess = callArgs[0] as (...cbArgs: unknown[]) => unknown;
          callArgs[0] = function (this: unknown, ...cbArgs: unknown[]): unknown {
            markSettled();
            return origSuccess.apply(this, cbArgs);
          };
        }
        if (typeof callArgs[1] === "function") {
          const origError = callArgs[1] as (...cbArgs: unknown[]) => unknown;
          callArgs[1] = function (this: unknown, ...cbArgs: unknown[]): unknown {
            markSettled();
            return origError.apply(this, cbArgs);
          };
        } else if (typeof callArgs[0] === "function" && callArgs[1] == null) {
          // Observe denial even when the page omitted the optional error callback.
          callArgs[1] = function (): void {
            markSettled();
          };
        }

        try {
          return (origFn as (...fnArgs: unknown[]) => unknown).apply(this, callArgs);
        } catch (err) {
          settled = true;
          throw err;
        }
      };

      try {
        geoRecord[methodName] = wrapped;
      } catch {
        try {
          Object.defineProperty(geo, methodName, {
            configurable: true,
            writable: true,
            value: wrapped,
          });
        } catch {
          // Fail open safely if the page froze navigator.geolocation.
        }
      }
    }
  }

  // Observe Notification.requestPermission.
  const NotificationCtor = (
    win as Window & {
      Notification?: {
        permission?: string;
        requestPermission?: (...args: unknown[]) => unknown;
      };
    }
  ).Notification;
  if (NotificationCtor && typeof NotificationCtor.requestPermission === "function") {
    const origRequestPermission = NotificationCtor.requestPermission;

    const wrappedRequestPermission = function (this: unknown, ...args: unknown[]): unknown {
      let wasDefault = false;
      try {
        wasDefault = NotificationCtor.permission === "default";
      } catch {
        wasDefault = false;
      }

      let resolvedEmitted = false;
      const emitResolved = (): void => {
        if (wasDefault && !resolvedEmitted) {
          resolvedEmitted = true;
          notify("prompt_resolved", "notifications");
        }
      };

      if (wasDefault) {
        notify("prompt_requested", "notifications");
      }

      const callArgs = args.slice();
      if (typeof callArgs[0] === "function") {
        const origCb = callArgs[0] as (...cbArgs: unknown[]) => unknown;
        callArgs[0] = function (this: unknown, ...cbArgs: unknown[]): unknown {
          emitResolved();
          return origCb.apply(this, cbArgs);
        };
      }

      let result: unknown;
      try {
        result = origRequestPermission.apply(this, callArgs);
      } catch (err) {
        emitResolved();
        throw err;
      }

      if (result && typeof (result as PromiseLike<unknown>).then === "function") {
        (result as PromiseLike<unknown>).then(
          () => {
            emitResolved();
          },
          () => {
            emitResolved();
          },
        );
      }

      return result;
    };

    try {
      NotificationCtor.requestPermission = wrappedRequestPermission;
    } catch {
      try {
        Object.defineProperty(NotificationCtor, "requestPermission", {
          configurable: true,
          writable: true,
          value: wrappedRequestPermission,
        });
      } catch {
        // Fail open safely if Notification.requestPermission is non-configurable.
      }
    }
  }
}

/**
 * Convenience helper for installing the permission observer against an explicit
 * Window instance (useful in unit tests and jsdom).
 */
export function installPermissionHookOn(win: Window, channelToken: string): void {
  installPermissionHook(channelToken, win);
}

/**
 * Isolated-world message bridge that authenticates permission prompt events
 * using the per-injection closure nonce token and tracks pending prompt state.
 */
export function createPermissionBridge(
  win: Window,
  channelToken: string,
  callbacks: PermissionBridgeCallbacks,
  options?: PermissionBridgeOptions,
): PermissionBridge {
  const staleMs = options?.staleMs ?? DEFAULT_STALE_MS;
  const now = options?.now ?? Date.now;
  let pending: PendingBrowserPrompt | null = null;

  const getOrigin = (): string => win.location?.origin ?? "";

  const onMessage = (event: MessageEvent): void => {
    if (event.source !== win) return;

    const data = event.data;
    if (typeof data !== "object" || data === null) return;

    const payload = data as Record<string, unknown>;
    if (
      typeof channelToken !== "string" ||
      channelToken.length === 0 ||
      payload.__tabpilotPerm !== channelToken
    ) {
      return;
    }

    const type = payload.type;
    if (type !== "geolocation" && type !== "notifications") return;

    const ev = payload.event;
    if (ev !== "prompt_requested" && ev !== "prompt_resolved") return;

    const origin = getOrigin();

    if (ev === "prompt_requested") {
      pending = { type, origin, requestedAt: now() };
      callbacks.onEvent({ event: "prompt_requested", type, origin });
      return;
    }

    if (pending && pending.type === type) {
      pending = null;
    }
    callbacks.onEvent({ event: "prompt_resolved", type, origin });
  };

  win.addEventListener("message", onMessage);

  return {
    async getPending(): Promise<PendingBrowserPrompt | null> {
      if (!pending) return null;

      if (now() - pending.requestedAt >= staleMs) {
        pending = null;
        return null;
      }

      const snapshot = pending;

      if (snapshot.type === "geolocation") {
        try {
          const perms = win.navigator?.permissions;
          if (perms && typeof perms.query === "function") {
            const status = await perms.query({ name: "geolocation" as PermissionName });
            if (status && status.state !== "prompt") {
              if (pending === snapshot) {
                pending = null;
                callbacks.onEvent({
                  event: "prompt_resolved",
                  type: "geolocation",
                  origin: snapshot.origin,
                });
              }
              return null;
            }
          }
        } catch {
          // Keep pending state if permissions.query is unavailable.
        }
      } else if (snapshot.type === "notifications") {
        try {
          const perm = (
            win as Window & { Notification?: { permission?: string } }
          ).Notification?.permission;
          if (typeof perm === "string" && perm !== "default") {
            if (pending === snapshot) {
              pending = null;
              callbacks.onEvent({
                event: "prompt_resolved",
                type: "notifications",
                origin: snapshot.origin,
              });
            }
            return null;
          }
        } catch {
          // Keep pending state if Notification.permission cannot be read.
        }
      }

      if (!pending) return null;
      return { ...pending };
    },

    clear(): void {
      pending = null;
    },

    destroy(): void {
      win.removeEventListener("message", onMessage);
      pending = null;
    },
  };
}
