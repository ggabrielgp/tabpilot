import { getStrings, normalizeLocale, type Locale } from "./i18n.js";
import type { ConnectionState } from "./native-bridge.js";

/**
 * Glass-box visual overlay for live agent actions (S3, S4).
 * Pure DOM TypeScript with inline styles and zero innerHTML usage.
 * All nodes live inside [data-tabpilot-ui="true"] so snapshot/locate ignore them.
 *
 * Uses a SINGLE bottom-right glass pill (`data-tabpilot-role="pill"`) for all
 * states (`standby`, `active`, `handoff`) — no separate top banner.
 */

export type PillCorner = "bottom-right" | "bottom-left" | "top-right" | "top-left";

export const DEFAULT_PILL_CORNER: PillCorner = "bottom-right";

export function normalizePillCorner(raw: unknown): PillCorner {
  return raw === "bottom-left" || raw === "top-right" || raw === "top-left" || raw === "bottom-right"
    ? raw
    : DEFAULT_PILL_CORNER;
}

export interface LiveOverlayOptions {
  animationMs?: number;
  locale?: Locale;
  corner?: PillCorner;
  connectionState?: ConnectionState;
  onPause?: () => void;
  onRelease?: () => void;
  onCornerChange?: (corner: PillCorner) => void;
  onToggleConnection?: (action: "connect" | "disconnect") => void;
}

export interface LiveOverlay {
  setLocale(locale: Locale): void;
  setCorner(corner: PillCorner): void;
  setConnectionState(state: ConnectionState): void;
  setStandby(text?: string): void;
  showStatus(text: string): void;
  moveTo(el: Element): Promise<void>;
  pulseClick(el: Element): Promise<void>;
  highlight(el: Element): void;
  showHandoff(reason: string): Promise<void>;
  showHandoffBanner(reason: string, onResume?: () => void): void;
  resumeHandoff(): void;
  hideHandoff(): void;
  clearHighlight(): void;
  hide(): void;
  destroy(): void;
}

const SVG_NS = "http://www.w3.org/2000/svg";
const DEFAULT_ANIMATION_MS = 340;
const CURSOR_OPACITY_MS = 140;
const CURSOR_TRAIL_MS = 300;
const CURSOR_FRAME_FALLBACK_MS = 32;
const CURSOR_STORAGE_KEY = "__tabpilot_cursor_pos";
const HIGHLIGHT_PAD = 4;

const NORMAL_PILL_BORDER = "rgba(165, 180, 252, 0.40)";
const NORMAL_PILL_SHADOW = "0 12px 28px rgba(15, 23, 42, 0.45), 0 0 22px rgba(99, 102, 241, 0.28)";
const NORMAL_DOT_BG = "linear-gradient(135deg, #38bdf8, #a855f7)";
const STANDBY_DOT_BG = "#94a3b8";
const STANDBY_PILL_BORDER = "rgba(148, 163, 184, 0.35)";

const HANDOFF_PILL_BORDER = "rgba(245, 158, 11, 0.9)";
const HANDOFF_PILL_SHADOW = "0 14px 36px rgba(15, 23, 42, 0.56), 0 0 28px rgba(245, 158, 11, 0.44)";
const HANDOFF_DOT_BG = "linear-gradient(135deg, #fbbf24, #f59e0b)";

const CONNECTION_CONNECTED_DOT_BG = "#22c55e";
const CONNECTION_DISCONNECTED_DOT_BG = "#94a3b8";
const CONNECTION_UNAVAILABLE_DOT_BG = "#f87171";

const OVERLAY_STYLES = `
@keyframes tabpilot-aura-active {
  0%, 100% {
    opacity: 0.78;
  }
  50% {
    opacity: 1;
  }
}

@keyframes tabpilot-aura-handoff {
  0%, 100% {
    opacity: 0.80;
  }
  50% {
    opacity: 1;
  }
}

@keyframes tabpilot-dot-pulse {
  0%, 100% {
    transform: scale(1);
    box-shadow: 0 0 0 0 rgba(56, 189, 248, 0.7);
  }
  50% {
    transform: scale(1.12);
    box-shadow: 0 0 0 6px rgba(168, 85, 247, 0);
  }
}

@keyframes tabpilot-dot-pulse-handoff {
  0%, 100% {
    transform: scale(1);
    box-shadow: 0 0 0 0 rgba(245, 158, 11, 0.8);
  }
  50% {
    transform: scale(1.16);
    box-shadow: 0 0 0 7px rgba(245, 158, 11, 0);
  }
}

[data-tabpilot-role="aura"] {
  position: fixed;
  inset: 0;
  top: 0;
  right: 0;
  bottom: 0;
  left: 0;
  pointer-events: none;
  box-sizing: border-box;
  border: 4px solid transparent;
  will-change: opacity;
  transition: border-color 180ms ease, opacity 180ms ease;
}

[data-tabpilot-role="aura"][data-tabpilot-aura-mode="standby"] {
  border-width: 2px;
  border-color: rgba(99, 102, 241, 0.42);
  box-shadow:
    inset 0 0 18px 0 rgba(99, 102, 241, 0.16),
    inset 0 0 36px 0 rgba(56, 189, 248, 0.10);
  animation: none;
}

[data-tabpilot-role="aura"][data-tabpilot-aura-mode="active"] {
  border-width: 4px;
  border-color: rgba(56, 189, 248, 0.90);
  box-shadow:
    inset 0 12px 36px -2px rgba(56, 189, 248, 0.68),
    inset -12px 0 36px -2px rgba(99, 102, 241, 0.66),
    inset 0 -12px 38px -2px rgba(236, 72, 153, 0.64),
    inset 12px 0 38px -2px rgba(168, 85, 247, 0.64),
    inset 0 0 78px 10px rgba(99, 102, 241, 0.28);
  animation: tabpilot-aura-active 3.6s ease-in-out infinite;
}

[data-tabpilot-role="aura"][data-tabpilot-aura-mode="handoff"] {
  border-width: 5px;
  border-color: rgba(245, 158, 11, 0.92);
  box-shadow:
    inset 0 0 0 3px rgba(251, 146, 60, 0.65),
    inset 0 0 34px 8px rgba(245, 158, 11, 0.56),
    inset 0 0 76px 14px rgba(251, 146, 60, 0.32);
  animation: tabpilot-aura-handoff 2.0s ease-in-out infinite;
}

[data-tabpilot-role="pill"] {
  transition: border-color 180ms ease, box-shadow 180ms ease, border-radius 180ms ease, background-color 180ms ease;
}

[data-tabpilot-role="pill"][data-tabpilot-pill-mode="handoff"] {
  border-color: rgba(245, 158, 11, 0.9);
  box-shadow: 0 14px 36px rgba(15, 23, 42, 0.56), 0 0 28px rgba(245, 158, 11, 0.44);
}

[data-tabpilot-role="pill"][data-tabpilot-pill-mode="active"] [data-tabpilot-role="status-dot"] {
  animation: tabpilot-dot-pulse 1.8s ease-in-out infinite;
}

[data-tabpilot-role="pill"][data-tabpilot-pill-mode="handoff"] [data-tabpilot-role="status-dot"] {
  animation: tabpilot-dot-pulse-handoff 1.5s ease-in-out infinite;
}

@media (prefers-reduced-motion: reduce) {
  [data-tabpilot-role="aura"],
  [data-tabpilot-role="pill"],
  [data-tabpilot-role="status-dot"],
  [data-tabpilot-role="cursor"],
  [data-tabpilot-role="cursor-trail"],
  [data-tabpilot-role="ripple"] {
    animation: none !important;
    transition: none !important;
    filter: none !important;
  }
}
`.trim();

function resolveAnimationMs(doc: Document, explicit?: number): number {
  if (explicit !== undefined) return Math.max(0, explicit);
  const reduced = doc.defaultView?.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches === true;
  return reduced ? 0 : DEFAULT_ANIMATION_MS;
}

function elementCenter(el: Element): { x: number; y: number; rect: DOMRect } {
  const rect = el.getBoundingClientRect();
  const x = Math.round((rect.left ?? rect.x ?? 0) + rect.width / 2);
  const y = Math.round((rect.top ?? rect.y ?? 0) + rect.height / 2);
  return { x, y, rect };
}

function stripAnyHandoffPrefix(title: string): string {
  for (const loc of ["en", "es"] as const) {
    const prefix = getStrings(loc).actionNeededTitlePrefix;
    if (title.startsWith(prefix)) return title.slice(prefix.length);
  }
  return title;
}

function buildCursorSvg(doc: Document): SVGSVGElement {
  const svg = doc.createElementNS(SVG_NS, "svg");
  svg.setAttribute("data-tabpilot-ui", "true");
  svg.setAttribute("width", "30");
  svg.setAttribute("height", "30");
  svg.setAttribute("viewBox", "0 0 26 26");
  svg.setAttribute("fill", "none");
  svg.setAttribute("aria-hidden", "true");

  const pointer = doc.createElementNS(SVG_NS, "path");
  pointer.setAttribute("data-tabpilot-ui", "true");
  pointer.setAttribute("d", "M4.5 3.5L20.5 12.2L13.4 14.3L10.2 21.5L4.5 3.5Z");
  pointer.setAttribute("fill", "#4f46e5");
  pointer.setAttribute("stroke", "#ffffff");
  pointer.setAttribute("stroke-width", "2.1");
  pointer.setAttribute("stroke-linejoin", "round");

  const accent = doc.createElementNS(SVG_NS, "path");
  accent.setAttribute("data-tabpilot-ui", "true");
  accent.setAttribute("d", "M6.8 6.4L16.5 11.7L12 13L10 17.5L6.8 6.4Z");
  accent.setAttribute("fill", "#38bdf8");

  svg.appendChild(pointer);
  svg.appendChild(accent);
  return svg;
}

function buildGripSvg(doc: Document): SVGSVGElement {
  const svg = doc.createElementNS(SVG_NS, "svg");
  svg.setAttribute("data-tabpilot-ui", "true");
  svg.setAttribute("data-tabpilot-role", "drag-handle");
  svg.setAttribute("width", "10");
  svg.setAttribute("height", "16");
  svg.setAttribute("viewBox", "0 0 10 16");
  svg.setAttribute("fill", "currentColor");
  svg.setAttribute("aria-hidden", "true");
  Object.assign(svg.style, {
    color: "rgba(148, 163, 184, 0.72)",
    flexShrink: "0",
    pointerEvents: "none",
  });
  for (const [cx, cy] of [
    ["3", "3"],
    ["7", "3"],
    ["3", "8"],
    ["7", "8"],
    ["3", "13"],
    ["7", "13"],
  ] as const) {
    const c = doc.createElementNS(SVG_NS, "circle");
    c.setAttribute("data-tabpilot-ui", "true");
    c.setAttribute("cx", cx);
    c.setAttribute("cy", cy);
    c.setAttribute("r", "1.2");
    svg.appendChild(c);
  }
  return svg;
}

export function createLiveOverlay(doc: Document, options: LiveOverlayOptions = {}): LiveOverlay {
  const animationMs = resolveAnimationMs(doc, options.animationMs);
  const timers = new Set<ReturnType<typeof setTimeout>>();
  let locale: Locale = normalizeLocale(options.locale);
  let strings = getStrings(locale);
  let corner: PillCorner = normalizePillCorner(options.corner);
  let connectionState: ConnectionState | null = options.connectionState ?? null;
  let destroyed = false;
  let cursorPositioned = false;
  let cursorX: number | null = null;
  let cursorY: number | null = null;
  let pillMode: "standby" | "active" = "standby";
  let customStandbyText: string | null = null;
  let lastActiveText = "";
  let handoffActive = false;
  let pillVisibleBeforeHandoff = false;
  let pillModeBeforeHandoff: "standby" | "active" = "standby";
  let savedTitle: string | null = null;
  let pendingHandoffResolve: (() => void) | null = null;
  let pendingResumeCleanup: (() => void) | null = null;
  let rippleTimer: ReturnType<typeof setTimeout> | null = null;
  let trailTimer: ReturnType<typeof setTimeout> | null = null;
  const cursorTransition =
    animationMs > 0
      ? `transform ${animationMs}ms cubic-bezier(0.22, 1, 0.36, 1), opacity ${Math.min(animationMs, CURSOR_OPACITY_MS)}ms ease`
      : "transform 0ms cubic-bezier(0.22, 1, 0.36, 1), opacity 0ms ease";

  const readStoredCursorPos = (): { x: number; y: number } | null => {
    try {
      const raw = doc.defaultView?.sessionStorage?.getItem(CURSOR_STORAGE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw) as { x?: unknown; y?: unknown };
      if (typeof parsed.x !== "number" || typeof parsed.y !== "number" || !Number.isFinite(parsed.x) || !Number.isFinite(parsed.y)) {
        return null;
      }
      const vw = doc.defaultView?.innerWidth || 1280;
      const vh = doc.defaultView?.innerHeight || 720;
      return {
        x: Math.max(0, Math.min(vw, Math.round(parsed.x))),
        y: Math.max(0, Math.min(vh, Math.round(parsed.y))),
      };
    } catch {
      return null;
    }
  };

  const writeStoredCursorPos = (x: number, y: number): void => {
    try {
      doc.defaultView?.sessionStorage?.setItem(CURSOR_STORAGE_KEY, JSON.stringify({ x, y }));
    } catch {
      // Ignore storage restrictions on opaque/sandboxed frames.
    }
  };

  const createUiElement = <K extends keyof HTMLElementTagNameMap>(tag: K): HTMLElementTagNameMap[K] => {
    const el = doc.createElement(tag);
    el.setAttribute("data-tabpilot-ui", "true");
    return el;
  };

  const root = createUiElement("div");
  Object.assign(root.style, {
    position: "fixed",
    top: "0",
    left: "0",
    width: "0",
    height: "0",
    overflow: "visible",
    zIndex: "2147483647",
    pointerEvents: "none",
    fontFamily: "system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif",
  });

  // Scoped overlay animation & aura styles (safe textContent only, zero innerHTML)
  const styleEl = createUiElement("style");
  styleEl.textContent = OVERLAY_STYLES;

  // Full-viewport living colorful aura frame
  const aura = createUiElement("div");
  aura.setAttribute("data-tabpilot-role", "aura");
  aura.setAttribute("aria-hidden", "true");
  Object.assign(aura.style, {
    position: "fixed",
    inset: "0",
    top: "0",
    right: "0",
    bottom: "0",
    left: "0",
    pointerEvents: "none",
    zIndex: "2147483645",
    boxSizing: "border-box",
    display: "none",
  });

  // Target highlight ring
  const ring = createUiElement("div");
  ring.setAttribute("data-tabpilot-role", "highlight");
  Object.assign(ring.style, {
    position: "fixed",
    display: "none",
    pointerEvents: "none",
    zIndex: "2147483646",
    boxSizing: "border-box",
    border: "2px solid #8b5cf6",
    borderRadius: "8px",
    boxShadow: "0 0 0 3px rgba(56, 189, 248, 0.3), 0 0 18px rgba(168, 85, 247, 0.44)",
    transition: animationMs > 0 ? `all ${Math.min(animationMs, 160)}ms ease-out` : "none",
  });

  // Click ripple circle
  const ripple = createUiElement("div");
  ripple.setAttribute("data-tabpilot-role", "ripple");
  Object.assign(ripple.style, {
    position: "fixed",
    top: "0",
    left: "0",
    width: "30px",
    height: "30px",
    marginLeft: "-15px",
    marginTop: "-15px",
    borderRadius: "9999px",
    border: "2px solid #38bdf8",
    backgroundColor: "rgba(139, 92, 246, 0.24)",
    boxShadow: "0 0 14px rgba(56, 189, 248, 0.48)",
    display: "none",
    visibility: "hidden",
    pointerEvents: "none",
    zIndex: "2147483646",
    opacity: "0",
    willChange: "transform, opacity",
    transform: "translate3d(0px, 0px, 0) scale(0.4)",
    transition:
      animationMs > 0
        ? `transform ${Math.min(animationMs, 200)}ms ease-out, opacity ${Math.min(animationMs, 200)}ms ease-out`
        : "none",
  });

  // Smooth fading motion trail between previous and next cursor positions
  const cursorTrail = createUiElement("div");
  cursorTrail.setAttribute("data-tabpilot-role", "cursor-trail");
  cursorTrail.setAttribute("aria-hidden", "true");
  Object.assign(cursorTrail.style, {
    position: "fixed",
    top: "0",
    left: "0",
    width: "0px",
    height: "3px",
    borderRadius: "9999px",
    background: "linear-gradient(90deg, rgba(56, 189, 248, 0), rgba(99, 102, 241, 0.55), rgba(56, 189, 248, 0.9))",
    boxShadow: "0 0 10px rgba(56, 189, 248, 0.45)",
    transformOrigin: "0 50%",
    display: "none",
    visibility: "hidden",
    opacity: "0",
    willChange: "opacity",
    pointerEvents: "none",
    zIndex: "2147483645",
  });

  // Smooth animated SVG agent cursor (kept mounted with display: block so CSS always interpolates transforms)
  const cursor = createUiElement("div");
  cursor.setAttribute("data-tabpilot-role", "cursor");
  Object.assign(cursor.style, {
    position: "fixed",
    top: "0",
    left: "0",
    display: "block",
    visibility: "hidden",
    opacity: "0",
    willChange: "transform, opacity",
    pointerEvents: "none",
    zIndex: "2147483646",
    transform: "translate3d(0px, 0px, 0)",
    transition: cursorTransition,
    filter: "drop-shadow(0 0 6px rgba(56, 189, 248, 0.72)) drop-shadow(0 3px 8px rgba(99, 102, 241, 0.55))",
  });
  cursor.appendChild(buildCursorSvg(doc));

  const cursorTag = createUiElement("span");
  cursorTag.setAttribute("data-tabpilot-role", "cursor-label");
  cursorTag.textContent = "TabPilot";
  Object.assign(cursorTag.style, {
    position: "absolute",
    left: "20px",
    top: "18px",
    padding: "2px 7px",
    borderRadius: "9999px",
    backgroundColor: "#4f46e5",
    color: "#ffffff",
    fontFamily: "system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif",
    fontSize: "11px",
    fontWeight: "700",
    lineHeight: "1.2",
    letterSpacing: "0.01em",
    whiteSpace: "nowrap",
    border: "1.5px solid rgba(255, 255, 255, 0.92)",
    boxShadow: "0 4px 12px rgba(79, 70, 229, 0.45)",
    pointerEvents: "none",
  });
  cursor.appendChild(cursorTag);

  // Single unified glass pill (standby / active / handoff), draggable to any viewport corner
  const PILL_MARGIN = 18;
  const pill = createUiElement("div");
  pill.setAttribute("data-tabpilot-role", "pill");
  pill.setAttribute("title", strings.dragPillHint);
  Object.assign(pill.style, {
    position: "fixed",
    display: "none",
    alignItems: "center",
    gap: "10px",
    maxWidth: "min(580px, calc(100vw - 36px))",
    padding: "8px 12px 8px 14px",
    borderRadius: "9999px",
    backgroundColor: "rgba(15, 23, 42, 0.90)",
    backdropFilter: "blur(12px)",
    color: "#f8fafc",
    fontSize: "13px",
    fontWeight: "500",
    lineHeight: "1.3",
    boxShadow: NORMAL_PILL_SHADOW,
    border: `1.5px solid ${NORMAL_PILL_BORDER}`,
    zIndex: "2147483647",
    pointerEvents: "auto",
    cursor: "grab",
    userSelect: "none",
    touchAction: "none",
  });

  const applyCorner = (nextCorner: PillCorner) => {
    corner = normalizePillCorner(nextCorner);
    pill.setAttribute("data-tabpilot-pill-corner", corner);
    const isTop = corner.startsWith("top-");
    const isLeft = corner.endsWith("-left");
    pill.style.top = isTop ? `${PILL_MARGIN}px` : "auto";
    pill.style.bottom = isTop ? "auto" : `${PILL_MARGIN}px`;
    pill.style.left = isLeft ? `${PILL_MARGIN}px` : "auto";
    pill.style.right = isLeft ? "auto" : `${PILL_MARGIN}px`;
  };
  applyCorner(corner);

  let activeDragCleanup: (() => void) | null = null;
  const onPillMouseDown = (ev: MouseEvent) => {
    if (destroyed || ev.button !== 0) return;
    const target = ev.target as Element | null;
    if (target?.closest?.("button")) return;
    const view = doc.defaultView;
    if (!view) return;

    activeDragCleanup?.();
    const startX = ev.clientX;
    const startY = ev.clientY;
    const initialRect = pill.getBoundingClientRect();
    let dragging = false;

    const onMove = (moveEv: MouseEvent) => {
      const dx = moveEv.clientX - startX;
      const dy = moveEv.clientY - startY;
      if (!dragging && Math.hypot(dx, dy) < 4) return;
      if (!dragging) {
        dragging = true;
        pill.style.cursor = "grabbing";
        pill.style.transition = "none";
      }
      const vw = view.innerWidth || 1280;
      const vh = view.innerHeight || 720;
      const width = initialRect.width || 220;
      const height = initialRect.height || 48;
      const maxLeft = Math.max(PILL_MARGIN, vw - width - PILL_MARGIN);
      const maxTop = Math.max(PILL_MARGIN, vh - height - PILL_MARGIN);
      const nextLeft = Math.min(maxLeft, Math.max(PILL_MARGIN, initialRect.left + dx));
      const nextTop = Math.min(maxTop, Math.max(PILL_MARGIN, initialRect.top + dy));
      pill.style.left = `${Math.round(nextLeft)}px`;
      pill.style.top = `${Math.round(nextTop)}px`;
      pill.style.right = "auto";
      pill.style.bottom = "auto";
    };

    const cleanupDrag = () => {
      view.removeEventListener("mousemove", onMove);
      view.removeEventListener("mouseup", onUp);
      activeDragCleanup = null;
      pill.style.cursor = "grab";
      pill.style.transition = "";
    };

    const onUp = () => {
      cleanupDrag();
      if (!dragging || destroyed) return;
      const rect = pill.getBoundingClientRect();
      const vw = view.innerWidth || 1280;
      const vh = view.innerHeight || 720;
      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;
      const vertical = cy < vh / 2 ? "top" : "bottom";
      const horizontal = cx < vw / 2 ? "left" : "right";
      const snapped: PillCorner = `${vertical}-${horizontal}`;
      applyCorner(snapped);
      options.onCornerChange?.(snapped);
    };

    view.addEventListener("mousemove", onMove);
    view.addEventListener("mouseup", onUp);
    activeDragCleanup = cleanupDrag;
  };
  pill.addEventListener("mousedown", onPillMouseDown);

  const gripIcon = buildGripSvg(doc);

  const statusDot = createUiElement("span");
  statusDot.setAttribute("data-tabpilot-role", "status-dot");
  statusDot.setAttribute("aria-hidden", "true");
  Object.assign(statusDot.style, {
    width: "9px",
    height: "9px",
    borderRadius: "9999px",
    background: NORMAL_DOT_BG,
    flexShrink: "0",
  });

  const textStack = createUiElement("div");
  Object.assign(textStack.style, {
    display: "flex",
    flexDirection: "column",
    gap: "2px",
    minWidth: "0",
  });

  const statusText = createUiElement("span");
  statusText.setAttribute("data-tabpilot-role", "status");
  Object.assign(statusText.style, {
    maxWidth: "320px",
    whiteSpace: "nowrap",
    overflow: "hidden",
    textOverflow: "ellipsis",
    color: "#f8fafc",
    fontWeight: "600",
  });

  const handoffReason = createUiElement("span");
  handoffReason.setAttribute("data-tabpilot-role", "handoff-reason");
  Object.assign(handoffReason.style, {
    display: "none",
    maxWidth: "320px",
    color: "#e2e8f0",
    fontSize: "12px",
    fontWeight: "400",
    lineHeight: "1.35",
    overflowWrap: "anywhere",
  });

  textStack.appendChild(statusText);
  textStack.appendChild(handoffReason);

  const pauseBtn = createUiElement("button");
  pauseBtn.setAttribute("type", "button");
  pauseBtn.setAttribute("data-tabpilot-action", "pause");
  pauseBtn.textContent = strings.pause;
  Object.assign(pauseBtn.style, {
    cursor: "pointer",
    border: "1px solid rgba(254, 202, 202, 0.35)",
    borderRadius: "9999px",
    padding: "5px 12px",
    fontSize: "12px",
    fontWeight: "600",
    backgroundColor: "#dc2626",
    color: "#ffffff",
    whiteSpace: "nowrap",
    flexShrink: "0",
    pointerEvents: "auto",
  });
  const clearRippleTimer = () => {
    if (rippleTimer !== null) {
      clearTimeout(rippleTimer);
      timers.delete(rippleTimer);
      rippleTimer = null;
    }
  };

  const hideRipple = () => {
    clearRippleTimer();
    ripple.style.opacity = "0";
    ripple.style.visibility = "hidden";
    ripple.style.display = "none";
  };

  const clearTrailTimer = () => {
    if (trailTimer !== null) {
      clearTimeout(trailTimer);
      timers.delete(trailTimer);
      trailTimer = null;
    }
  };

  const hideTrail = () => {
    clearTrailTimer();
    cursorTrail.style.opacity = "0";
    cursorTrail.style.visibility = "hidden";
    cursorTrail.style.display = "none";
  };

  const showTrail = (fromX: number, fromY: number, toX: number, toY: number) => {
    if (animationMs === 0) return;
    const dx = toX - fromX;
    const dy = toY - fromY;
    const dist = Math.hypot(dx, dy);
    if (dist < 12) return;
    clearTrailTimer();
    const angle = Math.atan2(dy, dx);
    const duration = Math.min(animationMs, CURSOR_TRAIL_MS);
    cursorTrail.style.transition = "none";
    cursorTrail.style.display = "block";
    cursorTrail.style.visibility = "visible";
    cursorTrail.style.opacity = "0.9";
    cursorTrail.style.width = `${Math.round(dist)}px`;
    cursorTrail.style.transform = `translate3d(${fromX}px, ${fromY}px, 0) rotate(${angle}rad)`;
    void cursorTrail.offsetWidth;
    cursorTrail.style.transition = `opacity ${duration}ms ease-out`;
    cursorTrail.style.opacity = "0";
    const id = setTimeout(() => {
      timers.delete(id);
      if (trailTimer === id) trailTimer = null;
      cursorTrail.style.visibility = "hidden";
      cursorTrail.style.display = "none";
    }, duration);
    trailTimer = id;
    timers.add(id);
  };

  const yieldFrame = (): Promise<void> => {
    if (destroyed || animationMs === 0) return Promise.resolve();
    const win = doc.defaultView;
    if (!win || typeof win.requestAnimationFrame !== "function") return Promise.resolve();
    return new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(fallbackId);
        timers.delete(fallbackId);
        resolve();
      };
      const fallbackId = setTimeout(done, CURSOR_FRAME_FALLBACK_MS);
      timers.add(fallbackId);
      win.requestAnimationFrame(done);
    });
  };

  const hideCursor = () => {
    cursor.style.opacity = "0";
    cursor.style.visibility = "hidden";
  };

  const revealCursor = () => {
    cursor.style.display = "block";
    cursor.style.visibility = "visible";
    cursor.style.opacity = "1";
  };

  const hideOverlayVisuals = () => {
    handoffActive = false;
    pillVisibleBeforeHandoff = false;
    cleanupHandoffListener();
    hideCursor();
    hideTrail();
    hideRipple();
    ring.style.display = "none";
    handoffReason.textContent = "";
    handoffReason.style.display = "none";
    resumeBtn.style.display = "none";
    releaseBtn.style.display = "none";
    pill.style.display = "none";
    pill.removeAttribute("data-tabpilot-pill-mode");
    restoreHandoffTitle();
    setAuraMode("hidden");
  };

  const onPauseClick = () => {
    hideOverlayVisuals();
    options.onPause?.();
  };
  pauseBtn.addEventListener("click", onPauseClick);

  const releaseBtn = createUiElement("button");
  releaseBtn.setAttribute("type", "button");
  releaseBtn.setAttribute("data-tabpilot-action", "release");
  releaseBtn.textContent = strings.releaseBtn;
  Object.assign(releaseBtn.style, {
    display: "none",
    cursor: "pointer",
    border: "1px solid rgba(148, 163, 184, 0.35)",
    borderRadius: "9999px",
    padding: "4px 11px",
    fontSize: "12px",
    fontWeight: "600",
    backgroundColor: "rgba(30, 41, 59, 0.9)",
    color: "#e2e8f0",
    whiteSpace: "nowrap",
    flexShrink: "0",
    pointerEvents: "auto",
  });
  const onReleaseClick = () => {
    hideOverlayVisuals();
    options.onRelease?.();
  };
  releaseBtn.addEventListener("click", onReleaseClick);

  const resumeBtn = createUiElement("button");
  resumeBtn.setAttribute("type", "button");
  resumeBtn.setAttribute("data-tabpilot-action", "resume");
  resumeBtn.textContent = strings.continueBtn;
  Object.assign(resumeBtn.style, {
    display: "none",
    cursor: "pointer",
    border: "none",
    borderRadius: "9999px",
    padding: "6px 14px",
    fontSize: "12px",
    fontWeight: "700",
    backgroundColor: "#22c55e",
    color: "#052e16",
    boxShadow: "0 4px 14px rgba(34, 197, 94, 0.38)",
    whiteSpace: "nowrap",
    flexShrink: "0",
    pointerEvents: "auto",
  });

  const connectionGroup = createUiElement("div");
  connectionGroup.setAttribute("data-tabpilot-role", "connection");
  Object.assign(connectionGroup.style, {
    display: "none",
    alignItems: "center",
    gap: "6px",
    paddingLeft: "8px",
    borderLeft: "1px solid rgba(148, 163, 184, 0.28)",
    flexShrink: "0",
  });

  const connectionStatus = createUiElement("span");
  connectionStatus.setAttribute("data-tabpilot-role", "connection-status");
  Object.assign(connectionStatus.style, {
    display: "inline-flex",
    alignItems: "center",
    gap: "5px",
    fontSize: "11px",
    fontWeight: "600",
    color: "#cbd5e1",
    whiteSpace: "nowrap",
  });

  const connectionDot = createUiElement("span");
  connectionDot.setAttribute("data-tabpilot-role", "connection-dot");
  connectionDot.setAttribute("aria-hidden", "true");
  Object.assign(connectionDot.style, {
    width: "7px",
    height: "7px",
    borderRadius: "9999px",
    backgroundColor: CONNECTION_DISCONNECTED_DOT_BG,
    flexShrink: "0",
  });

  const connectionLabel = createUiElement("span");
  connectionLabel.setAttribute("data-tabpilot-role", "connection-label");
  Object.assign(connectionLabel.style, {
    whiteSpace: "nowrap",
  });

  connectionStatus.appendChild(connectionDot);
  connectionStatus.appendChild(connectionLabel);

  const connectionBtn = createUiElement("button");
  connectionBtn.setAttribute("type", "button");
  connectionBtn.setAttribute("data-tabpilot-action", "toggle-connection");
  Object.assign(connectionBtn.style, {
    cursor: "pointer",
    border: "1px solid rgba(148, 163, 184, 0.35)",
    borderRadius: "9999px",
    padding: "4px 9px",
    fontSize: "11px",
    fontWeight: "600",
    backgroundColor: "rgba(30, 41, 59, 0.9)",
    color: "#e2e8f0",
    whiteSpace: "nowrap",
    flexShrink: "0",
    pointerEvents: "auto",
  });

  const onConnectionClick = () => {
    if (destroyed) return;
    const action: "connect" | "disconnect" =
      connectionState?.status === "connected" ? "disconnect" : "connect";
    options.onToggleConnection?.(action);
  };
  connectionBtn.addEventListener("click", onConnectionClick);

  connectionGroup.appendChild(connectionStatus);
  connectionGroup.appendChild(connectionBtn);

  const formatConnectionTooltip = (state: ConnectionState): string => {
    const copy = strings.sidebar;
    if (state.status === "connected") return copy.connectionConnected;
    if (state.status === "disconnected") {
      return `${copy.connectionDisconnected} — ${copy.connectionDisconnectedHint}`;
    }
    const parts = [copy.connectionUnavailable];
    if (state.cause && state.cause.trim()) parts.push(copy.connectionCause(state.cause));
    if (state.retryInMs !== undefined) parts.push(copy.connectionRetryIn(state.retryInMs));
    return parts.join(" · ");
  };

  const applyConnectionVisuals = () => {
    if (!connectionState) {
      connectionGroup.style.display = "none";
      connectionGroup.removeAttribute("data-tabpilot-connection-state");
      connectionGroup.removeAttribute("title");
      connectionBtn.removeAttribute("data-tabpilot-connection-action");
      connectionBtn.removeAttribute("title");
      return;
    }
    const state = connectionState;
    const action: "connect" | "disconnect" = state.status === "connected" ? "disconnect" : "connect";
    const shortLabel =
      state.status === "connected"
        ? strings.connectionConnectedShort
        : state.status === "disconnected"
          ? strings.connectionDisconnectedShort
          : strings.connectionUnavailableShort;
    const btnLabel =
      state.status === "connected"
        ? strings.connectionDisconnectBtn
        : state.status === "disconnected"
          ? strings.connectionConnectBtn
          : strings.connectionRetryBtn;
    const tooltip = formatConnectionTooltip(state);

    connectionGroup.style.display = "inline-flex";
    connectionGroup.setAttribute("data-tabpilot-connection-state", state.status);
    connectionGroup.setAttribute("title", tooltip);

    connectionDot.style.backgroundColor =
      state.status === "connected"
        ? CONNECTION_CONNECTED_DOT_BG
        : state.status === "disconnected"
          ? CONNECTION_DISCONNECTED_DOT_BG
          : CONNECTION_UNAVAILABLE_DOT_BG;
    connectionLabel.textContent = shortLabel;
    connectionStatus.style.color =
      state.status === "connected"
        ? "#86efac"
        : state.status === "disconnected"
          ? "#cbd5e1"
          : "#fca5a5";

    connectionBtn.textContent = btnLabel;
    connectionBtn.setAttribute("data-tabpilot-connection-action", action);
    connectionBtn.setAttribute("title", tooltip);
    connectionBtn.style.backgroundColor =
      action === "disconnect" ? "rgba(30, 41, 59, 0.9)" : "rgba(56, 189, 248, 0.18)";
    connectionBtn.style.borderColor =
      action === "disconnect" ? "rgba(148, 163, 184, 0.35)" : "rgba(56, 189, 248, 0.55)";
    connectionBtn.style.color = action === "disconnect" ? "#e2e8f0" : "#e0f2fe";
  };

  pill.appendChild(gripIcon);
  pill.appendChild(statusDot);
  pill.appendChild(textStack);
  pill.appendChild(pauseBtn);
  pill.appendChild(releaseBtn);
  pill.appendChild(resumeBtn);
  pill.appendChild(connectionGroup);
  applyConnectionVisuals();

  root.appendChild(styleEl);
  root.appendChild(aura);
  root.appendChild(ring);
  root.appendChild(ripple);
  root.appendChild(cursorTrail);
  root.appendChild(cursor);
  root.appendChild(pill);

  const cleanupStaleRoots = () => {
    const mountTarget = doc.documentElement ?? doc.body;
    if (!mountTarget) return;
    for (const child of Array.from(mountTarget.children)) {
      if (child !== root && child.getAttribute("data-tabpilot-ui") === "true") {
        child.remove();
      }
    }
  };

  const ensureMounted = () => {
    if (destroyed || root.isConnected) return;
    const mountTarget = doc.documentElement ?? doc.body;
    mountTarget?.appendChild(root);
  };

  cleanupStaleRoots();
  ensureMounted();

  const applyHandoffTitle = () => {
    if (savedTitle === null) {
      savedTitle = stripAnyHandoffPrefix(doc.title ?? "");
    }
    const expected = `${strings.actionNeededTitlePrefix}${savedTitle}`;
    if (doc.title !== expected) {
      doc.title = expected;
    }
  };

  const restoreHandoffTitle = () => {
    if (savedTitle === null) return;
    const original = savedTitle;
    savedTitle = null;
    doc.title = original;
  };

  const setAuraMode = (mode: "standby" | "active" | "handoff" | "hidden") => {
    if (mode === "hidden") {
      aura.style.display = "none";
      aura.removeAttribute("data-tabpilot-aura-mode");
      return;
    }
    aura.setAttribute("data-tabpilot-aura-mode", mode);
    aura.style.display = "block";
  };

  const seedCursorPosition = () => {
    if (cursorPositioned) return;
    const stored = readStoredCursorPos();
    const vw = doc.defaultView?.innerWidth || 1280;
    const vh = doc.defaultView?.innerHeight || 720;
    const x = stored ? stored.x : Math.round(vw * 0.5);
    const y = stored ? stored.y : Math.round(vh * 0.5);
    cursor.style.transition = "none";
    cursor.style.transform = `translate3d(${x}px, ${y}px, 0)`;
    cursorX = x;
    cursorY = y;
    cursorPositioned = true;
    revealCursor();
    // Commit start position before restoring CSS transition so the very first move glides smoothly.
    void cursor.offsetWidth;
    cursor.style.transition = cursorTransition;
  };

  const showPersistentCursor = () => {
    seedCursorPosition();
    revealCursor();
  };

  const applyPillNormalVisuals = (mode: "standby" | "active", label: string) => {
    pillMode = mode;
    pill.setAttribute("data-tabpilot-pill-mode", mode);
    pill.style.borderColor = mode === "active" ? NORMAL_PILL_BORDER : STANDBY_PILL_BORDER;
    pill.style.boxShadow = NORMAL_PILL_SHADOW;
    pill.style.borderRadius = "9999px";
    pill.style.padding = "8px 12px 8px 14px";
    statusDot.style.background = mode === "active" ? NORMAL_DOT_BG : STANDBY_DOT_BG;
    statusText.style.color = mode === "active" ? "#f8fafc" : "#cbd5e1";
    statusText.style.fontWeight = "500";
    statusText.textContent = label;
    handoffReason.textContent = "";
    handoffReason.style.display = "none";
    pauseBtn.textContent = strings.pause;
    pauseBtn.style.display = mode === "active" ? "inline-flex" : "none";
    releaseBtn.textContent = strings.releaseBtn;
    releaseBtn.style.display = mode === "standby" ? "inline-flex" : "none";
    resumeBtn.style.display = "none";
    pill.style.display = "flex";
  };

  const applyPillHandoffVisuals = (reason: string) => {
    pill.setAttribute("data-tabpilot-pill-mode", "handoff");
    pill.style.borderColor = HANDOFF_PILL_BORDER;
    pill.style.boxShadow = HANDOFF_PILL_SHADOW;
    pill.style.borderRadius = "16px";
    pill.style.padding = "10px 14px";
    statusDot.style.background = HANDOFF_DOT_BG;
    statusText.style.color = "#fbbf24";
    statusText.style.fontWeight = "700";
    statusText.textContent = strings.waitingAction;
    handoffReason.textContent = reason;
    handoffReason.style.display = "block";
    pauseBtn.style.display = "none";
    releaseBtn.style.display = "none";
    resumeBtn.textContent = strings.continueBtn;
    resumeBtn.style.display = "inline-flex";
    pill.style.display = "flex";
  };

  const restoreAfterHandoff = () => {
    if (pillVisibleBeforeHandoff) {
      const label =
        pillModeBeforeHandoff === "standby" ? (customStandbyText ?? strings.agentStandby) : lastActiveText;
      applyPillNormalVisuals(pillModeBeforeHandoff, label);
      setAuraMode(pillModeBeforeHandoff);
      showPersistentCursor();
    } else {
      handoffReason.textContent = "";
      handoffReason.style.display = "none";
      resumeBtn.style.display = "none";
      pill.style.display = "none";
      pill.removeAttribute("data-tabpilot-pill-mode");
      setAuraMode("hidden");
    }
  };

  const cleanupHandoffListener = () => {
    if (pendingResumeCleanup) {
      pendingResumeCleanup();
      pendingResumeCleanup = null;
    }
    pendingHandoffResolve = null;
  };

  const enterHandoffState = (reason: string) => {
    if (!handoffActive) {
      pillVisibleBeforeHandoff = pill.style.display !== "none";
      pillModeBeforeHandoff = pillMode;
    }
    cleanupHandoffListener();
    handoffActive = true;
    applyPillHandoffVisuals(reason);
    setAuraMode("handoff");
    applyHandoffTitle();
  };

  return {
    setLocale(nextLocale: Locale): void {
      locale = normalizeLocale(nextLocale);
      strings = getStrings(locale);
      pill.setAttribute("title", strings.dragPillHint);
      pauseBtn.textContent = strings.pause;
      releaseBtn.textContent = strings.releaseBtn;
      resumeBtn.textContent = strings.continueBtn;
      if (handoffActive) {
        statusText.textContent = strings.waitingAction;
        if (savedTitle !== null) {
          doc.title = `${strings.actionNeededTitlePrefix}${savedTitle}`;
        }
      } else if (pillMode === "standby" && customStandbyText === null) {
        statusText.textContent = strings.agentStandby;
      }
      applyConnectionVisuals();
    },

    setCorner(nextCorner: PillCorner): void {
      if (destroyed) return;
      applyCorner(nextCorner);
    },

    setConnectionState(state: ConnectionState): void {
      if (destroyed) return;
      connectionState = state;
      applyConnectionVisuals();
    },

    setStandby(text?: string): void {
      if (destroyed) return;
      ensureMounted();
      if (handoffActive) {
        handoffActive = false;
        cleanupHandoffListener();
        restoreHandoffTitle();
      }
      customStandbyText = text ?? null;
      hideTrail();
      hideRipple();
      ring.style.display = "none";
      showPersistentCursor();
      applyPillNormalVisuals("standby", customStandbyText ?? strings.agentStandby);
      setAuraMode("standby");
    },

    showStatus(text: string): void {
      if (destroyed) return;
      ensureMounted();
      if (handoffActive) {
        handoffActive = false;
        cleanupHandoffListener();
        restoreHandoffTitle();
      }
      lastActiveText = text;
      showPersistentCursor();
      applyPillNormalVisuals("active", text);
      setAuraMode("active");
    },

    moveTo(el: Element): Promise<void> {
      if (destroyed) return Promise.resolve();
      ensureMounted();
      const wasHidden = cursor.style.visibility === "hidden" || cursor.style.opacity === "0";
      if (!cursorPositioned) {
        seedCursorPosition();
      } else if (wasHidden) {
        revealCursor();
        void cursor.offsetWidth;
      }
      const prevX = cursorX;
      const prevY = cursorY;
      const { x, y } = elementCenter(el);
      if (prevX !== null && prevY !== null) {
        showTrail(prevX, prevY, x, y);
      }
      cursorX = x;
      cursorY = y;
      cursor.style.transform = `translate3d(${x}px, ${y}px, 0)`;
      writeStoredCursorPos(x, y);
      setAuraMode("active");
      return yieldFrame();
    },

    pulseClick(el: Element): Promise<void> {
      if (destroyed) return Promise.resolve();
      ensureMounted();
      clearRippleTimer();
      const { x, y } = elementCenter(el);
      if (animationMs === 0) {
        ripple.style.transform = `translate3d(${x}px, ${y}px, 0) scale(1.6)`;
        hideRipple();
        return Promise.resolve();
      }
      const duration = Math.min(animationMs, 180);
      ripple.style.transition = "none";
      ripple.style.display = "block";
      ripple.style.visibility = "visible";
      ripple.style.opacity = "1";
      ripple.style.transform = `translate3d(${x}px, ${y}px, 0) scale(0.4)`;
      // Force layout commit so the browser animates smoothly from scale(0.4) to scale(1.6).
      void ripple.offsetWidth;
      ripple.style.transition = `transform ${duration}ms ease-out, opacity ${duration}ms ease-out`;
      ripple.style.transform = `translate3d(${x}px, ${y}px, 0) scale(1.6)`;
      ripple.style.opacity = "0";
      const id = setTimeout(() => {
        timers.delete(id);
        rippleTimer = null;
        if (!destroyed) hideRipple();
      }, duration);
      rippleTimer = id;
      timers.add(id);
      return Promise.resolve();
    },

    highlight(el: Element): void {
      if (destroyed) return;
      ensureMounted();
      const rect = el.getBoundingClientRect();
      const left = Math.round((rect.left ?? rect.x ?? 0) - HIGHLIGHT_PAD);
      const top = Math.round((rect.top ?? rect.y ?? 0) - HIGHLIGHT_PAD);
      const width = Math.round(rect.width + HIGHLIGHT_PAD * 2);
      const height = Math.round(rect.height + HIGHLIGHT_PAD * 2);
      ring.style.left = `${left}px`;
      ring.style.top = `${top}px`;
      ring.style.width = `${width}px`;
      ring.style.height = `${height}px`;
      ring.style.display = "block";
      setAuraMode("active");
    },

    showHandoff(reason: string): Promise<void> {
      if (destroyed) return Promise.resolve();
      ensureMounted();
      enterHandoffState(reason);
      return new Promise((resolve) => {
        const onResume = () => {
          handoffActive = false;
          cleanupHandoffListener();
          restoreHandoffTitle();
          restoreAfterHandoff();
          resolve();
        };
        pendingHandoffResolve = resolve;
        resumeBtn.addEventListener("click", onResume);
        pendingResumeCleanup = () => {
          resumeBtn.removeEventListener("click", onResume);
        };
      });
    },

    showHandoffBanner(reason: string, onResume?: () => void): void {
      if (destroyed) return;
      ensureMounted();
      enterHandoffState(reason);

      const onClick = () => {
        handoffActive = false;
        cleanupHandoffListener();
        restoreHandoffTitle();
        restoreAfterHandoff();
        onResume?.();
      };
      resumeBtn.addEventListener("click", onClick);
      pendingResumeCleanup = () => {
        resumeBtn.removeEventListener("click", onClick);
      };
    },

    resumeHandoff(): void {
      const resolvePending = pendingHandoffResolve;
      const wasActive = handoffActive;
      handoffActive = false;
      cleanupHandoffListener();
      restoreHandoffTitle();
      if (wasActive || resolvePending) {
        restoreAfterHandoff();
      }
      if (resolvePending) resolvePending();
    },

    hideHandoff(): void {
      const wasActive = handoffActive;
      handoffActive = false;
      cleanupHandoffListener();
      restoreHandoffTitle();
      if (wasActive) {
        restoreAfterHandoff();
      }
    },

    clearHighlight(): void {
      ring.style.display = "none";
    },

    hide(): void {
      hideOverlayVisuals();
    },

    destroy(): void {
      if (destroyed) return;
      destroyed = true;
      handoffActive = false;
      pillVisibleBeforeHandoff = false;
      for (const id of timers) clearTimeout(id);
      timers.clear();
      rippleTimer = null;
      trailTimer = null;
      pauseBtn.removeEventListener("click", onPauseClick);
      releaseBtn.removeEventListener("click", onReleaseClick);
      connectionBtn.removeEventListener("click", onConnectionClick);
      pill.removeEventListener("mousedown", onPillMouseDown);
      activeDragCleanup?.();
      const resolvePending = pendingHandoffResolve;
      cleanupHandoffListener();
      restoreHandoffTitle();
      if (resolvePending) resolvePending();
      root.remove();
    },
  };
}
