import { randomBytes } from "node:crypto";
import { chmod, lstat, mkdir, rename, stat, unlink, writeFile } from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import type { Readable, Writable } from "node:stream";
import {
  BrowserRequestSchema,
  FramingError,
  HostRequestSchema,
  LineDecoder,
  NativeMessageDecoder,
  RunRequestSchema,
  RunResponseSchema,
  encodeLine,
  encodeNativeMessage,
  type BridgeError,
  type HostResponse,
  type NativeBrowser,
  type NativeRun,
  type RunResponse,
} from "@tabpilot/shared";
import { readEndpointFile } from "./bridge-client.js";
import { ConfigError, loadConfig, saveConfig } from "./config.js";
import { checkPrivateDir, newPipeName } from "./paths.js";
import { RecipeLoadError, deleteRecipe, listRecipes, loadRecipe, saveRecipe } from "./recipes.js";

/**
 * The native messaging host. Firefox launches it when the extension calls
 * `connectNative`; it talks to the extension over stdin/stdout and serves MCP
 * servers on a local-only endpoint: a named pipe with a random name on Windows (published in an
 * endpoint file in the per-user data dir), a private Unix socket elsewhere (see
 * odd/tasks/t1-scaffold.md L2 and paths.ts `socketPath`).
 */
export interface HostOptions {
  /** Browser -> host native messages (process.stdin). */
  input: Readable;
  /** Host -> browser native messages (process.stdout). Nothing else may write here. */
  output: Writable;
  /**
   * Bridge endpoint locator from `socketPath()`. POSIX: the Unix socket path the host listens on.
   * Windows: the endpoint file; the host listens on a fresh random named pipe and publishes its name
   * there (atomically), and removes the file again on close if it still names that pipe.
   */
  socketPath: string;
  recipesDir: string;
  /** Optional path to user config JSON; defaults to `<dirname(recipesDir)>/config.json`. */
  configPath?: string;
  log?: (message: string) => void;
}

export interface Host {
  close(): Promise<void>;
  /** Resolves once the host has shut down (browser closed the port, or close()). */
  closed: Promise<void>;
}

export async function startHost(options: HostOptions): Promise<Host> {
  const { input, output, socketPath, recipesDir } = options;
  const configPath = options.configPath ?? path.join(path.dirname(recipesDir), "config.json");
  const log = options.log ?? ((message: string) => process.stderr.write(`tabpilot-host: ${message}\n`));

  // Windows: no socket file, directory mode or inode; the host listens on a random pipe and the
  // endpoint file (`socketPath`) tells clients its name. Elsewhere `socketPath` is the socket itself.
  const isPipe = process.platform === "win32";
  let listenAddress = socketPath;
  if (isPipe) {
    await prepareEndpointFile(socketPath);
    listenAddress = newPipeName();
  } else {
    await prepareSocketPath(socketPath);
  }

  let nextId = 0;
  const pending = new Map<string, { socket: net.Socket; clientId: string }>();
  const sockets = new Set<net.Socket>();

  const send = (socket: net.Socket, response: RunResponse) => {
    if (!socket.destroyed) socket.write(encodeLine(response));
  };
  const fail = (socket: net.Socket, id: string, code: BridgeError["code"], message: string) =>
    send(socket, { id, ok: false, error: { code, message } });

  async function handleRequest(socket: net.Socket, message: unknown) {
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

      const hostId = `h${++nextId}`;
      const nativeBrowser: NativeBrowser = { id: hostId, type: "browser", command: parsedBrowser.data.command };
      let frame: Uint8Array;
      try {
        frame = encodeNativeMessage(nativeBrowser);
      } catch (error) {
        return fail(socket, parsedBrowser.data.id, "invalid_request", (error as Error).message);
      }
      pending.set(hostId, { socket, clientId: parsedBrowser.data.id });
      output.write(frame);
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

    const hostId = `h${++nextId}`;
    const run: NativeRun = { id: hostId, type: "run", recipe, args: request.args };
    let frame: Uint8Array;
    try {
      frame = encodeNativeMessage(run);
    } catch (error) {
      return fail(socket, request.id, "invalid_request", (error as Error).message);
    }
    pending.set(hostId, { socket, clientId: request.id });
    output.write(frame);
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
      for (const [id, entry] of pending) if (entry.socket === socket) pending.delete(id);
    });
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (error: NodeJS.ErrnoException) => {
      // On Windows a second listener on a live pipe name fails with EADDRINUSE (the first-instance
      // flag makes the name exclusive); on POSIX this only happens if another host won the race.
      reject(error.code === "EADDRINUSE" ? new Error(`another TabPilot host is already listening on ${listenAddress}`) : error);
    };
    server.once("error", onError);
    server.listen(listenAddress, () => {
      server.off("error", onError);
      resolve();
    });
  });
  let ourInode = 0;
  let ourDevice = 0;
  if (isPipe) {
    // Clients find the pipe only through this file, so publish it once the pipe is accepting.
    try {
      await publishEndpointFile(socketPath, listenAddress);
    } catch (error) {
      server.close();
      throw error;
    }
  } else {
    await chmod(socketPath, 0o600);
    ({ ino: ourInode, dev: ourDevice } = await stat(socketPath));
  }
  log(isPipe ? `listening on ${listenAddress} (published in ${socketPath})` : `listening on ${socketPath}`);

  const HOST_REQUEST_TYPES = new Set(["save_recipe", "list_recipes", "delete_recipe", "get_config", "set_config"]);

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
      // Stop advertising the pipe first so new clients see "not running" rather than a closing host.
      if (isPipe) await removeEndpointFileIfOurs(socketPath, listenAddress);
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
        // Node already unlinks the path in server.close(). A newer host may have
        // bound the same path while we drained clients: only remove our own inode.
        const current = await lstat(socketPath).catch(() => undefined);
        if (current && current.ino === ourInode && current.dev === ourDevice) await unlink(socketPath).catch(() => {});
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

  return { close, closed };
}

/**
 * Windows only. Creates the endpoint file's directory (inside the per-user profile, so it inherits
 * the user-only ACL) and refuses to start when the endpoint file names a live host. A missing,
 * stale (nothing listens on the named pipe) or unrecognisable file is replaced by `publishEndpointFile`;
 * anything that is not a regular file (directory, junction, symlink) is never replaced.
 */
async function prepareEndpointFile(file: string): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  let existing;
  try {
    existing = await lstat(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  if (!existing.isFile()) throw new Error(`${file} exists and is not a regular file`);

  const pipe = await readEndpointFile(file);
  if (pipe && (await isPipeAlive(pipe))) throw new Error(`another TabPilot host is already listening on ${pipe}`);
}

/** Connects to `pipe` once: true when a host accepts, false when no pipe of that name exists. */
function isPipeAlive(pipe: string): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const probe = net.connect(pipe);
    probe.once("connect", () => {
      probe.destroy();
      resolve(true);
    });
    probe.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT" || error.code === "ECONNREFUSED") resolve(false);
      else reject(error);
    });
  });
}

/** Writes `<pipe>\n` to a temporary file next to `file` and renames it into place, so readers never see a partial name. */
async function publishEndpointFile(file: string, pipe: string): Promise<void> {
  const temporary = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    await writeFile(temporary, `${pipe}\n`, { flag: "wx" });
    await rename(temporary, file);
  } catch (error) {
    await unlink(temporary).catch(() => {});
    throw error;
  }
}

/** Removes the endpoint file only while it still names our own pipe (a newer host may have replaced it). */
async function removeEndpointFileIfOurs(file: string, pipe: string): Promise<void> {
  if ((await readEndpointFile(file)) === pipe) await unlink(file).catch(() => {});
}

/**
 * POSIX only. Ensures a private socket directory (real directory, owned by the current user,
 * tightened to 0700) and clears a stale socket; never deletes anything else.
 */
async function prepareSocketPath(socketPath: string): Promise<void> {
  const dir = path.dirname(socketPath);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await checkPrivateDir(dir, { tighten: true });

  let existing;
  try {
    existing = await lstat(socketPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  if (!existing.isSocket()) throw new Error(`${socketPath} exists and is not a socket`);

  const alive = await new Promise<boolean>((resolve, reject) => {
    const probe = net.connect(socketPath);
    probe.once("connect", () => {
      probe.destroy();
      resolve(true);
    });
    probe.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "ECONNREFUSED") resolve(false);
      else reject(error);
    });
  });
  if (alive) throw new Error(`another TabPilot host is already listening on ${socketPath}`);
  await unlink(socketPath);
}
