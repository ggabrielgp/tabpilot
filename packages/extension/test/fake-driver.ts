import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import type { TabDriver } from "../lib/run.js";
import { runPageCommand, type PageCommand } from "../lib/page.js";

export const fixtureHtml = (name: string) => readFileSync(new URL(`./fixtures/${name}.html`, import.meta.url), "utf8");

/**
 * In-memory TabDriver: each URL is served by `site(url)`; `onLoad` lets a page
 * script simulate navigations (e.g. a form submit loading another URL).
 */
export function fakeDriver(options: {
  site: (url: URL) => string;
  onLoad?: (doc: Document, url: URL, navigate: (url: string) => void) => void;
  access?: boolean;
}) {
  const tabs = new Map<number, { url: string; doc: Document }>();
  const log: string[] = [];
  let next = 1;

  const load = (tabId: number, url: string) => {
    const dom = new JSDOM(options.site(new URL(url)), { url });
    const tab = { url, doc: dom.window.document };
    tabs.set(tabId, tab);
    options.onLoad?.(tab.doc, new URL(url), (to) => load(tabId, new URL(to, url).href));
  };

  const driver: TabDriver = {
    async hasHostAccess(domain) {
      log.push(`access ${domain}`);
      return options.access ?? true;
    },
    async open(url) {
      const id = next++;
      log.push(`open ${url}`);
      load(id, url);
      return id;
    },
    async navigate(tabId, url) {
      log.push(`navigate ${url}`);
      load(tabId, url);
    },
    async currentUrl(tabId) {
      return tabs.get(tabId)!.url;
    },
    async exec(tabId, command: PageCommand, domain) {
      log.push(`exec ${command.kind}`);
      return runPageCommand(tabs.get(tabId)!.doc, command, { timeoutMs: 100, pollMs: 10, domain });
    },
    async settle() {},
    async close(tabId) {
      log.push(`close ${tabId}`);
      tabs.delete(tabId);
    },
  };
  return { driver, log, tabs };
}
