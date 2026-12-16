import { randomBytes } from "node:crypto";
import { chmod, lstat, mkdir, rename, stat, unlink, writeFile } from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import type { Readable, Writable } from "node:stream";
import {
  BrowserRequestSchema,
  ExtensionPushEventSchema,
  FramingError,
  HostRequestSchema,
  LineDecoder,
  LiveStateRequestSchema,
  NativeMessageDecoder,
  RunRequestSchema,
  RunResponseSchema,
  SubscribeStateRequestSchema,
  encodeLine,
  encodeNativeMessage,
  type BridgeError,
  type HostEntry,
  type HostResponse,
  type NativeBrowser,
  type NativeRun,
  type RunResponse,
  type StateStreamEvent,
} from "@tabpilot/shared";
import { readHostEntry } from "./bridge-client.js";
import { ConfigError, loadConfig, saveConfig } from "./config.js";
import { createLiveStateStore } from "./live-state.js";
import { checkPrivateDir, hostSocketPath, hostsDir, newHostId, newPipeName } from "./paths.js";
import { RecipeLoadError, deleteRecipe, listRecipes, loadRecipe, saveRecipe } from "./recipes.js";

/**
 * The native messaging host. The browser launches one per connected extension when it calls `connectNative`;
 * it talks to the extension over stdin/stdout and serves MCP servers on its OWN local-only endpoint: a named pipe
 * with a random name on Windows, a private Unix socket `<run>/<hostId>.sock` elsewhere. It registers itself in
 * `<run>/hosts/<hostId>.json` (endpoint, browser name and version as the extension reports them, pid, start time,
 * last activity), so any number of browsers can be connected at once and the MCP server can list and choose
 * between them (bridge-client.ts). It removes only its own entry when it closes. See paths.ts `runDir`.
 */
export interface HostOptions {
  /** Browser -> host native messages (process.stdin). */
  input: Readable;
  /** Host -> browser native messages (process.stdout). Nothing else may write here. */
  output: Writable;
  /** The per-user run directory (paths.ts `runDir()`): holds `hosts/` and, on POSIX, the host's socket. */
  runDir: string;
  recipesDir: string;
  /** Optional path to user config JSON; defaults to `<dirname(recipesDir)>/config.json`. */
  configPath?: string;
  log?: (message: string) => void;
}

export interface Host {
  /** This host's id: its registry entry is `<run>/hosts/<hostId>.json`. */
  hostId: string;
  /** The named pipe (Windows) or socket path (POSIX) this host listens on. */
  endpoint: string;
  close(): Promise<void>;
  /** Resolves once the host has shut down (browser closed the port, or close()). */
  closed: Promise<void>;
}

export async function startHost(options: HostOptions): Promise<Host> {
  const { input, output, runDir, recipesDir } = options;
  const configPath = options.configPath ?? path.join(path.dirname(recipesDir), "config.json");
  const log = options.log ?? ((message: string) => process.stderr.write(`tabpilot-host: ${message}\n`));

  // Every host has its own endpoint, so a second browser never blocks (or is blocked by) the first. Windows:
  // an unpredictable pipe name, reachable only through the registry entry. POSIX: a socket in the private run dir.
  const isPipe = process.platform === "win32";
  await ensurePrivateDir(runDir);
  await ensurePrivateDir(hostsDir(runDir));
  const hostId = newHostId();
  const listenAddress = isPipe ? newPipeName() : hostSocketPath(runDir, hostId);

  let nextId = 0;
  const pending = new Map<string, { socket: net.Socket; clientId: string }>();
  const sockets = new Set<net.Socket>();
  const liveState = createLiveStateStore();
  const socketSubscriptions = new Map<net.Socket, Set<() => void>>();

  const send = (socket: net.Socket, response: RunResponse) => {
    if (!socket.destroyed) socket.write(encodeLine(response));
  };
  const fail = (socket: net.Socket, id: string, code: BridgeError["code"], message: string) =>
    send(socket, { id, ok: false, error: { code, message } });

  async function handleRequest(socket: net.Socket, message: unknown) {
    if (typeof message === "object" && message !== null && (message as { type?: unknown }).type === "get_live_state") {
      const parsedLive = LiveStateRequestSchema.safeParse(message);
      if (!parsedLive.success) {
        const id = typeof (message as { id?: unknown })?.id === "string" ? (message as { id: string }).id : "?";
        fail(
          socket,
          id || "?",
          "invalid_request",
          `invalid live state request: ${parsedLive.error.issues[0]?.message ?? "unknown"}`,
        );
        return;
      }
      if (socket.destroyed) return;
      send(socket, {
        id: parsedLive.data.id,
        ok: true,
        result: {
          entry: liveState.get(parsedLive.data.tabId),
          tabs: liveState.list(),
        },
      });
      return;
    }

    if (typeof message === "object" && message !== null && (message as { type?: unknown }).type === "subscribe_state") {
      const parsedSub = SubscribeStateRequestSchema.safeParse(message);
      if (!parsedSub.success) {
        const id = typeof (message as { id?: unknown })?.id === "string" ? (message as { id: string }).id : "?";
        fail(
          socket,
          id || "?",
          "invalid_request",
          `invalid subscribe state request: ${parsedSub.error.issues[0]?.message ?? "unknown"}`,
        );
        return;
      }
      if (socket.destroyed) return;
      const unsubscribe = liveState.subscribe((stateEvent: StateStreamEvent) => {
        if (!socket.destroyed) socket.write(encodeLine(stateEvent));
      }, parsedSub.data.tabId);
      let subs = socketSubscriptions.get(socket);
      if (!subs) {
        subs = new Set();
        socketSubscriptions.set(socket, subs);
      }
      subs.add(unsubscribe);
      send(socket, {
        id: parsedSub.data.id,
        ok: true,
        result: {
          subscribed: true,
          current: liveState.get(parsedSub.data.tabId),
        },
      });
      return;
    }

    if (typeof message === "object" && message !== null && (message as { type?: unknown }).type === "browser") {
      const parsedBrowser = BrowserRequestSchema.safeParse(message);
      if (!parsedBrowser.success) {
        const id = typeof (message as { id?: unknown })?.id === "string" ? (message as { id: string }).id : "?";
        fail(
          socket,
          id || "?",
          "invalid_request",
          `invalid browser request: ${parsedBrowser.error.issues[0]?.message ?? "unknown"}`,
        );
        return;
      }
      if (socket.destroyed) return;
      if (output.destroyed || output.writableEnded) {
        return fail(socket, parsedBrowser.data.id, "extension_unavailable", "the browser extension is not connected");
      }

      const nativeId = `h${++nextId}`;
      const nativeBrowser: NativeBrowser = { id: nativeId, type: "browser", command: parsedBrowser.data.command };
      let frame: Uint8Array;
      try {
        frame = encodeNativeMessage(nativeBrowser);
      } catch (error) {
        return fail(socket, parsedBrowser.data.id, "invalid_request", (error as Error).message);
      }
      pending.set(nativeId, { socket, clientId: parsedBrowser.data.id });
      output.write(frame);
      touch();
      return;
    }

    const parsed = RunRequestSchema.safeParse(message);
    if (!parsed.success) {
      const id = typeof (message as { id?: unknown })?.id === "string" ? (message as { id: string }).id : "?";
      fail(socket, id || "?", "invalid_request", `invalid run request: ${parsed.error.issues[0]?.message ?? "unknown"}`);
      return;
    }
    const request = parsed.data;
    let recipe;
    try {
      recipe = await loadRecipe(recipesDir, request.name);
    } catch (error) {
      if (error instanceof RecipeLoadError) return fail(socket, request.id, error.code, error.message);
      log(`loading ${request.name} failed: ${(error as Error).message}`);
      return fail(socket, request.id, "internal", "could not load the recipe");
    }
    if (recipe.effects !== "read-only") {
      // Security rule: the MVP refuses side-effects recipes outright.
      return fail(socket, request.id, "side_effects_refused", `recipe "${recipe.name}" has side effects; the MVP only runs read-only recipes`);
    }
    if (socket.destroyed) return;

    const nativeId = `h${++nextId}`;
    const run: NativeRun = { id: nativeId, type: "run", recipe, args: request.args };
    let frame: Uint8Array;
    try {
      frame = encodeNativeMessage(run);
    } catch (error) {
      return fail(socket, request.id, "invalid_request", (error as Error).message);
    }
    pending.set(nativeId, { socket, clientId: request.id });
    output.write(frame);
    touch();
  }

  const server = net.createServer((socket) => {
    sockets.add(socket);
    const decoder = new LineDecoder();
    socket.on("data", (chunk) => {
      let messages: unknown[];
      try {
        messages = decoder.push(chunk);
      } catch (error) {
        fail(socket, "?", "invalid_request", (error as FramingError).message);
        socket.end();
        return;
      }
      for (const message of messages) {
        handleRequest(socket, message).catch((error) => log(`request failed: ${(error as Error).message}`));
      }
    });
    socket.on("error", () => {});
    socket.on("close", () => {
      sockets.delete(socket);
      const subs = socketSubscriptions.get(socket);
      if (subs) {
        for (const unsub of subs) unsub();
        socketSubscriptions.delete(socket);
      }
      for (const [id, entry] of pending) if (entry.socket === socket) pending.delete(id);
    });
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (error: NodeJS.ErrnoException) => {
      reject(error.code === "EADDRINUSE" ? new Error(`the TabPilot endpoint ${listenAddress} is already in use`) : error);
    };
    server.once("error", onError);
    server.listen(listenAddress, () => {
      server.off("error", onError);
      resolve();
    });
  });
  let ourInode = 0;
  let ourDevice = 0;
  if (!isPipe) {
    await chmod(listenAddress, 0o600);
    ({ ino: ourInode, dev: ourDevice } = await stat(listenAddress));
  }

  // Clients find the host only through its registry entry, so publish it once the endpoint is accepting.
  const startedAt = Date.now();
  const entry: HostEntry = { hostId, endpoint: listenAddress, pid: process.pid, startedAt, lastActiveAt: startedAt };
  try {
    await writeHostEntry(runDir, entry);
  } catch (error) {
    server.close();
    throw error;
  }
  log(`listening on ${listenAddress} as host ${hostId} (registered in ${hostsDir(runDir)})`);

  // Writes of the entry are serialized and coalesced: a burst of requests costs at most one extra write.
  let entryRemoved = false;
  let writeChain: Promise<void> = Promise.resolve();
  let queuedWrite: Promise<void> | undefined;
  const persistEntry = (): Promise<void> => {
    if (!queuedWrite) {
      const run = writeChain.then(async () => {
        queuedWrite = undefined;
        if (!entryRemoved) await writeHostEntry(runDir, entry);
      });
      queuedWrite = run;
      writeChain = run.catch(() => {});
    }
    return queuedWrite;
  };
  /** The host just did something for the agent: remember when, so "most recently active" is right. */
  const touch = () => {
    entry.lastActiveAt = Math.max(Date.now(), entry.lastActiveAt + 1);
    persistEntry().catch((error) => log(`updating the registry entry failed: ${(error as Error).message}`));
  };

  const HOST_REQUEST_TYPES = new Set(["save_recipe", "list_recipes", "delete_recipe", "get_config", "set_config", "identify"]);

  const sendHostResponse = (response: HostResponse) => {
    if (output.destroyed || output.writableEnded) return;
    try {
      output.write(encodeNativeMessage(response));
    } catch (error) {
      log(`failed to encode host response: ${(error as Error).message}`);
      if (response.ok) {
        try {
          output.write(
            encodeNativeMessage({
              id: response.id,
              type: "host_response",
              ok: false,
              error: { code: "internal", message: (error as Error).message },
            }),
          );
        } catch {
          // Stream cannot carry the error frame either.
        }
      }
    }
  };

  const failHost = (id: string, code: BridgeError["code"], message: string) =>
    sendHostResponse({ id, type: "host_response", ok: false, error: { code, message } });

  async function handleHostRequest(message: Record<string, unknown>) {
    const rawId = message.id;
    if (typeof rawId !== "string" || rawId.length < 1 || rawId.length > 64) {
      log(`ignoring host request with invalid id ${JSON.stringify(rawId)}`);
      return;
    }
    const id = rawId;
    const parsed = HostRequestSchema.safeParse(message);
    if (!parsed.success) {
      const details = parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ");
      const hasRootUnrecognized = parsed.error.issues.some((i) => i.code === "unrecognized_keys" && i.path.length === 0);
      if (message.type === "save_recipe" && !hasRootUnrecognized) {
        failHost(id, "invalid_recipe", `invalid recipe: ${details}`);
      } else {
        failHost(id, "invalid_request", `invalid host request: ${details}`);
      }
      return;
    }

    const request = parsed.data;
    switch (request.type) {
      case "identify": {
        entry.browser = request.browser;
        entry.lastActiveAt = Math.max(Date.now(), entry.lastActiveAt + 1);
        try {
          await persistEntry();
          sendHostResponse({ id, type: "host_response", ok: true, data: { hostId } });
        } catch (error) {
          log(`publishing the browser identity failed: ${(error as Error).message}`);
          failHost(id, "internal", "could not publish the browser identity");
        }
        return;
      }
      case "save_recipe": {
        try {
          const saved = await saveRecipe(request.recipe, recipesDir);
          sendHostResponse({ id, type: "host_response", ok: true, data: saved });
        } catch (error) {
          if (error instanceof RecipeLoadError) {
            failHost(id, error.code === "invalid_recipe" ? "invalid_recipe" : "internal", error.message);
          } else {
            log(`saving recipe failed: ${(error as Error).message}`);
            failHost(id, "internal", "could not save the recipe");
          }
        }
        return;
      }
      case "list_recipes": {
        try {
          const recipes = await listRecipes(recipesDir, (warning) => log(warning));
          sendHostResponse({ id, type: "host_response", ok: true, data: recipes });
        } catch (error) {
          log(`listing recipes failed: ${(error as Error).message}`);
          failHost(id, "internal", "could not list recipes");
        }
        return;
      }
      case "delete_recipe": {
        try {
          const deleted = await deleteRecipe(request.name, recipesDir);
          sendHostResponse({ id, type: "host_response", ok: true, data: { deleted } });
        } catch (error) {
          if (error instanceof RecipeLoadError) {
            failHost(id, "invalid_request", error.message);
          } else {
            log(`deleting recipe ${request.name} failed: ${(error as Error).message}`);
            failHost(id, "internal", "could not delete the recipe");
          }
        }
        return;
      }
      case "get_config": {
        try {
          const config = await loadConfig(configPath);
          sendHostResponse({ id, type: "host_response", ok: true, data: config });
        } catch (error) {
          log(`loading config failed: ${(error as Error).message}`);
          failHost(id, "internal", "could not load config");
        }
        return;
      }
      case "set_config": {
        try {
          const saved = await saveConfig(request.config, configPath);
          sendHostResponse({ id, type: "host_response", ok: true, data: saved });
        } catch (error) {
          if (error instanceof ConfigError) {
            failHost(id, "invalid_request", error.message);
          } else {
            log(`saving config failed: ${(error as Error).message}`);
            failHost(id, "internal", "could not save config");
          }
        }
        return;
      }
    }
  }

  const nativeDecoder = new NativeMessageDecoder();
  const onNativeData = (chunk: Buffer) => {
    let messages: unknown[];
    try {
      messages = nativeDecoder.push(chunk);
    } catch (error) {
      log(`corrupted native stream: ${(error as Error).message}`);
      void close();
      return;
    }
    for (const message of messages) {
      if (
        typeof message === "object" &&
        message !== null &&
        ((message as { type?: unknown }).type === "page_state" || (message as { type?: unknown }).type === "page_closed")
      ) {
        const parsedPush = ExtensionPushEventSchema.safeParse(message);
        if (parsedPush.success) {
          if (parsedPush.data.type === "page_state") {
            liveState.update(parsedPush.data);
          } else {
            liveState.closeTab(parsedPush.data);
          }
        }
        continue;
      }

      if (
        typeof message === "object" &&
        message !== null &&
        typeof (message as { type?: unknown }).type === "string" &&
        HOST_REQUEST_TYPES.has((message as { type: string }).type)
      ) {
        handleHostRequest(message as Record<string, unknown>).catch((error) =>
          log(`host request failed: ${(error as Error).message}`),
        );
        continue;
      }

      const parsed = RunResponseSchema.safeParse(message);
      const id = (message as { id?: unknown })?.id;
      const entry = typeof id === "string" ? pending.get(id) : undefined;
      if (!entry) {
        log(`ignoring native message with unknown id ${JSON.stringify(id)}`);
        continue;
      }
      pending.delete(id as string);
      if (parsed.success) {
        send(entry.socket, { ...parsed.data, id: entry.clientId });
      } else {
        send(entry.socket, { id: entry.clientId, ok: false, error: { code: "internal", message: "the extension sent an invalid response" } });
      }
    }
  };
  input.on("data", onNativeData);

  let resolveClosed!: () => void;
  const closed = new Promise<void>((resolve) => (resolveClosed = resolve));
  let closing: Promise<void> | undefined;

  function close(): Promise<void> {
    closing ??= (async () => {
      input.off("data", onNativeData);
      liveState.clear();
      for (const subs of socketSubscriptions.values()) {
        for (const unsub of subs) unsub();
      }
      socketSubscriptions.clear();
      // Stop advertising first so new clients do not find a closing host. Only our own entry goes.
      entryRemoved = true;
      await writeChain;
      await removeHostEntryIfOurs(runDir, hostId, listenAddress);
      for (const [, entry] of pending) {
        send(entry.socket, { id: entry.clientId, ok: false, error: { code: "extension_unavailable", message: "the browser closed the TabPilot native host" } });
      }
      pending.clear();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        for (const socket of sockets) socket.end();
        setTimeout(() => sockets.forEach((s) => s.destroy()), 100).unref();
      });
      if (!isPipe) {
        // Node already unlinks the path in server.close(); make sure of it, but only our own inode.
        const current = await lstat(listenAddress).catch(() => undefined);
        if (current && current.ino === ourInode && current.dev === ourDevice) await unlink(listenAddress).catch(() => {});
      }
      log("closed");
      resolveClosed();
    })();
    return closing;
  }

  // The browser closing the port closes our stdin: shut down with it.
  input.once("end", () => void close());
  input.once("close", () => void close());
  output.on("error", () => void close());

  return { hostId, endpoint: listenAddress, close, closed };
}

/**
 * Makes sure `dir` is a real directory (not a symlink or junction, not a file), creating it when missing.
 * On POSIX it must also be owned by the current user and is tightened to 0700. On Windows the directories
 * live in the per-user profile, whose default ACL grants access only to the user, SYSTEM and administrators.
 */
async function ensurePrivateDir(dir: string): Promise<void> {
  const existing = await lstat(dir).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (!existing) await mkdir(dir, { recursive: true, mode: 0o700 });
  else if (existing.isSymbolicLink() || !existing.isDirectory()) throw new Error(`${dir} is not a directory`);
  if (process.platform !== "win32") await checkPrivateDir(dir, { tighten: true });
}

/**
 * Atomically writes a host's registry entry: a temporary file next to it is renamed into place, so readers
 * never see a partial entry. Only ever creates `<hostId>.json` for the entry's own id.
 */
async function writeHostEntry(run: string, entry: HostEntry): Promise<void> {
  const dir = hostsDir(run);
  const target = path.join(dir, `${entry.hostId}.json`);
  const temporary = `${target}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify(entry)}\n`, { flag: "wx", mode: 0o600 });
    // Windows can briefly refuse to replace a file a reader has open.
    for (let attempt = 0; ; attempt++) {
      try {
        await rename(temporary, target);
        return;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (attempt >= 4 || (code !== "EPERM" && code !== "EBUSY" && code !== "EACCES")) throw error;
        await new Promise((resolve) => setTimeout(resolve, 20 * (attempt + 1)));
      }
    }
  } catch (error) {
    await unlink(temporary).catch(() => {});
    throw error;
  }
}

/** Removes the host's own entry, and only while it still validly names this host's own endpoint. */
async function removeHostEntryIfOurs(run: string, hostId: string, endpoint: string): Promise<void> {
  const entry = await readHostEntry(run, hostId);
  if (entry?.endpoint === endpoint) await unlink(path.join(hostsDir(run), `${hostId}.json`)).catch(() => {});
}
