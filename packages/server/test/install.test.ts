import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { installHost, parseInstallArgs, type BrowserTarget } from "../src/install.js";

let home: string;
let hostScript: string;
beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), "rmcp-home-"));
  hostScript = path.join(home, "built-host.mjs");
  await writeFile(hostScript, "// host bundle v1\n");
});
afterEach(() => rm(home, { recursive: true, force: true }));

describe("installHost", () => {
  it("copies the host, writes an executable launcher and the Firefox manifest", async () => {
    const result = await installHost({ env: { HOME: home }, nodePath: "/opt/node/bin/node", hostScript });

    const lib = path.join(home, ".local/share/tabpilot/lib/tabpilot-host.mjs");
    const launcher = path.join(home, ".local/share/tabpilot/bin/tabpilot-host");
    const manifest = path.join(home, ".mozilla/native-messaging-hosts/tabpilot.json");
    expect(result).toEqual({ manifest, launcher, hostScript: lib });

    expect(await readFile(lib, "utf8")).toBe("// host bundle v1\n");
    expect(await readFile(launcher, "utf8")).toBe(`#!/bin/sh\nexec "/opt/node/bin/node" "${lib}" "$@"\n`);
    expect((await stat(launcher)).mode & 0o777).toBe(0o755);
    expect(JSON.parse(await readFile(manifest, "utf8"))).toEqual({
      name: "tabpilot",
      description: "TabPilot native messaging host",
      path: launcher,
      type: "stdio",
      allowed_extensions: ["tabpilot@tabpilot.local"],
    });
  });

  it("honours XDG_DATA_HOME and overwrites a previous install", async () => {
    const env = { HOME: home, XDG_DATA_HOME: path.join(home, "data") };
    await installHost({ env, nodePath: "/n", hostScript });
    await writeFile(hostScript, "// host bundle v2\n");
    const { hostScript: lib } = await installHost({ env, nodePath: "/n", hostScript });
    expect(lib).toBe(path.join(home, "data/tabpilot/lib/tabpilot-host.mjs"));
    expect(await readFile(lib, "utf8")).toBe("// host bundle v2\n");
  });

  it("refuses paths that would break the shell launcher", async () => {
    await expect(installHost({ env: { HOME: home }, nodePath: '/bad"path/node', hostScript })).rejects.toThrow("unsupported character");
  });

  it.each<[BrowserTarget, string]>([
    ["chrome", ".config/google-chrome/NativeMessagingHosts/tabpilot.json"],
    ["chromium", ".config/chromium/NativeMessagingHosts/tabpilot.json"],
    ["brave", ".config/BraveSoftware/Brave-Browser/NativeMessagingHosts/tabpilot.json"],
    ["edge", ".config/microsoft-edge/NativeMessagingHosts/tabpilot.json"],
  ])("installs Chromium-family manifest with allowed_origins for %s", async (browser, relativeManifest) => {
    const extensionId = "abcdefghijklmnopabcdefghijklmnop";
    const result = await installHost({
      env: { HOME: home },
      nodePath: "/opt/node/bin/node",
      hostScript,
      browser,
      extensionId,
    });

    const lib = path.join(home, ".local/share/tabpilot/lib/tabpilot-host.mjs");
    const launcher = path.join(home, ".local/share/tabpilot/bin/tabpilot-host");
    const manifest = path.join(home, relativeManifest);
    expect(result).toEqual({ manifest, launcher, hostScript: lib });

    const parsed = JSON.parse(await readFile(manifest, "utf8"));
    expect(parsed).toEqual({
      name: "tabpilot",
      description: "TabPilot native messaging host",
      path: launcher,
      type: "stdio",
      allowed_origins: [`chrome-extension://${extensionId}/`],
    });
    expect(parsed.allowed_extensions).toBeUndefined();
  });

  it("validates extensionId for Chromium targets and rejects unknown browsers", async () => {
    await expect(
      installHost({ env: { HOME: home }, nodePath: "/n", hostScript, browser: "chrome" }),
    ).rejects.toThrow(/extensionId/i);

    for (const badId of ["", "short", "ABCDEFGHIJKLMNOPABCDEFGHIJKLMNOP", "qbcdefghijklmnopabcdefghijklmnop", "a".repeat(33)]) {
      await expect(
        installHost({ env: { HOME: home }, nodePath: "/n", hostScript, browser: "chromium", extensionId: badId }),
      ).rejects.toThrow(/extensionId/i);
    }

    await expect(
      installHost({ env: { HOME: home }, nodePath: "/n", hostScript, browser: "safari" as BrowserTarget }),
    ).rejects.toThrow(/browser/i);
  });

  it("rejects extensionId when targeting firefox instead of silently ignoring it", async () => {
    await expect(
      installHost({
        env: { HOME: home },
        nodePath: "/n",
        hostScript,
        browser: "firefox",
        extensionId: "abcdefghijklmnopabcdefghijklmnop",
      }),
    ).rejects.toThrow(/extensionId/i);

    await expect(
      installHost({
        env: { HOME: home },
        nodePath: "/n",
        hostScript,
        extensionId: "invalid_id",
      }),
    ).rejects.toThrow(/extensionId/i);
  });

  it("rejects path and shell injection payloads in Chromium extensionId", async () => {
    for (const badId of ["../../../etc/passwd", 'a";rm -rf /', "abcd\nefgh"]) {
      await expect(
        installHost({ env: { HOME: home }, nodePath: "/n", hostScript, browser: "chrome", extensionId: badId }),
      ).rejects.toThrow(/extensionId/i);
    }
  });

  it("parses CLI flags for install-main cleanly", () => {
    const validId = "abcdefghijklmnopabcdefghijklmnop";
    expect(parseInstallArgs([])).toEqual({ browser: "firefox", extensionId: undefined, help: false });
    expect(parseInstallArgs(["--browser", "chrome", "--extension-id", validId])).toEqual({
      browser: "chrome",
      extensionId: validId,
      help: false,
    });
    expect(parseInstallArgs([`--browser=brave`, `--extension-id=${validId}`])).toEqual({
      browser: "brave",
      extensionId: validId,
      help: false,
    });
    expect(parseInstallArgs(["--help"])).toEqual({ browser: "firefox", extensionId: undefined, help: true });
    expect(() => parseInstallArgs(["--browser"])).toThrow(/--browser/);
    expect(() => parseInstallArgs(["--extension-id"])).toThrow(/--extension-id/);
    expect(() => parseInstallArgs(["--browser", "opera"])).toThrow(/browser/i);
    expect(() => parseInstallArgs(["--unknown"])).toThrow(/unknown/i);
  });
});
