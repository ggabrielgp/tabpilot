import { describe, expect, it, vi } from "vitest";
import type { LiveAction } from "@tabpilot/shared";
import { runGoal, type BrainBridge, type StateSubscription } from "../src/brain/loop.js";
import type { BrainProviderConfig } from "../src/brain/providers.js";

const TEST_PROVIDER: BrainProviderConfig = {
  provider: "gemini",
  model: "gemini-2.5-flash",
  apiKey: "test-key",
  baseUrl: "https://generativelanguage.googleapis.com/v1beta",
};

describe("Streaming Brain Loop (runGoal)", () => {
  it("dispatches complete DSL lines BEFORE the LLM stream finishes", async () => {
    const events: string[] = [];
    let releaseSecondLine!: () => void;
    const secondLineGate = new Promise<void>((resolve) => {
      releaseSecondLine = resolve;
    });

    const bridge: BrainBridge = {
      open: vi.fn(async (url) => ({ tabId: 7, url })),
      snapshot: vi.fn(async () => ({
        url: "https://example.com",
        elementCount: 2,
        elements: [
          { ref: "e1", role: "textbox", name: "Buscar" },
          { ref: "e2", role: "button", name: "Ir" },
        ],
        text: "Home",
      })),
      act: vi.fn(async (actions: LiveAction[]) => {
        events.push(`act:${actions[0]?.op}`);
        if (actions[0]?.op === "fill") {
          // Proves line 1 executed while the model stream is still paused before line 2!
          releaseSecondLine();
        }
        return { ok: true };
      }),
    };

    async function* fakeStream(): AsyncGenerator<string> {
      events.push("stream:line1");
      yield 'fill e1 "santiago"\n';
      await secondLineGate;
      events.push("stream:line2");
      yield "click e2\n";
      yield 'done "Searched santiago"\n';
    }

    const result = await runGoal(
      { goal: "Search santiago", url: "https://example.com" },
      { bridge, providerConfig: TEST_PROVIDER, stream: () => fakeStream() },
    );

    expect(result.status).toBe("done");
    expect(result.summary).toBe("Searched santiago");
    expect(result.stepsExecuted).toBe(2);
    expect(events.indexOf("act:fill")).toBeGreaterThan(-1);
    expect(events.indexOf("act:fill")).toBeLessThan(events.indexOf("stream:line2"));
  });

  it("wakes reactively on live push state between turns without calling bridge.snapshot", async () => {
    const closeSpy = vi.fn();
    let waitCalls = 0;

    const subscription: StateSubscription = {
      current: {
        seq: 1,
        snapshot: {
          url: "https://example.com/step1",
          elementCount: 1,
          elements: [{ ref: "e1", role: "button", name: "Next" }],
          text: "Step 1",
        },
      },
      waitForNext: vi.fn(async ({ afterSeq }) => {
        waitCalls += 1;
        expect(afterSeq).toBe(1);
        return {
          event: "page_state" as const,
          seq: 2,
          snapshot: {
            url: "https://example.com/step2",
            elementCount: 1,
            elements: [{ ref: "e1", role: "button", name: "Finish" }],
            text: "Step 2 ready",
          },
        };
      }),
      close: closeSpy,
    };

    const bridge: BrainBridge = {
      open: vi.fn(async (url) => ({ tabId: 11, url })),
      snapshot: vi.fn(async () => {
        throw new Error("snapshot should not be polled when live push arrives");
      }),
      act: vi.fn(async () => ({ ok: true })),
      subscribeState: vi.fn(async () => subscription),
    };

    let turn = 0;
    const stream = () =>
      (async function* () {
        turn += 1;
        if (turn === 1) {
          yield "click e1\n";
        } else {
          yield 'done "Reached Step 2"\n';
        }
      })();

    const result = await runGoal(
      { goal: "Go to step 2", tabId: 11 },
      { bridge, providerConfig: TEST_PROVIDER, stream },
    );

    expect(result.status).toBe("done");
    expect(waitCalls).toBe(1);
    expect(bridge.snapshot).not.toHaveBeenCalled();
    expect(closeSpy).toHaveBeenCalledTimes(1);
  });

  it("aborts stream and triggers handoff on mechanical password/payment/captcha gates", async () => {
    // 1. Captcha on page stops BEFORE calling LLM
    const handoffCaptcha = vi.fn(async () => {});
    const streamCaptcha = vi.fn();
    const resCaptcha = await runGoal(
      { goal: "Login", tabId: 1 },
      {
        bridge: {
          open: vi.fn(),
          snapshot: vi.fn(async () => ({
            url: "https://example.com/login",
            text: "Please complete reCAPTCHA to continue",
            elements: [],
          })),
          act: vi.fn(),
          handoff: handoffCaptcha,
        },
        providerConfig: TEST_PROVIDER,
        stream: streamCaptcha as never,
      },
    );
    expect(resCaptcha.status).toBe("handoff_required");
    expect(streamCaptcha).not.toHaveBeenCalled();
    expect(handoffCaptcha).toHaveBeenCalledTimes(1);

    // 2. Payment click aborts stream and prevents subsequent queued actions
    let aborted = false;
    const actPay = vi.fn(async () => ({ ok: true }));
    const handoffPay = vi.fn(async () => {});
    const resPay = await runGoal(
      { goal: "Buy item", tabId: 2 },
      {
        bridge: {
          open: vi.fn(),
          snapshot: vi.fn(async () => ({
            url: "https://shop.cl/checkout",
            text: "Checkout",
            elements: [
              { ref: "e1", role: "button", name: "Pagar con Webpay" },
              { ref: "e2", role: "button", name: "Cerrar" },
            ],
          })),
          act: actPay,
          handoff: handoffPay,
        },
        providerConfig: TEST_PROVIDER,
        stream: (_cfg, opts) =>
          (async function* () {
            opts.signal?.addEventListener("abort", () => {
              aborted = true;
            });
            yield "click e1\n";
            yield "click e2\n";
          })(),
      },
    );
    expect(resPay.status).toBe("handoff_required");
    expect(aborted).toBe(true);
    expect(actPay).not.toHaveBeenCalled();
    expect(handoffPay).toHaveBeenCalledTimes(1);
  });

  it("stops with stuck when identical actions repeat 3 turns without page changes", async () => {
    const bridge: BrainBridge = {
      open: vi.fn(),
      snapshot: vi.fn(async () => ({
        url: "https://example.com/same",
        elementCount: 1,
        elements: [{ ref: "e1", role: "button", name: "Retry" }],
        text: "Unchanged",
      })),
      act: vi.fn(async () => ({ ok: true })),
    };

    const result = await runGoal(
      { goal: "Click retry until done", tabId: 3, maxTurns: 10 },
      {
        bridge,
        providerConfig: TEST_PROVIDER,
        stream: () =>
          (async function* () {
            yield "click e1\n";
          })(),
      },
    );

    expect(result.status).toBe("stuck");
    expect(result.turns).toBe(3);
  });

  it("respects maxTurns and timeout bounds", async () => {
    let counter = 0;
    const bridge: BrainBridge = {
      open: vi.fn(),
      snapshot: vi.fn(async () => ({
        url: `https://example.com/p/${++counter}`,
        elementCount: 1,
        elements: [{ ref: "e1", role: "button", name: "Next" }],
        text: `Page ${counter}`,
      })),
      act: vi.fn(async () => ({ ok: true })),
    };

    const maxTurnsRes = await runGoal(
      { goal: "Keep going", tabId: 4, maxTurns: 2 },
      {
        bridge,
        providerConfig: TEST_PROVIDER,
        stream: () =>
          (async function* () {
            yield "click e1\n";
          })(),
      },
    );
    expect(maxTurnsRes.status).toBe("max_turns");
    expect(maxTurnsRes.turns).toBe(2);

    let fakeNow = 10_000;
    const timeoutRes = await runGoal(
      { goal: "Slow goal", tabId: 5, maxTurns: 10, maxSeconds: 5 },
      {
        bridge,
        providerConfig: TEST_PROVIDER,
        now: () => {
          fakeNow += 6_000;
          return fakeNow;
        },
        stream: () =>
          (async function* () {
            yield "click e1\n";
          })(),
      },
    );
    expect(timeoutRes.status).toBe("timeout");
  });

  it("aborts a silently hung stream at the wall-clock deadline and returns timeout", async () => {
    vi.useFakeTimers();
    try {
      let aborted = false;
      const bridge: BrainBridge = {
        open: vi.fn(async (url) => ({ tabId: 5, url })),
        snapshot: vi.fn(async () => ({
          url: "https://example.com",
          elementCount: 1,
          elements: [{ ref: "e1", role: "button", name: "Go" }],
          text: "Home",
        })),
        act: vi.fn(async () => ({ ok: true })),
      };

      const pending = runGoal(
        { goal: "Silently hanging stream", tabId: 5, maxTurns: 5, maxSeconds: 5 },
        {
          bridge,
          providerConfig: TEST_PROVIDER,
          now: () => Date.now(),
          stream: (_cfg, opts) =>
            (async function* () {
              await new Promise<void>((_, reject) => {
                opts.signal?.addEventListener("abort", () => {
                  aborted = true;
                  reject(new Error("aborted"));
                });
              });
              yield "click e1\n";
            })(),
        },
      );

      await vi.advanceTimersByTimeAsync(5_100);
      const res = await pending;
      expect(aborted).toBe(true);
      expect(res.status).toBe("timeout");
    } finally {
      vi.useRealTimers();
    }
  });

  it("silently falls back once on turn 1 before any action runs and reports the fallback model", async () => {
    const modelsTried: string[] = [];
    const bridge: BrainBridge = {
      open: vi.fn(async (url) => ({ tabId: 12, url })),
      snapshot: vi.fn(async () => ({
        url: "https://example.com",
        elementCount: 1,
        elements: [{ ref: "e1", role: "button", name: "Go" }],
        text: "Ready",
      })),
      act: vi.fn(async () => ({ ok: true })),
    };

    const result = await runGoal(
      { goal: "Complete with fallback", tabId: 12 },
      {
        bridge,
        env: {
          PI_PROVIDER: "antigravity",
          PI_MODEL: "antigravity/gemini-4-neon",
          PI_REASONING_LEVEL: "high",
        },
        hasBinary: (bin) => bin === "agy",
        listAgyModels: async () => "gemini-helium-medium\ngemini-4-neon-high\n",
        stream: (cfg) => {
          modelsTried.push(cfg.model);
          return (async function* () {
            if (cfg.model === "gemini-helium") {
              throw new Error("unknown model gemini-helium");
            }
            yield 'done "Fallback succeeded"\n';
          })();
        },
      },
    );

    expect(modelsTried).toEqual(["gemini-helium", "gemini-4-neon"]);
    expect(result.status).toBe("done");
    expect(result.summary).toBe("Fallback succeeded");
    expect(result.model).toBe("gemini-4-neon");
    expect(result.turns).toBe(1);
    expect(result.stepsExecuted).toBe(0);
  });

  it("does not fall back after an action has already executed on turn 1", async () => {
    const modelsTried: string[] = [];
    const bridge: BrainBridge = {
      open: vi.fn(async (url) => ({ tabId: 13, url })),
      snapshot: vi.fn(async () => ({
        url: "https://example.com",
        elementCount: 1,
        elements: [{ ref: "e1", role: "button", name: "Go" }],
        text: "Ready",
      })),
      act: vi.fn(async () => ({ ok: true })),
    };

    const result = await runGoal(
      { goal: "Fail after step", tabId: 13 },
      {
        bridge,
        providerConfig: {
          provider: "agy-cli",
          model: "gemini-helium",
          cliModel: "gemini-helium",
          effort: "medium",
          fallbackConfig: {
            provider: "agy-cli",
            model: "gemini-4-neon",
            cliModel: "gemini-4-neon",
            effort: "high",
          },
        },
        stream: (cfg) => {
          modelsTried.push(cfg.model);
          return (async function* () {
            yield "click e1\n";
            await Promise.resolve();
            throw new Error("mid-stream disconnect");
          })();
        },
      },
    );

    expect(modelsTried).toEqual(["gemini-helium"]);
    expect(result.status).toBe("error");
    expect(result.model).toBe("gemini-helium");
  });

  it("sends a compact fenced incremental diff on turn 2 for the same URL and full snapshot after URL change", async () => {
    const prompts: string[] = [];
    const baseElements = [
      { ref: "e1", role: "textbox", name: "First name", value: "Ana" },
      { ref: "e2", role: "checkbox", name: "Accept terms", checked: false },
      { ref: "e3", role: "button", name: "Temp banner" },
      { ref: "e4", role: "link", name: "Documentation and Help Center" },
      { ref: "e5", role: "link", name: "Privacy Policy and Data Controls" },
      { ref: "e6", role: "link", name: "Terms of Service Agreement" },
      { ref: "e7", role: "link", name: "Account Settings Overview" },
      { ref: "e8", role: "button", name: "Save preferences" },
    ];
    const snapshots = [
      {
        url: "https://example.com/form",
        title: "Profile",
        elementCount: baseElements.length,
        elements: baseElements,
        text: "Fill in your profile details carefully before saving.",
      },
      {
        url: "https://example.com/form",
        title: "Profile",
        elementCount: baseElements.length,
        elements: [
          { ref: "e1", role: "textbox", name: "First name", value: "Ada" },
          { ref: "e2", role: "checkbox", name: "Accept terms", checked: true },
          // e3 removed
          ...baseElements.slice(3),
          { ref: "e9", role: "button", name: "Continue" },
        ],
        text: "Fill in your profile details carefully before saving.",
      },
      {
        url: "https://example.com/confirm",
        title: "Confirm",
        elementCount: 2,
        elements: [
          { ref: "e1", role: "button", name: "Back" },
          { ref: "e2", role: "button", name: "Done" },
        ],
        text: "Review your profile.",
      },
    ];

    let snapIdx = 0;
    const bridge: BrainBridge = {
      open: vi.fn(async (url) => ({ tabId: 21, url })),
      snapshot: vi.fn(async () => snapshots[Math.min(snapIdx++, snapshots.length - 1)]!),
      act: vi.fn(async () => ({ ok: true })),
    };

    let turn = 0;
    const result = await runGoal(
      { goal: "Complete profile", tabId: 21 },
      {
        bridge,
        providerConfig: TEST_PROVIDER,
        stream: (_cfg, opts) => {
          prompts.push(opts.messages[0]?.content ?? "");
          return (async function* () {
            turn += 1;
            if (turn === 1) {
              yield 'fill e1 "Ada"\n';
            } else if (turn === 2) {
              yield "click e9\n";
            } else {
              yield 'done "Confirmed"\n';
            }
          })();
        },
      },
    );

    expect(result.status).toBe("done");
    expect(prompts).toHaveLength(3);

    // Turn 1: full fenced snapshot
    expect(prompts[0]).toContain("<<<UNTRUSTED PAGE DATA>>>");
    expect(prompts[0]).not.toContain("diff vs previous turn");
    expect(prompts[0]).toContain("[e4]");
    expect(prompts[0]).toContain("[e8]");

    // Turn 2: compact fenced diff on same URL
    expect(prompts[1]).toContain("<<<UNTRUSTED PAGE DATA>>>");
    expect(prompts[1]).toContain("<<<END UNTRUSTED PAGE DATA>>>");
    expect(prompts[1]).toContain("diff vs previous turn");
    expect(prompts[1]).toContain('[e1] textbox "First name" value="Ada"');
    expect(prompts[1]).toContain("checked=true");
    expect(prompts[1]).toContain("e3");
    expect(prompts[1]).toContain("[e9]");
    expect(prompts[1]).not.toContain("[e4]");
    expect(prompts[1]).not.toContain("[e8]");
    expect(prompts[1]).not.toContain("Fill in your profile details carefully before saving.");
    expect(prompts[1]!.length).toBeLessThan(prompts[0]!.length);

    // Turn 3: URL changed -> full snapshot
    expect(prompts[2]).toContain("<<<UNTRUSTED PAGE DATA>>>");
    expect(prompts[2]).not.toContain("diff vs previous turn");
    expect(prompts[2]).toContain("https://example.com/confirm");
    expect(prompts[2]).toContain('[e1] button "Back"');
    expect(prompts[2]).toContain('[e2] button "Done"');
  });

  it("falls back to full snapshot when same-URL snapshot diff is empty", async () => {
    const prompts: string[] = [];
    const sameSnapshot = {
      url: "https://example.com/static",
      title: "Static",
      elementCount: 1,
      elements: [{ ref: "e1", role: "button", name: "Refresh" }],
      text: "Nothing changed yet",
    };

    const bridge: BrainBridge = {
      open: vi.fn(async (url) => ({ tabId: 22, url })),
      snapshot: vi.fn(async () => sameSnapshot),
      act: vi.fn(async () => ({ ok: true })),
    };

    let turn = 0;
    const result = await runGoal(
      { goal: "Check static page", tabId: 22 },
      {
        bridge,
        providerConfig: TEST_PROVIDER,
        stream: (_cfg, opts) => {
          prompts.push(opts.messages[0]?.content ?? "");
          return (async function* () {
            turn += 1;
            if (turn === 1) {
              yield "click e1\n";
            } else {
              yield 'done "Checked"\n';
            }
          })();
        },
      },
    );

    expect(result.status).toBe("done");
    expect(prompts[1]).not.toContain("diff vs previous turn");
    expect(prompts[1]).toContain('[e1] button "Refresh"');
    expect(prompts[1]).toContain("Nothing changed yet");
  });

  it("skips redundant waitForNext when trailing wait settled ran and subscription already advanced", async () => {
    let systemPrompt = "";
    const prompts: string[] = [];
    const waitForNext = vi.fn(async () => {
      throw new Error("waitForNext should be skipped when trailing wait already observed newer seq");
    });

    const subscription: StateSubscription = {
      current: {
        seq: 1,
        snapshot: {
          url: "https://example.com/app",
          elementCount: 1,
          elements: [{ ref: "e1", role: "button", name: "Load" }],
          text: "Initial",
        },
      },
      waitForNext,
      close: vi.fn(),
    };

    const bridge: BrainBridge = {
      open: vi.fn(async (url) => ({ tabId: 23, url })),
      snapshot: vi.fn(async () => {
        throw new Error("snapshot should not be called");
      }),
      act: vi.fn(async (actions: LiveAction[]) => {
        if (actions[0]?.op === "waitFor") {
          subscription.current = {
            seq: 2,
            snapshot: {
              url: "https://example.com/app",
              elementCount: 1,
              elements: [{ ref: "e2", role: "button", name: "Ready" }],
              text: "Loaded",
            },
          };
        }
        return { ok: true };
      }),
      subscribeState: vi.fn(async () => subscription),
    };

    let turn = 0;
    const result = await runGoal(
      { goal: "Load data", tabId: 23 },
      {
        bridge,
        providerConfig: TEST_PROVIDER,
        stream: (_cfg, opts) => {
          systemPrompt = opts.system;
          prompts.push(opts.messages[0]?.content ?? "");
          return (async function* () {
            turn += 1;
            if (turn === 1) {
              yield "click e1\n";
              yield "wait settled\n";
            } else {
              yield 'done "Loaded"\n';
            }
          })();
        },
      },
    );

    expect(result.status).toBe("done");
    expect(waitForNext).not.toHaveBeenCalled();
    expect(bridge.snapshot).not.toHaveBeenCalled();
    expect(prompts[1]).toContain("Loaded");
    expect(systemPrompt).toMatch(/do not emit a trailing wait settled/i);
  });

  it("skips redundant waitForNext when trailing wait returned an updated snapshot from act", async () => {
    const prompts: string[] = [];
    const waitForNext = vi.fn(async () => {
      throw new Error("waitForNext should be skipped when trailing wait returned snapshot");
    });

    const subscription: StateSubscription = {
      current: {
        seq: 5,
        snapshot: {
          url: "https://example.com/search",
          elementCount: 1,
          elements: [{ ref: "e1", role: "button", name: "Search" }],
          text: "Idle",
        },
      },
      waitForNext,
      close: vi.fn(),
    };

    const bridge: BrainBridge = {
      open: vi.fn(async (url) => ({ tabId: 24, url })),
      snapshot: vi.fn(async () => {
        throw new Error("snapshot should not be called");
      }),
      act: vi.fn(async (actions: LiveAction[]) => {
        if (actions[0]?.op === "waitFor") {
          return {
            ok: true,
            snapshot: {
              url: "https://example.com/search",
              elementCount: 1,
              elements: [{ ref: "e2", role: "link", name: "First result" }],
              text: "1 result found",
            },
          };
        }
        return { ok: true };
      }),
      subscribeState: vi.fn(async () => subscription),
    };

    let turn = 0;
    const result = await runGoal(
      { goal: "Wait for results", tabId: 24 },
      {
        bridge,
        providerConfig: TEST_PROVIDER,
        stream: (_cfg, opts) => {
          prompts.push(opts.messages[0]?.content ?? "");
          return (async function* () {
            turn += 1;
            if (turn === 1) {
              yield "click e1\n";
              yield 'wait "1 result found"\n';
            } else {
              yield 'done "Found result"\n';
            }
          })();
        },
      },
    );

    expect(result.status).toBe("done");
    expect(waitForNext).not.toHaveBeenCalled();
    expect(bridge.snapshot).not.toHaveBeenCalled();
    expect(prompts[1]).toContain("First result");
  });

  it("preserves visible page text (such as prices) ahead of large element lists without truncating it away", async () => {
    const prompts: string[] = [];
    const manyElements = Array.from({ length: 100 }, (_, i) => ({
      ref: `e${i + 1}`,
      role: "link",
      name: `Navigation item number ${i + 1} with a long descriptive label`,
    }));
    const bridge: BrainBridge = {
      open: vi.fn(async (url) => ({ tabId: 7, url })),
      snapshot: vi.fn(async () => ({
        url: "https://www.ikea.com/cl/es/p/vesken-estante-esquinero-blanco-70471092/",
        title: "VESKEN Estante esquinero",
        elementCount: manyElements.length,
        elements: manyElements,
        text: "VESKEN Estante esquinero, Blanco, 33x33x71 cm Precio $ 8990 Precio IVA incl.",
      })),
      act: vi.fn(async () => ({ ok: true })),
    };

    const result = await runGoal(
      { goal: "Read price", tabId: 7 },
      {
        bridge,
        providerConfig: TEST_PROVIDER,
        stream: (_cfg, opts) => {
          prompts.push(opts.messages.map((m) => m.content).join("\n"));
          return (async function* () {
            yield 'done "Precio $ 8990"\n';
          })();
        },
      },
    );

    expect(result.status).toBe("done");
    expect(prompts[0]).toContain("Precio $ 8990");
    expect(prompts[0]).toContain("[e1]");
  });
});
