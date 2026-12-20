import { describe, expect, it, vi } from "vitest";
import { JSDOM } from "jsdom";
import { createLiveActor } from "../lib/live-actor.js";
import { createLiveOverlay } from "../lib/live-overlay.js";
import { isVisible } from "../lib/locate.js";

const makeDoc = () => {
  const dom = new JSDOM(
    `<!doctype html><body>
      <button id="target">Click me</button>
    </body>`,
    { url: "https://example.com/" },
  );
  const doc = dom.window.document;
  const btn = doc.getElementById("target")!;
  btn.getBoundingClientRect = () =>
    ({ x: 100, y: 200, left: 100, top: 200, right: 220, bottom: 240, width: 120, height: 40, toJSON: () => ({}) }) as DOMRect;
  return { doc, btn };
};

describe("createLiveOverlay", () => {
  it("mounts all visual components inside a single [data-tabpilot-ui='true'] container with max z-index", () => {
    const { doc } = makeDoc();
    const overlay = createLiveOverlay(doc, { animationMs: 0 });

    const root = doc.querySelector('[data-tabpilot-ui="true"]') as HTMLElement | null;
    expect(root).not.toBeNull();
    expect(root!.style.zIndex).toBe("2147483647");
    expect(root!.style.position).toBe("fixed");

    expect(root!.querySelector('[data-tabpilot-role="aura"]')).not.toBeNull();
    expect(root!.querySelector('style[data-tabpilot-ui="true"]')).not.toBeNull();
    expect(root!.querySelector('[data-tabpilot-role="cursor"]')).not.toBeNull();
    expect(root!.querySelector('[data-tabpilot-role="cursor"] svg')).not.toBeNull();
    expect(root!.querySelector('[data-tabpilot-role="highlight"]')).not.toBeNull();
    expect(root!.querySelector('[data-tabpilot-role="pill"]')).not.toBeNull();
    expect(root!.querySelector('[data-tabpilot-role="status-dot"]')).not.toBeNull();
    expect(root!.querySelector('[data-tabpilot-action="pause"]')).not.toBeNull();
    expect(root!.querySelector('[data-tabpilot-action="resume"]')).not.toBeNull();
    expect(root!.querySelector('[data-tabpilot-role="handoff-reason"]')).not.toBeNull();
    // S3: NO separate top banner — unified bottom-right pill only
    expect(root!.querySelector('[data-tabpilot-role="handoff"]')).toBeNull();

    overlay.destroy();
    expect(doc.querySelector('[data-tabpilot-ui="true"]')).toBeNull();
  });

  it("renders a full-viewport state-aware colorful aura marked data-tabpilot-ui='true' and cleans up on hide/destroy", async () => {
    const { doc, btn } = makeDoc();
    const overlay = createLiveOverlay(doc, { animationMs: 0 });

    const aura = doc.querySelector('[data-tabpilot-role="aura"]') as HTMLElement | null;
    const styleEl = doc.querySelector('style[data-tabpilot-ui="true"]') as HTMLStyleElement | null;
    expect(aura).not.toBeNull();
    expect(styleEl).not.toBeNull();

    expect(aura!.getAttribute("data-tabpilot-ui")).toBe("true");
    expect(aura!.style.position).toBe("fixed");
    expect(aura!.style.pointerEvents).toBe("none");
    expect(aura!.style.zIndex).toBe("2147483645");
    expect(aura!.style.display).toBe("none");

    // Style defines colorful active & warm handoff keyframes and honors prefers-reduced-motion
    expect(styleEl!.textContent).toContain("@keyframes");
    expect(styleEl!.textContent).toContain("prefers-reduced-motion: reduce");
    expect(styleEl!.textContent).toContain('data-tabpilot-aura-mode="active"');
    expect(styleEl!.textContent).toContain('data-tabpilot-aura-mode="handoff"');

    // locate.ts must ignore the aura and style nodes
    expect(isVisible(aura!)).toBe(false);
    expect(isVisible(styleEl!)).toBe(false);

    // Active via showStatus
    overlay.showStatus("TabPilot · Step 1/2: Clicking");
    expect(aura!.style.display).not.toBe("none");
    expect(aura!.getAttribute("data-tabpilot-aura-mode")).toBe("active");

    // Hide resets aura along with pill, cursor, highlight
    overlay.hide();
    expect(aura!.style.display).toBe("none");

    // Active via moveTo
    await overlay.moveTo(btn);
    expect(aura!.style.display).not.toBe("none");
    expect(aura!.getAttribute("data-tabpilot-aura-mode")).toBe("active");

    overlay.hide();
    expect(aura!.style.display).toBe("none");

    // Active via highlight
    overlay.highlight(btn);
    expect(aura!.style.display).not.toBe("none");
    expect(aura!.getAttribute("data-tabpilot-aura-mode")).toBe("active");

    // Shift to warm amber handoff mode during showHandoff
    const handoffPromise = overlay.showHandoff("Enter 2FA code");
    expect(aura!.style.display).not.toBe("none");
    expect(aura!.getAttribute("data-tabpilot-aura-mode")).toBe("handoff");

    // Resuming via resumeHandoff() resolves handoff cleanly
    overlay.resumeHandoff();
    await handoffPromise;
    expect(aura!.style.display).toBe("none");

    // Destroy removes root including style & aura
    overlay.destroy();
    expect(doc.querySelector('[data-tabpilot-role="aura"]')).toBeNull();
    expect(doc.querySelector('style[data-tabpilot-ui="true"]')).toBeNull();
  });

  it("updates status pill via textContent and invokes onPause immediately when Pause is clicked", () => {
    const { doc } = makeDoc();
    const onPause = vi.fn();
    const overlay = createLiveOverlay(doc, { animationMs: 0, onPause });

    overlay.showStatus("TabPilot · Step 2/4: Filling <script>alert(1)</script>");
    const pill = doc.querySelector('[data-tabpilot-role="pill"]') as HTMLElement;
    const status = doc.querySelector('[data-tabpilot-role="status"]') as HTMLElement;
    expect(pill.style.display).not.toBe("none");
    expect(status.textContent).toBe("TabPilot · Step 2/4: Filling <script>alert(1)</script>");
    expect(status.querySelector("script")).toBeNull();

    const pauseBtn = doc.querySelector('[data-tabpilot-action="pause"]') as HTMLButtonElement;
    pauseBtn.click();
    expect(onPause).toHaveBeenCalledTimes(1);

    overlay.destroy();
  });

  it("moves cursor, highlights element bounding box, pulses click immediately when animationMs === 0, and hides cleanly", async () => {
    const { doc, btn } = makeDoc();
    const overlay = createLiveOverlay(doc, { animationMs: 0 });

    await overlay.moveTo(btn);
    const cursor = doc.querySelector('[data-tabpilot-role="cursor"]') as HTMLElement;
    expect(cursor.style.display).not.toBe("none");
    expect(cursor.style.transform).toContain("160px");
    expect(cursor.style.transform).toContain("220px");

    overlay.highlight(btn);
    const ring = doc.querySelector('[data-tabpilot-role="highlight"]') as HTMLElement;
    expect(ring.style.display).not.toBe("none");
    expect(ring.style.width).not.toBe("0px");

    await overlay.pulseClick(btn);

    overlay.clearHighlight();
    expect(ring.style.display).toBe("none");

    overlay.hide();
    expect(cursor.style.display).toBe("block");
    expect(cursor.style.visibility).toBe("hidden");
    expect(cursor.style.opacity).toBe("0");

    overlay.destroy();
  });

  it("transforms the unified bottom-right pill into amber handoff mode safely with textContent and resolves on Continue (S3)", async () => {
    const { doc } = makeDoc();
    const overlay = createLiveOverlay(doc, { animationMs: 0 });

    const maliciousReason = 'Complete 2FA <img src=x onerror="window.__xss=1"> now';
    let resolved = false;
    const handoffPromise = overlay.showHandoff(maliciousReason).then(() => {
      resolved = true;
    });

    // No separate top banner exists
    expect(doc.querySelector('[data-tabpilot-role="handoff"]')).toBeNull();

    const pill = doc.querySelector('[data-tabpilot-role="pill"]') as HTMLElement;
    const status = pill.querySelector('[data-tabpilot-role="status"]') as HTMLElement;
    const reasonEl = pill.querySelector('[data-tabpilot-role="handoff-reason"]') as HTMLElement;
    const pauseBtn = pill.querySelector('[data-tabpilot-action="pause"]') as HTMLButtonElement;
    const resumeBtn = pill.querySelector('[data-tabpilot-action="resume"]') as HTMLButtonElement;

    expect(pill.getAttribute("data-tabpilot-ui")).toBe("true");
    expect(pill.getAttribute("data-tabpilot-pill-mode")).toBe("handoff");
    expect(pill.style.display).not.toBe("none");
    expect(pill.style.borderColor).toContain("245, 158, 11");
    expect(status.textContent).toBe("Waiting for your action");
    expect(reasonEl.style.display).not.toBe("none");
    expect(reasonEl.textContent).toBe(maliciousReason);
    expect(pill.querySelector("img")).toBeNull();
    expect(pauseBtn.style.display).toBe("none");
    expect(resumeBtn.style.display).not.toBe("none");
    expect(resumeBtn.textContent).toBe("Continue");
    expect(resolved).toBe(false);

    resumeBtn.click();

    await handoffPromise;
    expect(resolved).toBe(true);
    expect(pill.style.display).toBe("none");

    overlay.destroy();
  });

  it("supports hideHandoff() and idempotent destroy()", () => {
    const { doc } = makeDoc();
    const overlay = createLiveOverlay(doc, { animationMs: 0 });

    void overlay.showHandoff("Solve captcha");
    const pill = doc.querySelector('[data-tabpilot-role="pill"]') as HTMLElement;
    expect(pill.style.display).not.toBe("none");
    expect(pill.getAttribute("data-tabpilot-pill-mode")).toBe("handoff");

    overlay.hideHandoff();
    expect(pill.style.display).toBe("none");

    overlay.destroy();
    overlay.destroy();
    expect(doc.querySelector('[data-tabpilot-ui="true"]')).toBeNull();
  });

  it("supports persistent standby aura mode with compact pill and marks every created node data-tabpilot-ui='true'", async () => {
    const { doc, btn } = makeDoc();
    const overlay = createLiveOverlay(doc, { animationMs: 0 });

    const root = doc.querySelector('[data-tabpilot-ui="true"]') as HTMLElement;
    const styleEl = doc.querySelector('style[data-tabpilot-ui="true"]') as HTMLStyleElement;
    const aura = doc.querySelector('[data-tabpilot-role="aura"]') as HTMLElement;
    const pill = doc.querySelector('[data-tabpilot-role="pill"]') as HTMLElement;
    const status = doc.querySelector('[data-tabpilot-role="status"]') as HTMLElement;
    const pauseBtn = doc.querySelector('[data-tabpilot-action="pause"]') as HTMLButtonElement;
    const resumeBtn = doc.querySelector('[data-tabpilot-action="resume"]') as HTMLButtonElement;
    const cursor = doc.querySelector('[data-tabpilot-role="cursor"]') as HTMLElement;
    const ring = doc.querySelector('[data-tabpilot-role="highlight"]') as HTMLElement;

    expect(styleEl.textContent).toContain('data-tabpilot-aura-mode="standby"');
    expect(styleEl.textContent).toContain('data-tabpilot-pill-mode="handoff"');
    for (const node of root.querySelectorAll("*")) {
      expect(node.getAttribute("data-tabpilot-ui")).toBe("true");
    }

    await overlay.moveTo(btn);
    overlay.highlight(btn);
    expect(cursor.style.display).not.toBe("none");
    expect(ring.style.display).not.toBe("none");

    overlay.setStandby();
    expect(aura.style.display).not.toBe("none");
    expect(aura.getAttribute("data-tabpilot-aura-mode")).toBe("standby");
    expect(pill.style.display).not.toBe("none");
    expect(pill.getAttribute("data-tabpilot-pill-mode")).toBe("standby");
    expect(status.textContent).toBe("Agent standby");
    // Standby hides Pause (nothing is actively executing) and keeps the agent cursor visible
    expect(pauseBtn.style.display).toBe("none");
    expect(resumeBtn.style.display).toBe("none");
    expect(cursor.style.display).not.toBe("none");
    expect(ring.style.display).toBe("none");

    // Active status shows Pause button and keeps cursor visible
    overlay.showStatus("Step 1/2: Clicking…");
    expect(pill.getAttribute("data-tabpilot-pill-mode")).toBe("active");
    expect(pauseBtn.style.display).not.toBe("none");
    expect(pauseBtn.textContent).toBe("Pause");
    expect(cursor.style.display).not.toBe("none");

    overlay.setStandby("TabPilot · Ready on Starken");
    expect(status.textContent).toBe("TabPilot · Ready on Starken");
    expect(pauseBtn.style.display).toBe("none");
    expect(cursor.style.display).not.toBe("none");

    // hide() hides cursor via visibility/opacity without unmounting display, plus aura and pill
    overlay.hide();
    expect(cursor.style.display).toBe("block");
    expect(cursor.style.visibility).toBe("hidden");
    expect(cursor.style.opacity).toBe("0");

    overlay.destroy();
  });

  it("supports non-blocking showHandoffBanner in unified pill with onResume callback and prefixes/restores doc.title", async () => {
    const { doc } = makeDoc();
    doc.title = "My Bank Portal";
    const overlay = createLiveOverlay(doc, { animationMs: 0 });

    overlay.setStandby();
    const onResume = vi.fn();
    const reason = 'Sign in & enter <script>bad()</script> code';
    overlay.showHandoffBanner(reason, onResume);

    const aura = doc.querySelector('[data-tabpilot-role="aura"]') as HTMLElement;
    const pill = doc.querySelector('[data-tabpilot-role="pill"]') as HTMLElement;
    const status = pill.querySelector('[data-tabpilot-role="status"]') as HTMLElement;
    const reasonEl = pill.querySelector('[data-tabpilot-role="handoff-reason"]') as HTMLElement;
    const pauseBtn = pill.querySelector('[data-tabpilot-action="pause"]') as HTMLButtonElement;
    const resumeBtn = pill.querySelector('[data-tabpilot-action="resume"]') as HTMLButtonElement;

    expect(doc.querySelector('[data-tabpilot-role="handoff"]')).toBeNull();
    expect(aura.getAttribute("data-tabpilot-aura-mode")).toBe("handoff");
    expect(pill.style.display).not.toBe("none");
    expect(pill.getAttribute("data-tabpilot-pill-mode")).toBe("handoff");
    expect(status.textContent).toBe("Waiting for your action");
    expect(reasonEl.textContent).toBe(reason);
    expect(pill.querySelector("script")).toBeNull();
    expect(pauseBtn.style.display).toBe("none");
    expect(resumeBtn.style.display).not.toBe("none");
    expect(resumeBtn.textContent).toBe("Continue");
    expect(doc.title).toBe("🔔 [Action needed] My Bank Portal");

    // Repeated call must not double-prefix doc.title
    overlay.showHandoffBanner(reason, onResume);
    expect(doc.title).toBe("🔔 [Action needed] My Bank Portal");

    // Clicking Continue restores doc.title, returns pill & aura to standby, and calls onResume once
    resumeBtn.click();
    expect(onResume).toHaveBeenCalledTimes(1);
    expect(pill.style.display).not.toBe("none");
    expect(pill.getAttribute("data-tabpilot-pill-mode")).toBe("standby");
    expect(status.textContent).toBe("Agent standby");
    expect(pauseBtn.style.display).toBe("none");
    expect(resumeBtn.style.display).toBe("none");
    expect(reasonEl.style.display).toBe("none");
    expect(doc.title).toBe("My Bank Portal");
    expect(aura.getAttribute("data-tabpilot-aura-mode")).toBe("standby");

    // hideHandoff restores title and standby pill without invoking onResume
    const onResume2 = vi.fn();
    overlay.showHandoffBanner("Confirm order", onResume2);
    expect(doc.title).toBe("🔔 [Action needed] My Bank Portal");
    overlay.hideHandoff();
    expect(onResume2).not.toHaveBeenCalled();
    expect(pill.getAttribute("data-tabpilot-pill-mode")).toBe("standby");
    expect(doc.title).toBe("My Bank Portal");
    expect(aura.getAttribute("data-tabpilot-aura-mode")).toBe("standby");

    // resumeHandoff restores title and standby pill
    overlay.showHandoffBanner("Approve transfer");
    expect(doc.title).toBe("🔔 [Action needed] My Bank Portal");
    overlay.resumeHandoff();
    expect(doc.title).toBe("My Bank Portal");
    expect(pill.getAttribute("data-tabpilot-pill-mode")).toBe("standby");

    // hide() restores title and hides pill
    overlay.showHandoffBanner("Verify identity");
    expect(doc.title).toBe("🔔 [Action needed] My Bank Portal");
    overlay.hide();
    expect(doc.title).toBe("My Bank Portal");
    expect(pill.style.display).toBe("none");

    // destroy() restores title even during blocking handoff
    const pending = overlay.showHandoff("Solve CAPTCHA");
    expect(doc.title).toBe("🔔 [Action needed] My Bank Portal");
    overlay.destroy();
    await pending;
    expect(doc.title).toBe("My Bank Portal");
  });

  it("supports EN and ES localization via options.locale and setLocale() across standby, active, and handoff (S3, S4)", () => {
    const { doc } = makeDoc();
    doc.title = "Starken";
    const overlay = createLiveOverlay(doc, { animationMs: 0, locale: "es" });

    const pill = doc.querySelector('[data-tabpilot-role="pill"]') as HTMLElement;
    const status = pill.querySelector('[data-tabpilot-role="status"]') as HTMLElement;
    const pauseBtn = pill.querySelector('[data-tabpilot-action="pause"]') as HTMLButtonElement;
    const resumeBtn = pill.querySelector('[data-tabpilot-action="resume"]') as HTMLButtonElement;

    overlay.setStandby();
    expect(status.textContent).toBe("En espera");
    expect(pauseBtn.textContent).toBe("Pausar");

    overlay.showHandoffBanner("Ingresa tu clave");
    expect(pill.getAttribute("data-tabpilot-pill-mode")).toBe("handoff");
    expect(status.textContent).toBe("Esperando tu acción");
    expect(resumeBtn.textContent).toBe("Continuar");
    expect(doc.title).toBe("🔔 [Acción requerida] Starken");

    // Switching locale dynamically while in handoff updates pill text and doc.title immediately
    overlay.setLocale("en");
    expect(status.textContent).toBe("Waiting for your action");
    expect(resumeBtn.textContent).toBe("Continue");
    expect(pauseBtn.textContent).toBe("Pause");
    expect(doc.title).toBe("🔔 [Action needed] Starken");

    overlay.resumeHandoff();
    expect(status.textContent).toBe("Agent standby");
    expect(doc.title).toBe("Starken");

    // Switching back to Spanish while in standby updates standby label immediately
    overlay.setLocale("es");
    expect(status.textContent).toBe("En espera");
    expect(pauseBtn.textContent).toBe("Pausar");

    overlay.destroy();
  });

  it("shows localized Release button in standby, hides overlay locally on Pause/Release, and cleans up stale roots on mount", () => {
    const { doc } = makeDoc();
    // Simulate a stale orphaned overlay left over from an earlier extension reload
    const stale = doc.createElement("div");
    stale.setAttribute("data-tabpilot-ui", "true");
    stale.setAttribute("data-stale", "yes");
    doc.documentElement.appendChild(stale);

    const onPause = vi.fn();
    const onRelease = vi.fn();
    const overlay = createLiveOverlay(doc, { animationMs: 0, locale: "es", onPause, onRelease });

    expect(doc.querySelector('[data-stale="yes"]')).toBeNull();

    const pill = doc.querySelector('[data-tabpilot-role="pill"]') as HTMLElement;
    const pauseBtn = pill.querySelector('[data-tabpilot-action="pause"]') as HTMLButtonElement;
    const releaseBtn = pill.querySelector('[data-tabpilot-action="release"]') as HTMLButtonElement | null;
    expect(releaseBtn).not.toBeNull();

    // Standby: Release visible ("Soltar"), Pause hidden
    overlay.setStandby();
    expect(releaseBtn!.style.display).not.toBe("none");
    expect(releaseBtn!.textContent).toBe("Soltar");
    expect(pauseBtn.style.display).toBe("none");

    // Locale switch updates Release button label
    overlay.setLocale("en");
    expect(releaseBtn!.textContent).toBe("Release");

    // Clicking Release hides overlay immediately and fires onRelease
    releaseBtn!.click();
    expect(onRelease).toHaveBeenCalledTimes(1);
    expect(pill.style.display).toBe("none");

    // Active: Pause visible, Release hidden; clicking Pause hides overlay immediately even without external handler
    overlay.showStatus("Step 1/1: Clicking…");
    expect(pauseBtn.style.display).not.toBe("none");
    expect(releaseBtn!.style.display).toBe("none");
    pauseBtn.click();
    expect(onPause).toHaveBeenCalledTimes(1);
    expect(pill.style.display).toBe("none");

    overlay.destroy();
  });

  it("supports dragging the pill and snapping to any of the 4 viewport corners without interfering with buttons", () => {
    const { doc } = makeDoc();
    const view = doc.defaultView!;
    Object.defineProperty(view, "innerWidth", { value: 1200, configurable: true });
    Object.defineProperty(view, "innerHeight", { value: 800, configurable: true });

    const onCornerChange = vi.fn();
    const onRelease = vi.fn();
    const overlay = createLiveOverlay(doc, { animationMs: 0, onCornerChange, onRelease });
    overlay.setStandby();

    const pill = doc.querySelector('[data-tabpilot-role="pill"]') as HTMLElement;
    expect(pill.getAttribute("data-tabpilot-pill-corner")).toBe("bottom-right");
    expect(pill.style.right).toBe("18px");
    expect(pill.style.bottom).toBe("18px");

    // Mock initial rect at bottom-right
    pill.getBoundingClientRect = () =>
      ({ left: 980, top: 730, right: 1182, bottom: 782, width: 202, height: 52, x: 980, y: 730, toJSON: () => ({}) }) as DOMRect;

    // Drag toward top-left (clientX=120, clientY=90) -> snaps to "top-left"
    pill.dispatchEvent(new view.MouseEvent("mousedown", { bubbles: true, button: 0, clientX: 1050, clientY: 750 }));
    view.dispatchEvent(new view.MouseEvent("mousemove", { bubbles: true, clientX: 120, clientY: 90 }));
    expect(pill.style.left).not.toBe("auto");
    expect(pill.style.top).not.toBe("auto");

    // Update bounding rect to where it moved before mouseup
    pill.getBoundingClientRect = () =>
      ({ left: 50, top: 70, right: 252, bottom: 122, width: 202, height: 52, x: 50, y: 70, toJSON: () => ({}) }) as DOMRect;
    view.dispatchEvent(new view.MouseEvent("mouseup", { bubbles: true, clientX: 120, clientY: 90 }));

    expect(pill.getAttribute("data-tabpilot-pill-corner")).toBe("top-left");
    expect(pill.style.left).toBe("18px");
    expect(pill.style.top).toBe("18px");
    expect(pill.style.right).toBe("auto");
    expect(pill.style.bottom).toBe("auto");
    expect(onCornerChange).toHaveBeenCalledWith("top-left");

    // Dragging from top-left toward bottom-left -> snaps to "bottom-left"
    pill.dispatchEvent(new view.MouseEvent("mousedown", { bubbles: true, button: 0, clientX: 80, clientY: 90 }));
    view.dispatchEvent(new view.MouseEvent("mousemove", { bubbles: true, clientX: 100, clientY: 700 }));
    pill.getBoundingClientRect = () =>
      ({ left: 38, top: 680, right: 240, bottom: 732, width: 202, height: 52, x: 38, y: 680, toJSON: () => ({}) }) as DOMRect;
    view.dispatchEvent(new view.MouseEvent("mouseup", { bubbles: true, clientX: 100, clientY: 700 }));
    expect(pill.getAttribute("data-tabpilot-pill-corner")).toBe("bottom-left");
    expect(pill.style.left).toBe("18px");
    expect(pill.style.bottom).toBe("18px");
    expect(onCornerChange).toHaveBeenLastCalledWith("bottom-left");

    // Programmatic setCorner("top-right")
    overlay.setCorner("top-right");
    expect(pill.getAttribute("data-tabpilot-pill-corner")).toBe("top-right");
    expect(pill.style.right).toBe("18px");
    expect(pill.style.top).toBe("18px");

    // Mousedown on Release button must NOT start a drag
    onCornerChange.mockClear();
    const releaseBtn = pill.querySelector('[data-tabpilot-action="release"]') as HTMLButtonElement;
    releaseBtn.dispatchEvent(new view.MouseEvent("mousedown", { bubbles: true, button: 0, clientX: 1000, clientY: 40 }));
    view.dispatchEvent(new view.MouseEvent("mousemove", { bubbles: true, clientX: 100, clientY: 700 }));
    view.dispatchEvent(new view.MouseEvent("mouseup", { bubbles: true, clientX: 100, clientY: 700 }));
    expect(onCornerChange).not.toHaveBeenCalled();

    overlay.destroy();
  });

  it("displays native-host ConnectionState (connected/disconnected/unavailable), localized labels/tooltips with cause, and triggers onToggleConnection", () => {
    const { doc } = makeDoc();
    const onToggleConnection = vi.fn();
    const overlay = createLiveOverlay(doc, { animationMs: 0, onToggleConnection });
    overlay.setStandby();

    const pill = doc.querySelector('[data-tabpilot-role="pill"]') as HTMLElement;
    const connGroup = pill.querySelector('[data-tabpilot-role="connection"]') as HTMLElement | null;
    const connLabel = pill.querySelector('[data-tabpilot-role="connection-label"]') as HTMLElement | null;
    const connBtn = pill.querySelector('[data-tabpilot-action="toggle-connection"]') as HTMLButtonElement | null;
    expect(connGroup).not.toBeNull();
    expect(connLabel).not.toBeNull();
    expect(connBtn).not.toBeNull();

    // Hidden until a connection state is provided
    expect(connGroup!.style.display).toBe("none");

    // Connected state -> shows Connected + Disconnect button; clicking emits "disconnect" and keeps pill visible
    overlay.setConnectionState({ status: "connected" });
    expect(connGroup!.style.display).not.toBe("none");
    expect(connGroup!.getAttribute("data-tabpilot-connection-state")).toBe("connected");
    expect(connLabel!.textContent).toBe("Connected");
    expect(connBtn!.textContent).toBe("Disconnect");
    expect(connBtn!.getAttribute("data-tabpilot-connection-action")).toBe("disconnect");
    expect(connGroup!.getAttribute("title")).toContain("Connected to the agent");

    connBtn!.click();
    expect(onToggleConnection).toHaveBeenCalledTimes(1);
    expect(onToggleConnection).toHaveBeenLastCalledWith("disconnect");
    expect(pill.style.display).not.toBe("none");

    // Disconnected state -> shows Disconnected + Connect button; clicking emits "connect"
    overlay.setConnectionState({ status: "disconnected" });
    expect(connGroup!.getAttribute("data-tabpilot-connection-state")).toBe("disconnected");
    expect(connLabel!.textContent).toBe("Disconnected");
    expect(connBtn!.textContent).toBe("Connect");
    expect(connBtn!.getAttribute("data-tabpilot-connection-action")).toBe("connect");
    expect(connGroup!.getAttribute("title")).toContain("Disconnected by you");

    connBtn!.click();
    expect(onToggleConnection).toHaveBeenCalledTimes(2);
    expect(onToggleConnection).toHaveBeenLastCalledWith("connect");

    // Unavailable state with untrusted cause & retryInMs -> safe text/title, Retry button emits "connect"
    const cause = 'Native host exited <img src=x onerror="1">';
    overlay.setConnectionState({ status: "unavailable", cause, retryInMs: 4000 });
    expect(connGroup!.getAttribute("data-tabpilot-connection-state")).toBe("unavailable");
    expect(connLabel!.textContent).toBe("Unavailable");
    expect(connBtn!.textContent).toBe("Retry");
    expect(connBtn!.getAttribute("data-tabpilot-connection-action")).toBe("connect");
    expect(connGroup!.getAttribute("title")).toContain(cause);
    expect(connGroup!.getAttribute("title")).toContain("4 s");
    expect(connBtn!.getAttribute("title")).toContain(cause);
    expect(pill.querySelector("img")).toBeNull();

    connBtn!.click();
    expect(onToggleConnection).toHaveBeenCalledTimes(3);
    expect(onToggleConnection).toHaveBeenLastCalledWith("connect");

    // Dynamic locale switching updates connection label, button, and tooltip in neutral Spanish
    overlay.setLocale("es");
    expect(connLabel!.textContent).toBe("No disponible");
    expect(connBtn!.textContent).toBe("Reintentar");
    expect(connGroup!.getAttribute("title")).toContain("Causa:");
    expect(connGroup!.getAttribute("title")).toContain(cause);

    overlay.setConnectionState({ status: "connected" });
    expect(connLabel!.textContent).toBe("Conectado");
    expect(connBtn!.textContent).toBe("Desconectar");

    overlay.setConnectionState({ status: "disconnected" });
    expect(connLabel!.textContent).toBe("Desconectado");
    expect(connBtn!.textContent).toBe("Conectar");

    // Every node created for connection controls still carries data-tabpilot-ui="true"
    const root = doc.querySelector('[data-tabpilot-ui="true"]') as HTMLElement;
    for (const node of root.querySelectorAll("*")) {
      expect(node.getAttribute("data-tabpilot-ui")).toBe("true");
    }

    overlay.destroy();
  });

  it("omits callback safely, preserves pause/resume/handoff/release/drag/hide with connection controls active, and forwards through LiveActor", () => {
    const { doc } = makeDoc();
    const view = doc.defaultView!;
    Object.defineProperty(view, "innerWidth", { value: 1200, configurable: true });
    Object.defineProperty(view, "innerHeight", { value: 800, configurable: true });

    const onPause = vi.fn();
    const onRelease = vi.fn();
    const onCornerChange = vi.fn();
    const overlay = createLiveOverlay(doc, {
      animationMs: 0,
      onPause,
      onRelease,
      onCornerChange,
    });
    overlay.setConnectionState({ status: "connected" });
    overlay.setStandby();

    const pill = doc.querySelector('[data-tabpilot-role="pill"]') as HTMLElement;
    const connBtn = pill.querySelector('[data-tabpilot-action="toggle-connection"]') as HTMLButtonElement;
    const releaseBtn = pill.querySelector('[data-tabpilot-action="release"]') as HTMLButtonElement;
    const pauseBtn = pill.querySelector('[data-tabpilot-action="pause"]') as HTMLButtonElement;
    const resumeBtn = pill.querySelector('[data-tabpilot-action="resume"]') as HTMLButtonElement;

    // Clicking connection button when onToggleConnection is omitted does not throw
    expect(() => connBtn.click()).not.toThrow();

    // Mousedown on connection button must NOT start a drag
    connBtn.dispatchEvent(new view.MouseEvent("mousedown", { bubbles: true, button: 0, clientX: 1000, clientY: 750 }));
    view.dispatchEvent(new view.MouseEvent("mousemove", { bubbles: true, clientX: 100, clientY: 100 }));
    view.dispatchEvent(new view.MouseEvent("mouseup", { bubbles: true, clientX: 100, clientY: 100 }));
    expect(onCornerChange).not.toHaveBeenCalled();

    // Existing controls still work: handoff -> resume, active -> pause, standby -> release, hide
    const onResume = vi.fn();
    overlay.showHandoffBanner("Solve 2FA", onResume);
    expect(pill.getAttribute("data-tabpilot-pill-mode")).toBe("handoff");
    resumeBtn.click();
    expect(onResume).toHaveBeenCalledTimes(1);
    expect(pill.getAttribute("data-tabpilot-pill-mode")).toBe("standby");

    overlay.showStatus("Step 1/1: Clicking…");
    pauseBtn.click();
    expect(onPause).toHaveBeenCalledTimes(1);
    expect(pill.style.display).toBe("none");

    overlay.setStandby();
    releaseBtn.click();
    expect(onRelease).toHaveBeenCalledTimes(1);
    expect(pill.style.display).toBe("none");

    overlay.setStandby();
    overlay.hide();
    expect(pill.style.display).toBe("none");
    overlay.destroy();

    // LiveActor forwards setConnectionState and onToggleConnection to LiveOverlay
    const onToggleConnection = vi.fn();
    const actor = createLiveActor(doc, { animationMs: 0, onToggleConnection });
    actor.setStandby();
    actor.setConnectionState({ status: "disconnected" });

    const actorConnGroup = doc.querySelector('[data-tabpilot-role="connection"]') as HTMLElement;
    const actorConnBtn = doc.querySelector('[data-tabpilot-action="toggle-connection"]') as HTMLButtonElement;
    expect(actorConnGroup.getAttribute("data-tabpilot-connection-state")).toBe("disconnected");
    actorConnBtn.click();
    expect(onToggleConnection).toHaveBeenCalledWith("connect");

    actor.setConnectionState({ status: "connected" });
    expect(actorConnGroup.getAttribute("data-tabpilot-connection-state")).toBe("connected");
    actorConnBtn.click();
    expect(onToggleConnection).toHaveBeenLastCalledWith("disconnect");

    actor.destroy();
  });

  it("uses smooth GPU CSS transition, cursor label, motion trail, sessionStorage continuity, and 1-frame paint commit without blocking 340ms", async () => {
    vi.useFakeTimers();
    try {
      const { doc, btn } = makeDoc();
      // Pre-seed cross-page cursor position in sessionStorage and enforce strict Window `this` binding on rAF (Firefox WebIDL)
      doc.defaultView?.sessionStorage?.setItem("__tabpilot_cursor_pos", JSON.stringify({ x: 40, y: 60 }));
      const win = doc.defaultView!;
      const origRaf = win.requestAnimationFrame;
      win.requestAnimationFrame = function (this: unknown, cb: FrameRequestCallback) {
        if (this !== win) {
          throw new TypeError("'requestAnimationFrame' called on an object that does not implement interface Window.");
        }
        return typeof origRaf === "function" ? origRaf.call(win, cb) : (setTimeout(() => cb(16), 16) as unknown as number);
      };

      const overlay = createLiveOverlay(doc);
      const cursor = doc.querySelector('[data-tabpilot-role="cursor"]') as HTMLElement;
      const cursorLabel = doc.querySelector('[data-tabpilot-role="cursor-label"]') as HTMLElement;
      const trail = doc.querySelector('[data-tabpilot-role="cursor-trail"]') as HTMLElement;
      const ripple = doc.querySelector('[data-tabpilot-role="ripple"]') as HTMLElement;

      // Mounted from creation and hidden via opacity/visibility rather than display: none
      expect(cursor.style.display).toBe("block");
      expect(cursor.style.visibility).toBe("hidden");
      expect(cursor.style.opacity).toBe("0");
      expect(cursor.style.willChange).toBe("transform, opacity");
      expect(cursor.style.transition).toContain("transform 340ms cubic-bezier(0.22, 1, 0.36, 1)");
      expect(cursor.style.transition).toMatch(/opacity 140ms(?: ease)?/);
      expect(cursorLabel.textContent).toBe("TabPilot");

      // moveTo yields at most 1 animation frame (~16ms), NOT the full 340ms glide, and draws a motion trail
      let moveResolved = false;
      const movePromise = overlay.moveTo(btn).then(() => {
        moveResolved = true;
      });
      await vi.advanceTimersByTimeAsync(35);
      await movePromise;
      expect(moveResolved).toBe(true);
      expect(cursor.style.display).toBe("block");
      expect(cursor.style.visibility).toBe("visible");
      expect(cursor.style.opacity).toBe("1");
      expect(cursor.style.transform).toContain("160px");
      expect(cursor.style.transform).toContain("220px");
      expect(trail.style.display).toBe("block");
      expect(trail.style.transform).toContain("40px");
      expect(trail.style.transform).toContain("60px");
      expect(doc.defaultView?.sessionStorage?.getItem("__tabpilot_cursor_pos")).toBe(
        JSON.stringify({ x: 160, y: 220 }),
      );

      // hide keeps display: block and hides trail so the next moveTo smoothly interpolates
      overlay.hide();
      expect(cursor.style.display).toBe("block");
      expect(cursor.style.visibility).toBe("hidden");
      expect(cursor.style.opacity).toBe("0");
      expect(trail.style.display).toBe("none");

      // pulseClick resolves immediately without blocking on ripple animation timer
      const timersBeforePulse = vi.getTimerCount();
      let pulseResolved = false;
      const pulsePromise = overlay.pulseClick(btn).then(() => {
        pulseResolved = true;
      });
      await pulsePromise;
      expect(pulseResolved).toBe(true);
      expect(ripple.style.display).toBe("block");
      expect(vi.getTimerCount()).toBe(timersBeforePulse + 1);

      // Rapid consecutive pulseClick replaces the previous ripple timer cleanly
      await overlay.pulseClick(btn);
      expect(vi.getTimerCount()).toBe(timersBeforePulse + 1);

      // destroy cancels pending ripple & trail timers cleanly
      overlay.destroy();
      expect(vi.getTimerCount()).toBe(timersBeforePulse);

      // When animationMs === 0, cursor transition uses 0ms and moveTo resolves without waiting
      const instantOverlay = createLiveOverlay(doc, { animationMs: 0 });
      const instantCursor = doc.querySelector('[data-tabpilot-role="cursor"]') as HTMLElement;
      expect(instantCursor.style.transition).toContain("0ms");
      await instantOverlay.moveTo(btn);
      instantOverlay.destroy();
    } finally {
      vi.useRealTimers();
    }
  });
});
