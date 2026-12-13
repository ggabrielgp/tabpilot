import type { PageCommand, PageResult } from "./page.js";
import type { TabDriver } from "./run.js";

const LOAD_TIMEOUT_MS = 30_000;
/** How long after a click we look for a navigation it may have started. */
const SETTLE_MS = 700;
const PLAYER_SCRIPT = "/content-scripts/player.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Resolves once a newly created tab has loaded a real page. Right after
 * tabs.create the tab reports status "complete" for its initial about:blank,
 * before the requested URL starts loading.
 */
async function loadedPage(tabId: number, timeoutMs = LOAD_TIMEOUT_MS): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const tab = await browser.tabs.get(tabId);
    if (tab.status === "complete" && tab.url && tab.url !== "about:blank") return;
    await sleep(50);
  }
  throw new Error(`page did not finish loading within ${timeoutMs} ms`);
}

/** Resolves on the next "complete" status of the tab (call before triggering the load). */
function nextComplete(tabId: number, timeoutMs = LOAD_TIMEOUT_MS): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      browser.tabs.onUpdated.removeListener(listener);
      reject(new Error(`page did not finish loading within ${timeoutMs} ms`));
    }, timeoutMs);
    const listener = (id: number, info: { status?: string }) => {
      if (id !== tabId || info.status !== "complete") return;
      clearTimeout(timer);
      browser.tabs.onUpdated.removeListener(listener);
      resolve();
    };
    browser.tabs.onUpdated.addListener(listener);
  });
}

async function loaded(tabId: number): Promise<void> {
  const pending = nextComplete(tabId);
  pending.catch(() => {});
  const tab = await browser.tabs.get(tabId);
  if (tab.status === "complete") return;
  await pending;
}

export const firefoxDriver: TabDriver = {
  async hasHostAccess(domain) {
    return browser.permissions.contains({ origins: [`*://${domain}/*`, `*://*.${domain}/*`] });
  },

  async open(url) {
    const tab = await browser.tabs.create({ url, active: false });
    try {
      await loadedPage(tab.id!);
    } catch (error) {
      await browser.tabs.remove(tab.id!).catch(() => {});
      throw error;
    }
    return tab.id!;
  },

  async navigate(tabId, url) {
    const done = nextComplete(tabId);
    await browser.tabs.update(tabId, { url });
    await done;
  },

  async currentUrl(tabId) {
    return (await browser.tabs.get(tabId)).url;
  },

  async exec(tabId, command: PageCommand, domain: string): Promise<PageResult> {
    // The page may be replaced while a command runs (a late navigation):
    // reinject and retry on the new page until the deadline. A click whose
    // message was delivered may already have run, so it is never repeated.
    const deadline = Date.now() + LOAD_TIMEOUT_MS;
    let lastError: unknown;
    while (Date.now() < deadline) {
      let delivered = false;
      try {
        await loaded(tabId);
        await browser.scripting.executeScript({ target: { tabId }, files: [PLAYER_SCRIPT] });
        delivered = true;
        const result = (await browser.tabs.sendMessage(tabId, { type: "tabpilot:page", command, domain })) as PageResult | undefined;
        if (result) return result;
        lastError = new Error("the page did not answer");
      } catch (error) {
        lastError = error;
        if (/No tab with id|Invalid tab ID/i.test(String(error))) throw new Error("the run tab was closed");
        if (/Receiving end does not exist|Could not establish connection/i.test(String(error))) delivered = false;
      }
      if (delivered && command.kind === "click") {
        throw new Error(`the page changed while clicking; not retrying: ${(lastError as Error)?.message ?? "no answer"}`);
      }
      await sleep(250);
    }
    throw new Error(`could not run the step in the page: ${(lastError as Error)?.message ?? "timeout"}`);
  },

  async settle(tabId) {
    // A click may start a navigation asynchronously (form submit, JS redirect).
    const started = await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        browser.tabs.onUpdated.removeListener(listener);
        resolve(false);
      }, SETTLE_MS);
      const listener = (id: number, info: { status?: string }) => {
        if (id !== tabId || info.status !== "loading") return;
        clearTimeout(timer);
        browser.tabs.onUpdated.removeListener(listener);
        resolve(true);
      };
      browser.tabs.onUpdated.addListener(listener);
    });
    if (started) await loaded(tabId);
  },

  async close(tabId) {
    await browser.tabs.remove(tabId);
  },
};
