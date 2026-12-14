import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  createRegExeClient,
  installHost,
  parseInstallArgs,
  supportedBrowsers,
  uninstallHost,
  type BrowserTarget,
  type InstallFs,
  type RegistryClient,
  type RegRunner,
} from "../src/install.js";

const EXT_ID = "abcdefghijklmnopabcdefghijklmnop";

/** In-memory filesystem so Windows/macOS/Linux layouts are testable on any host. */
function memoryFs(sep: "/" | "\\", seed: Record<string, string> = {}) {
  const files = new Map<string, { data: string; mode?: number }>(
    Object.entries(seed).map(([file, data]) => [file, { data }]),
  );
  const dirs = new Set<string>();
  const missing = (file: string) => Object.assign(new Error(`ENOENT: ${file}`), { code: "ENOENT" });
  const fs: InstallFs = {
    async mkdir(dir) {
      dirs.add(dir);
    },
    async copyFile(source, destination) {
      const file = files.get(source);
      if (!file) throw missing(source);
      files.set(destination, { data: file.data });
    },
    async writeFile(file, data) {
      files.set(file, { data, mode: files.get(file)?.mode });
    },
    async chmod(file, mode) {
      const entry = files.get(file);
      if (!entry) throw missing(file);
      entry.mode = mode;
    },
    async remove(file) {
      return files.delete(file);
    },
    async exists(file) {
      return files.has(file);
    },
    async removeDirIfEmpty(dir) {
      if (![...files.keys()].some((file) => file.startsWith(dir + sep))) dirs.delete(dir);
    },
  };
  return { fs, files, dirs, text: (file: string) => files.get(file)?.data };
}

function fakeRegistry(seed: Record<string, string> = {}) {
  const values = new Map(Object.entries(seed));
  const calls: string[] = [];
  const registry: RegistryClient = {
    async getDefault(key) {
      return values.get(key);
    },
    async setDefault(key, value) {
      calls.push(`set ${key}`);
      values.set(key, value);
    },
    async deleteKey(key) {
      calls.push(`delete ${key}`);
      values.delete(key);
    },
  };
  return { registry, values, calls };
}

// --- Windows ---------------------------------------------------------------

const WIN_HOME = "C:\\Users\\Ana";
const WIN_DATA = "C:\\Users\\Ana\\AppData\\Local\\tabpilot";
const WIN_HOST_SRC = "C:\\build\\tabpilot-host.mjs";
const WIN_NODE = "C:\\Program Files\\nodejs\\node.exe";
const WIN_ENV = { LOCALAPPDATA: "C:\\Users\\Ana\\AppData\\Local" };
const WIN_LIB = `${WIN_DATA}\\lib\\tabpilot-host.mjs`;
const WIN_LAUNCHER = `${WIN_DATA}\\bin\\tabpilot-host.cmd`;

function winSetup(seed: Record<string, string> = {}) {
  const mem = memoryFs("\\", { [WIN_HOST_SRC]: "// host bundle v1\n", ...seed });
  const reg = fakeRegistry();
  const base = { platform: "win32" as const, env: WIN_ENV, home: WIN_HOME, fs: mem.fs, registry: reg.registry };
  return { mem, reg, base };
}

describe("installHost on Windows", () => {
  it("copies the host, writes a quoted .cmd launcher, the manifest, and registers the Firefox key", async () => {
    const { mem, reg, base } = winSetup();
    const result = await installHost({ ...base, nodePath: WIN_NODE, hostScript: WIN_HOST_SRC });

    const manifest = `${WIN_DATA}\\manifests\\firefox.json`;
    expect(result).toEqual({
      manifest,
      launcher: WIN_LAUNCHER,
      hostScript: WIN_LIB,
      registryKey: "HKCU\\Software\\Mozilla\\NativeMessagingHosts\\tabpilot",
    });
    expect(mem.text(WIN_LIB)).toBe("// host bundle v1\n");
    expect(mem.text(WIN_LAUNCHER)).toBe(`@echo off\r\n"${WIN_NODE}" "${WIN_LIB}" %*\r\n`);
    expect(mem.files.get(WIN_LAUNCHER)?.mode).toBeUndefined();
    expect(JSON.parse(mem.text(manifest)!)).toEqual({
      name: "tabpilot",
      description: "TabPilot native messaging host",
      path: WIN_LAUNCHER,
      type: "stdio",
      allowed_extensions: ["tabpilot@tabpilot.local"],
    });
    expect([...reg.values]).toEqual([["Software\\Mozilla\\NativeMessagingHosts\\tabpilot", manifest]]);
  });

  it.each<[BrowserTarget, string, string]>([
    ["chrome", "Software\\Google\\Chrome\\NativeMessagingHosts\\tabpilot", "chrome.json"],
    ["chromium", "Software\\Chromium\\NativeMessagingHosts\\tabpilot", "chromium.json"],
    ["edge", "Software\\Microsoft\\Edge\\NativeMessagingHosts\\tabpilot", "edge.json"],
    ["brave", "Software\\Google\\Chrome\\NativeMessagingHosts\\tabpilot", "chrome.json"],
    ["opera", "Software\\Google\\Chrome\\NativeMessagingHosts\\tabpilot", "chrome.json"],
    ["vivaldi", "Software\\Google\\Chrome\\NativeMessagingHosts\\tabpilot", "chrome.json"],
  ])("registers %s under HKCU with allowed_origins", async (browser, key, manifestFile) => {
    const { mem, reg, base } = winSetup();
    const result = await installHost({
      ...base,
      nodePath: WIN_NODE,
      hostScript: WIN_HOST_SRC,
      browser,
      extensionId: EXT_ID,
    });

    const manifest = `${WIN_DATA}\\manifests\\${manifestFile}`;
    expect(result.manifest).toBe(manifest);
    expect(result.registryKey).toBe(`HKCU\\${key}`);
    expect([...reg.values]).toEqual([[key, manifest]]);
    const parsed = JSON.parse(mem.text(manifest)!);
    expect(parsed.path).toBe(WIN_LAUNCHER);
    expect(parsed.allowed_origins).toEqual([`chrome-extension://${EXT_ID}/`]);
    expect(parsed.allowed_extensions).toBeUndefined();
  });

  it("accepts absolute Windows paths with backslashes, drive letters and spaces", async () => {
    const { base } = winSetup({ "D:\\My Tools\\host.mjs": "x" });
    await expect(
      installHost({ ...base, nodePath: "D:\\Tools (x86)\\node\\node.exe", hostScript: "D:\\My Tools\\host.mjs" }),
    ).resolves.toBeDefined();
  });

  it.each([
    ['C:\\bad"dir\\node.exe', "double quote"],
    ["C:\\%PATH%\\node.exe", "percent"],
    ["C:\\bad!dir\\node.exe", "exclamation"],
    ["C:\\bad\ndir\\node.exe", "newline"],
    ["C:\\bad\rdir\\node.exe", "carriage return"],
    ["node.exe", "relative path"],
  ])("refuses a Node path with %s that would break the .cmd launcher (%s)", async (nodePath) => {
    const { mem, reg, base } = winSetup();
    await expect(installHost({ ...base, nodePath, hostScript: WIN_HOST_SRC })).rejects.toThrow(
      /unsupported character|absolute/,
    );
    expect([...mem.files.keys()]).toEqual([WIN_HOST_SRC]);
    expect(reg.calls).toEqual([]);
  });

  it("refuses a data directory containing cmd metacharacters", async () => {
    const { base } = winSetup();
    await expect(
      installHost({ ...base, env: { LOCALAPPDATA: "C:\\100%\\Local" }, nodePath: WIN_NODE, hostScript: WIN_HOST_SRC }),
    ).rejects.toThrow("unsupported character");
  });

  it("requires LOCALAPPDATA to be set and absolute", async () => {
    const { base } = winSetup();
    await expect(installHost({ ...base, env: {}, nodePath: WIN_NODE, hostScript: WIN_HOST_SRC })).rejects.toThrow(
      "LOCALAPPDATA is not set",
    );
    await expect(
      installHost({ ...base, env: { LOCALAPPDATA: "relative" }, nodePath: WIN_NODE, hostScript: WIN_HOST_SRC }),
    ).rejects.toThrow(/LOCALAPPDATA must be an absolute path/);
  });

  it("rejects Arc on Windows and keeps validating extensionId", async () => {
    const { reg, base } = winSetup();
    await expect(
      installHost({ ...base, nodePath: WIN_NODE, hostScript: WIN_HOST_SRC, browser: "arc", extensionId: EXT_ID }),
    ).rejects.toThrow(/arc.*macOS/);
    await expect(
      installHost({ ...base, nodePath: WIN_NODE, hostScript: WIN_HOST_SRC, browser: "chrome" }),
    ).rejects.toThrow(/extensionId/);
    await expect(
      installHost({ ...base, nodePath: WIN_NODE, hostScript: WIN_HOST_SRC, extensionId: EXT_ID }),
    ).rejects.toThrow(/extensionId/);
    expect(reg.calls).toEqual([]);
  });

  it("overwrites a previous install", async () => {
    const { mem, base } = winSetup();
    await installHost({ ...base, nodePath: WIN_NODE, hostScript: WIN_HOST_SRC });
    mem.files.set(WIN_HOST_SRC, { data: "// host bundle v2\n" });
    await installHost({ ...base, nodePath: WIN_NODE, hostScript: WIN_HOST_SRC });
    expect(mem.text(WIN_LIB)).toBe("// host bundle v2\n");
  });
});

describe("uninstallHost on Windows", () => {
  const FIREFOX_KEY = "Software\\Mozilla\\NativeMessagingHosts\\tabpilot";
  const CHROME_KEY = "Software\\Google\\Chrome\\NativeMessagingHosts\\tabpilot";

  it("removes exactly what install wrote and keeps the rest of the data dir", async () => {
    const recipe = `${WIN_DATA}\\recipes\\keep.json`;
    const { mem, reg, base } = winSetup({ [recipe]: "{}" });
    await installHost({ ...base, nodePath: WIN_NODE, hostScript: WIN_HOST_SRC });

    const result = await uninstallHost(base);

    expect(result.removed.sort()).toEqual(
      [
        `HKCU\\${FIREFOX_KEY}`,
        `${WIN_DATA}\\manifests\\firefox.json`,
        WIN_LAUNCHER,
        WIN_LIB,
      ].sort(),
    );
    expect(result.kept).toEqual([]);
    expect([...mem.files.keys()].sort()).toEqual([recipe, WIN_HOST_SRC].sort());
    expect(reg.values.size).toBe(0);
    expect([...mem.dirs].filter((dir) => /\\(lib|bin|manifests)$/.test(dir))).toEqual([]);
  });

  it("keeps the shared launcher and host while another browser is still installed", async () => {
    const { mem, reg, base } = winSetup();
    await installHost({ ...base, nodePath: WIN_NODE, hostScript: WIN_HOST_SRC });
    await installHost({ ...base, nodePath: WIN_NODE, hostScript: WIN_HOST_SRC, browser: "chrome", extensionId: EXT_ID });

    const first = await uninstallHost(base);
    expect(first.removed.sort()).toEqual([`HKCU\\${FIREFOX_KEY}`, `${WIN_DATA}\\manifests\\firefox.json`].sort());
    expect(first.kept).toHaveLength(1);
    expect(first.kept[0]).toContain("chrome");
    expect(mem.files.has(WIN_LAUNCHER)).toBe(true);
    expect(mem.files.has(WIN_LIB)).toBe(true);
    expect(reg.values.has(CHROME_KEY)).toBe(true);

    const second = await uninstallHost({ ...base, browser: "chrome" });
    expect(second.removed).toContain(WIN_LAUNCHER);
    expect(second.removed).toContain(WIN_LIB);
    expect([...mem.files.keys()]).toEqual([WIN_HOST_SRC]);
    expect(reg.values.size).toBe(0);
  });

  it("does not delete a registry key that points at somebody else's manifest", async () => {
    const { mem, reg, base } = winSetup();
    reg.values.set(FIREFOX_KEY, "C:\\other\\tabpilot.json");
    await installHost({ ...base, nodePath: WIN_NODE, hostScript: WIN_HOST_SRC });
    reg.values.set(FIREFOX_KEY, "C:\\other\\tabpilot.json");

    const result = await uninstallHost(base);

    expect(reg.values.get(FIREFOX_KEY)).toBe("C:\\other\\tabpilot.json");
    expect(reg.calls.filter((call) => call.startsWith("delete"))).toEqual([]);
    expect(result.kept.join("\n")).toContain("C:\\other\\tabpilot.json");
    expect(mem.files.has(`${WIN_DATA}\\manifests\\firefox.json`)).toBe(false);
  });

  it("is a clean no-op when nothing is installed", async () => {
    const { mem, reg, base } = winSetup();
    await expect(uninstallHost(base)).resolves.toEqual({ removed: [], kept: [] });
    expect([...mem.files.keys()]).toEqual([WIN_HOST_SRC]);
    expect(reg.calls).toEqual([]);
  });
});

describe("reg.exe registry client", () => {
  function recorder(results: Array<{ code: number; stdout?: string; stderr?: string }>) {
    const calls: Array<{ file: string; args: string[] }> = [];
    const run: RegRunner = async (file, args) => {
      calls.push({ file, args });
      const next = results.shift() ?? { code: 0 };
      return { code: next.code, stdout: next.stdout ?? "", stderr: next.stderr ?? "" };
    };
    return { calls, run };
  }
  const env = { SystemRoot: "C:\\Windows" };
  const reg = "C:\\Windows\\System32\\reg.exe";

  it("sets the default value with an argument array (no shell, no PATH lookup)", async () => {
    const { calls, run } = recorder([{ code: 0 }]);
    await createRegExeClient({ env, run }).setDefault("Software\\X\\tabpilot", "C:\\Users\\A B\\m.json");
    expect(calls).toEqual([
      {
        file: reg,
        args: ["add", "HKCU\\Software\\X\\tabpilot", "/ve", "/t", "REG_SZ", "/d", "C:\\Users\\A B\\m.json", "/f"],
      },
    ]);
  });

  it("reports a failing reg add", async () => {
    const { run } = recorder([{ code: 1, stderr: "ERROR: Access is denied.\r\n" }]);
    await expect(createRegExeClient({ env, run }).setDefault("Software\\X", "v")).rejects.toThrow(/Access is denied/);
  });

  it("reads the default value from reg query output", async () => {
    const stdout = "\r\nHKEY_CURRENT_USER\\Software\\X\\tabpilot\r\n    (Default)    REG_SZ    C:\\Users\\A B\\m.json\r\n\r\n";
    const { calls, run } = recorder([{ code: 0, stdout }]);
    await expect(createRegExeClient({ env, run }).getDefault("Software\\X\\tabpilot")).resolves.toBe(
      "C:\\Users\\A B\\m.json",
    );
    expect(calls[0]).toEqual({ file: reg, args: ["query", "HKCU\\Software\\X\\tabpilot", "/ve"] });
  });

  it("treats a missing key as absent", async () => {
    const missing = recorder([{ code: 1, stderr: "ERROR: The system was unable to find the specified registry key" }]);
    await expect(createRegExeClient({ env, run: missing.run }).getDefault("Software\\X")).resolves.toBeUndefined();
  });

  it("deletes only an existing key", async () => {
    const absent = recorder([{ code: 1 }]);
    await createRegExeClient({ env, run: absent.run }).deleteKey("Software\\X\\tabpilot");
    expect(absent.calls.map((call) => call.args[0])).toEqual(["query"]);

    const present = recorder([{ code: 0 }, { code: 0 }]);
    await createRegExeClient({ env, run: present.run }).deleteKey("Software\\X\\tabpilot");
    expect(present.calls[1]).toEqual({ file: reg, args: ["delete", "HKCU\\Software\\X\\tabpilot", "/f"] });
  });
});

// --- macOS -----------------------------------------------------------------

describe("macOS", () => {
  const HOME = "/Users/ana";
  const SRC = "/build/tabpilot-host.mjs";
  const LIB = `${HOME}/.local/share/tabpilot/lib/tabpilot-host.mjs`;
  const LAUNCHER = `${HOME}/.local/share/tabpilot/bin/tabpilot-host`;
  const APP_SUPPORT = `${HOME}/Library/Application Support`;
  const setup = () => {
    const mem = memoryFs("/", { [SRC]: "// host bundle v1\n" });
    return { mem, base: { platform: "darwin" as const, env: { HOME }, fs: mem.fs } };
  };

  it("installs the Firefox manifest under Mozilla/NativeMessagingHosts with a /bin/sh launcher", async () => {
    const { mem, base } = setup();
    const result = await installHost({ ...base, nodePath: "/usr/local/bin/node", hostScript: SRC });

    const manifest = `${APP_SUPPORT}/Mozilla/NativeMessagingHosts/tabpilot.json`;
    expect(result).toEqual({ manifest, launcher: LAUNCHER, hostScript: LIB });
    expect(mem.text(LIB)).toBe("// host bundle v1\n");
    expect(mem.text(LAUNCHER)).toBe(`#!/bin/sh\nexec "/usr/local/bin/node" "${LIB}" "$@"\n`);
    expect(mem.files.get(LAUNCHER)?.mode).toBe(0o755);
    expect(JSON.parse(mem.text(manifest)!)).toEqual({
      name: "tabpilot",
      description: "TabPilot native messaging host",
      path: LAUNCHER,
      type: "stdio",
      allowed_extensions: ["tabpilot@tabpilot.local"],
    });
  });

  it.each<[BrowserTarget, string]>([
    ["chrome", "Google/Chrome"],
    ["chromium", "Chromium"],
    ["edge", "Microsoft Edge"],
    ["brave", "BraveSoftware/Brave-Browser"],
    ["opera", "com.operasoftware.Opera"],
    ["vivaldi", "Vivaldi"],
    ["arc", "Arc/User Data"],
  ])("installs the %s manifest with allowed_origins under its own user data dir", async (browser, dir) => {
    const { mem, base } = setup();
    const result = await installHost({ ...base, nodePath: "/n", hostScript: SRC, browser, extensionId: EXT_ID });

    const manifest = `${APP_SUPPORT}/${dir}/NativeMessagingHosts/tabpilot.json`;
    expect(result.manifest).toBe(manifest);
    expect(JSON.parse(mem.text(manifest)!).allowed_origins).toEqual([`chrome-extension://${EXT_ID}/`]);
  });

  it("honours XDG_DATA_HOME for the shared data dir, matching the server's data home", async () => {
    const { mem, base } = setup();
    const result = await installHost({
      ...base,
      env: { HOME, XDG_DATA_HOME: "/data" },
      nodePath: "/n",
      hostScript: SRC,
    });
    expect(result.hostScript).toBe("/data/tabpilot/lib/tabpilot-host.mjs");
    expect(mem.text(result.launcher)).toContain('"/data/tabpilot/lib/tabpilot-host.mjs"');
  });

  it("uninstalls only the selected browser until the last one is gone", async () => {
    const { mem, base } = setup();
    await installHost({ ...base, nodePath: "/n", hostScript: SRC });
    await installHost({ ...base, nodePath: "/n", hostScript: SRC, browser: "arc", extensionId: EXT_ID });

    const first = await uninstallHost({ ...base, browser: "arc" });
    expect(first.removed).toEqual([`${APP_SUPPORT}/Arc/User Data/NativeMessagingHosts/tabpilot.json`]);
    expect(first.kept).toHaveLength(1);
    expect(mem.files.has(LAUNCHER)).toBe(true);

    const second = await uninstallHost(base);
    expect(second.removed.sort()).toEqual(
      [`${APP_SUPPORT}/Mozilla/NativeMessagingHosts/tabpilot.json`, LAUNCHER, LIB].sort(),
    );
    expect([...mem.files.keys()]).toEqual([SRC]);
  });
});

// --- Linux (and shared validation) -----------------------------------------

describe("installHost on Linux", () => {
  const HOME = "/home/ana";
  const SRC = "/build/tabpilot-host.mjs";
  const LIB = `${HOME}/.local/share/tabpilot/lib/tabpilot-host.mjs`;
  const LAUNCHER = `${HOME}/.local/share/tabpilot/bin/tabpilot-host`;
  const setup = () => {
    const mem = memoryFs("/", { [SRC]: "// host bundle v1\n" });
    return { mem, base: { platform: "linux" as const, env: { HOME }, fs: mem.fs } };
  };

  it("copies the host, writes an executable launcher and the Firefox manifest", async () => {
    const { mem, base } = setup();
    const result = await installHost({ ...base, nodePath: "/opt/node/bin/node", hostScript: SRC });

    const manifest = `${HOME}/.mozilla/native-messaging-hosts/tabpilot.json`;
    expect(result).toEqual({ manifest, launcher: LAUNCHER, hostScript: LIB });
    expect(mem.text(LIB)).toBe("// host bundle v1\n");
    expect(mem.text(LAUNCHER)).toBe(`#!/bin/sh\nexec "/opt/node/bin/node" "${LIB}" "$@"\n`);
    expect(mem.files.get(LAUNCHER)?.mode).toBe(0o755);
    expect(JSON.parse(mem.text(manifest)!)).toEqual({
      name: "tabpilot",
      description: "TabPilot native messaging host",
      path: LAUNCHER,
      type: "stdio",
      allowed_extensions: ["tabpilot@tabpilot.local"],
    });
  });

  it("honours XDG_DATA_HOME and overwrites a previous install", async () => {
    const { mem, base } = setup();
    const env = { HOME, XDG_DATA_HOME: "/data" };
    await installHost({ ...base, env, nodePath: "/n", hostScript: SRC });
    mem.files.set(SRC, { data: "// host bundle v2\n" });
    const { hostScript: lib } = await installHost({ ...base, env, nodePath: "/n", hostScript: SRC });
    expect(lib).toBe("/data/tabpilot/lib/tabpilot-host.mjs");
    expect(mem.text(lib)).toBe("// host bundle v2\n");
  });

  it("takes the home directory from the injected `home` option", async () => {
    const { base } = setup();
    const result = await installHost({ ...base, env: {}, home: "/home/bo", nodePath: "/n", hostScript: SRC });
    expect(result.manifest).toBe("/home/bo/.mozilla/native-messaging-hosts/tabpilot.json");
  });

  it("requires HOME", async () => {
    const { base } = setup();
    await expect(installHost({ ...base, env: {}, nodePath: "/n", hostScript: SRC })).rejects.toThrow("HOME is not set");
  });

  it.each(['/bad"path/node', "/bad$path/node", "/bad`path/node", "/bad\\path/node", "/bad\npath/node"])(
    "refuses %j, which would break the shell launcher",
    async (nodePath) => {
      const { mem, base } = setup();
      await expect(installHost({ ...base, nodePath, hostScript: SRC })).rejects.toThrow("unsupported character");
      expect([...mem.files.keys()]).toEqual([SRC]);
    },
  );

  it("does not accept Windows-style paths on Linux", async () => {
    const { base } = setup();
    await expect(installHost({ ...base, nodePath: "C:\\node\\node.exe", hostScript: SRC })).rejects.toThrow();
  });

  it.each<[BrowserTarget, string]>([
    ["chrome", ".config/google-chrome/NativeMessagingHosts/tabpilot.json"],
    ["chromium", ".config/chromium/NativeMessagingHosts/tabpilot.json"],
    ["brave", ".config/BraveSoftware/Brave-Browser/NativeMessagingHosts/tabpilot.json"],
    ["edge", ".config/microsoft-edge/NativeMessagingHosts/tabpilot.json"],
    ["opera", ".config/opera/NativeMessagingHosts/tabpilot.json"],
    ["vivaldi", ".config/vivaldi/NativeMessagingHosts/tabpilot.json"],
  ])("installs Chromium-family manifest with allowed_origins for %s", async (browser, relativeManifest) => {
    const { mem, base } = setup();
    const result = await installHost({ ...base, nodePath: "/opt/node/bin/node", hostScript: SRC, browser, extensionId: EXT_ID });

    const manifest = `${HOME}/${relativeManifest}`;
    expect(result).toEqual({ manifest, launcher: LAUNCHER, hostScript: LIB });
    const parsed = JSON.parse(mem.text(manifest)!);
    expect(parsed).toEqual({
      name: "tabpilot",
      description: "TabPilot native messaging host",
      path: LAUNCHER,
      type: "stdio",
      allowed_origins: [`chrome-extension://${EXT_ID}/`],
    });
    expect(parsed.allowed_extensions).toBeUndefined();
  });

  it("honours XDG_CONFIG_HOME for Chromium-family manifests", async () => {
    const { base } = setup();
    const result = await installHost({
      ...base,
      env: { HOME, XDG_CONFIG_HOME: "/cfg" },
      nodePath: "/n",
      hostScript: SRC,
      browser: "vivaldi",
      extensionId: EXT_ID,
    });
    expect(result.manifest).toBe("/cfg/vivaldi/NativeMessagingHosts/tabpilot.json");
  });

  it("rejects Arc on Linux", async () => {
    const { base } = setup();
    await expect(
      installHost({ ...base, nodePath: "/n", hostScript: SRC, browser: "arc", extensionId: EXT_ID }),
    ).rejects.toThrow(/arc.*macOS/);
    expect(supportedBrowsers("linux")).not.toContain("arc");
    expect(supportedBrowsers("win32")).not.toContain("arc");
    expect(supportedBrowsers("darwin")).toContain("arc");
  });

  it("validates extensionId for Chromium targets and rejects unknown browsers", async () => {
    const { base } = setup();
    await expect(installHost({ ...base, nodePath: "/n", hostScript: SRC, browser: "chrome" })).rejects.toThrow(
      /extensionId/i,
    );

    for (const badId of ["", "short", "ABCDEFGHIJKLMNOPABCDEFGHIJKLMNOP", "qbcdefghijklmnopabcdefghijklmnop", "a".repeat(33)]) {
      await expect(
        installHost({ ...base, nodePath: "/n", hostScript: SRC, browser: "chromium", extensionId: badId }),
      ).rejects.toThrow(/extensionId/i);
    }

    await expect(
      installHost({ ...base, nodePath: "/n", hostScript: SRC, browser: "safari" as BrowserTarget }),
    ).rejects.toThrow(/browser/i);
  });

  it("rejects extensionId when targeting firefox instead of silently ignoring it", async () => {
    const { base } = setup();
    await expect(
      installHost({ ...base, nodePath: "/n", hostScript: SRC, browser: "firefox", extensionId: EXT_ID }),
    ).rejects.toThrow(/extensionId/i);
    await expect(
      installHost({ ...base, nodePath: "/n", hostScript: SRC, extensionId: "invalid_id" }),
    ).rejects.toThrow(/extensionId/i);
  });

  it("rejects path and shell injection payloads in Chromium extensionId", async () => {
    const { base } = setup();
    for (const badId of ["../../../etc/passwd", 'a";rm -rf /', "abcd\nefgh"]) {
      await expect(
        installHost({ ...base, nodePath: "/n", hostScript: SRC, browser: "chrome", extensionId: badId }),
      ).rejects.toThrow(/extensionId/i);
    }
  });

  it("uninstalls the manifest, launcher and host copy but not the data dir contents", async () => {
    const recipe = `${HOME}/.local/share/tabpilot/recipes/keep.json`;
    const { mem, base } = setup();
    mem.files.set(recipe, { data: "{}" });
    await installHost({ ...base, nodePath: "/n", hostScript: SRC });

    const result = await uninstallHost(base);

    expect(result.removed.sort()).toEqual(
      [`${HOME}/.mozilla/native-messaging-hosts/tabpilot.json`, LAUNCHER, LIB].sort(),
    );
    expect(result.kept).toEqual([]);
    expect([...mem.files.keys()].sort()).toEqual([recipe, SRC].sort());
    expect(await uninstallHost(base)).toEqual({ removed: [], kept: [] });
  });

  it("keeps the shared launcher while another Linux browser is still installed", async () => {
    const { mem, base } = setup();
    await installHost({ ...base, nodePath: "/n", hostScript: SRC, browser: "opera", extensionId: EXT_ID });
    await installHost({ ...base, nodePath: "/n", hostScript: SRC, browser: "vivaldi", extensionId: EXT_ID });

    const result = await uninstallHost({ ...base, browser: "opera" });

    expect(result.removed).toEqual([`${HOME}/.config/opera/NativeMessagingHosts/tabpilot.json`]);
    expect(mem.files.has(LAUNCHER)).toBe(true);
    expect(mem.files.has(`${HOME}/.config/vivaldi/NativeMessagingHosts/tabpilot.json`)).toBe(true);
  });
});

describe("parseInstallArgs", () => {
  it("parses CLI flags for install-main cleanly", () => {
    expect(parseInstallArgs([])).toEqual({ browser: "firefox", extensionId: undefined, uninstall: false, help: false });
    expect(parseInstallArgs(["--browser", "chrome", "--extension-id", EXT_ID])).toEqual({
      browser: "chrome",
      extensionId: EXT_ID,
      uninstall: false,
      help: false,
    });
    expect(parseInstallArgs([`--browser=brave`, `--extension-id=${EXT_ID}`])).toEqual({
      browser: "brave",
      extensionId: EXT_ID,
      uninstall: false,
      help: false,
    });
    expect(parseInstallArgs(["--help"])).toEqual({ browser: "firefox", extensionId: undefined, uninstall: false, help: true });
    expect(parseInstallArgs(["--browser=opera"]).browser).toBe("opera");
    expect(parseInstallArgs(["--browser", "vivaldi"]).browser).toBe("vivaldi");
    expect(parseInstallArgs(["--browser", "arc"]).browser).toBe("arc");
    expect(() => parseInstallArgs(["--browser"])).toThrow(/--browser/);
    expect(() => parseInstallArgs(["--extension-id"])).toThrow(/--extension-id/);
    expect(() => parseInstallArgs(["--browser", "safari"])).toThrow(/browser/i);
    expect(() => parseInstallArgs(["--unknown"])).toThrow(/unknown/i);
  });

  it("parses --uninstall with an optional --browser and refuses --extension-id with it", () => {
    expect(parseInstallArgs(["--uninstall"])).toEqual({
      browser: "firefox",
      extensionId: undefined,
      uninstall: true,
      help: false,
    });
    expect(parseInstallArgs(["--uninstall", "--browser", "edge"])).toMatchObject({ browser: "edge", uninstall: true });
    expect(() => parseInstallArgs(["--uninstall", "--extension-id", EXT_ID])).toThrow(/--uninstall/);
  });
});

// --- Real filesystem smoke test on the host OS (registry stays fake) --------

describe("installHost with the real filesystem", () => {
  let root: string;
  let hostScript: string;
  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "rmcp-home-"));
    hostScript = path.join(root, "built-host.mjs");
    await writeFile(hostScript, "// host bundle v1\n");
  });
  afterEach(() => rm(root, { recursive: true, force: true }));

  it("installs and uninstalls on the current platform", async () => {
    const reg = fakeRegistry();
    const base = {
      env: process.platform === "win32" ? { LOCALAPPDATA: root } : { HOME: root },
      registry: reg.registry,
    };
    const nodePath = process.execPath;

    const result = await installHost({ ...base, nodePath, hostScript });

    expect(await readFile(result.hostScript, "utf8")).toBe("// host bundle v1\n");
    const launcher = await readFile(result.launcher, "utf8");
    expect(launcher).toContain(`"${nodePath}" "${result.hostScript}"`);
    expect(JSON.parse(await readFile(result.manifest, "utf8")).path).toBe(result.launcher);
    if (process.platform !== "win32") expect((await stat(result.launcher)).mode & 0o777).toBe(0o755);
    expect(reg.values.size).toBe(process.platform === "win32" ? 1 : 0);

    const removed = await uninstallHost(base);
    expect(removed.removed).toContain(result.manifest);
    for (const file of [result.manifest, result.launcher, result.hostScript]) {
      await expect(stat(file)).rejects.toMatchObject({ code: "ENOENT" });
    }
    expect(reg.values.size).toBe(0);
  });
});
