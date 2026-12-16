import { z } from "zod";
import { BrowserCommandSchema, UserConfigSchema } from "./live.js";
import { LocatorSchema, RecipeSchema } from "./recipe.js";

/**
 * Messages on the bridge (see odd/tasks/t1-scaffold.md L2, odd/tasks/t4-recorder-editor.md L2,
 * and odd/tasks/v2-live-agent.md L2):
 *   MCP server --RunRequest (NDJSON, Unix socket)--> native host
 *   native host --NativeRun (native messaging)--> extension
 *   MCP server --BrowserRequest (NDJSON, Unix socket)--> native host
 *   native host --NativeBrowser (native messaging)--> extension
 *   extension --RunResponse--> native host --RunResponse--> MCP server
 *   extension --HostRequest (native messaging)--> native host
 *   native host --HostResponse (native messaging)--> extension
 * The MCP server never sends a recipe: the host loads and validates it from disk.
 */

const RequestId = z.string().min(1).max(64);
const Args = z.record(z.string(), z.unknown());

export const RunRequestSchema = z.strictObject({
  id: RequestId,
  type: z.literal("run"),
  name: z.string(),
  args: Args,
});

export const NativeRunSchema = z.strictObject({
  id: RequestId,
  type: z.literal("run"),
  recipe: RecipeSchema,
  args: Args,
});

export const BrowserRequestSchema = z.strictObject({
  id: RequestId,
  type: z.literal("browser"),
  command: BrowserCommandSchema,
});

export const NativeBrowserSchema = BrowserRequestSchema;

export const BridgeErrorCodeSchema = z.enum([
  "invalid_request",
  "recipe_not_found",
  "invalid_recipe",
  "side_effects_refused",
  "permission_required",
  "domain_mismatch",
  "tab_not_owned",
  "tab_lost",
  "screenshot_failed",
  "handoff_required",
  "paused_by_user",
  "step_failed",
  "extension_unavailable",
  "bridge_unavailable",
  "timeout",
  "internal",
]);

export const BridgeErrorSchema = z.strictObject({
  code: BridgeErrorCodeSchema,
  message: z.string(),
  /** S6: the failing step's index, op and the locators tried. */
  step: z
    .strictObject({
      index: z.int().nonnegative(),
      op: z.string(),
      locatorsTried: z.array(LocatorSchema),
    })
    .optional(),
});

export const RunResponseSchema = z.discriminatedUnion("ok", [
  z.strictObject({ id: RequestId, ok: z.literal(true), result: z.unknown() }),
  z.strictObject({ id: RequestId, ok: z.literal(false), error: BridgeErrorSchema }),
]);

export const SaveRecipeRequestSchema = z.strictObject({
  id: RequestId,
  type: z.literal("save_recipe"),
  recipe: RecipeSchema,
});

export const ListRecipesRequestSchema = z.strictObject({
  id: RequestId,
  type: z.literal("list_recipes"),
});

export const DeleteRecipeRequestSchema = z.strictObject({
  id: RequestId,
  type: z.literal("delete_recipe"),
  name: z.string(),
});

export const GetConfigRequestSchema = z.strictObject({
  id: RequestId,
  type: z.literal("get_config"),
});

export const SetConfigRequestSchema = z.strictObject({
  id: RequestId,
  type: z.literal("set_config"),
  config: UserConfigSchema,
});

/**
 * Which browser a native host runs in, as reported by the extension itself (the host cannot tell).
 * `name` is a lowercase id the agent can use as a selector ("firefox", "chrome", "edge", "brave", ...).
 */
export const BrowserInfoSchema = z.strictObject({
  name: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/),
  version: z.string().max(64),
});

/** The extension announces its browser right after it connects; the host publishes it in its registry entry. */
export const IdentifyRequestSchema = z.strictObject({
  id: RequestId,
  type: z.literal("identify"),
  browser: BrowserInfoSchema,
});

export const HostRequestSchema = z.discriminatedUnion("type", [
  SaveRecipeRequestSchema,
  ListRecipesRequestSchema,
  DeleteRecipeRequestSchema,
  GetConfigRequestSchema,
  SetConfigRequestSchema,
  IdentifyRequestSchema,
]);

/** Host ids are 16 lowercase hex digits; they name registry files, so nothing else is ever accepted. */
export const HOST_ID_PATTERN = /^[0-9a-f]{16}$/;

/**
 * One native host's registry entry, `<run dir>/hosts/<hostId>.json`: where to reach it and what it
 * is attached to. Written atomically by the host, read (and validated again) by the MCP server.
 */
export const HostEntrySchema = z.strictObject({
  hostId: z.string().regex(HOST_ID_PATTERN),
  /** Windows: the host's random named pipe. POSIX: the host's Unix socket. */
  endpoint: z.string().min(1).max(256),
  /** Unknown until the extension identifies itself. */
  browser: BrowserInfoSchema.optional(),
  pid: z.int().positive(),
  /** Epoch milliseconds. */
  startedAt: z.int().nonnegative(),
  /** Epoch milliseconds of the last identify or forwarded request. */
  lastActiveAt: z.int().nonnegative(),
});

export const HostResponseSchema = z.discriminatedUnion("ok", [
  z.strictObject({ id: RequestId, type: z.literal("host_response"), ok: z.literal(true), data: z.unknown() }),
  z.strictObject({ id: RequestId, type: z.literal("host_response"), ok: z.literal(false), error: BridgeErrorSchema }),
]);

/** Extension -> native host push event carrying a live DOM snapshot for an owned Agent Space tab. */
export const PageStatePushEventSchema = z.strictObject({
  type: z.literal("page_state"),
  tabId: z.int().nonnegative(),
  seq: z.int().nonnegative(),
  timestamp: z.int().nonnegative(),
  snapshot: z.record(z.string(), z.unknown()),
});

/** Extension -> native host push event emitted when an owned Agent Space tab closes or is released. */
export const PageClosedPushEventSchema = z.strictObject({
  type: z.literal("page_closed"),
  tabId: z.int().nonnegative(),
  timestamp: z.int().nonnegative(),
});

export const ExtensionPushEventSchema = z.discriminatedUnion("type", [
  PageStatePushEventSchema,
  PageClosedPushEventSchema,
]);

/** MCP server -> native host query for the latest cached live page state (optionally scoped to a tab). */
export const LiveStateRequestSchema = z.strictObject({
  id: RequestId,
  type: z.literal("get_live_state"),
  tabId: z.int().nonnegative().optional(),
});

/** MCP server -> native host request to subscribe to reactive live page state events over the bridge. */
export const SubscribeStateRequestSchema = z.strictObject({
  id: RequestId,
  type: z.literal("subscribe_state"),
  tabId: z.int().nonnegative().optional(),
});

/** Native host -> subscribed MCP client push notification for live page state changes. */
export const StateStreamEventSchema = z.discriminatedUnion("event", [
  z.strictObject({
    type: z.literal("state_event"),
    event: z.literal("page_state"),
    tabId: z.int().nonnegative(),
    seq: z.int().nonnegative(),
    timestamp: z.int().nonnegative(),
    snapshot: z.record(z.string(), z.unknown()),
  }),
  z.strictObject({
    type: z.literal("state_event"),
    event: z.literal("page_closed"),
    tabId: z.int().nonnegative(),
    timestamp: z.int().nonnegative(),
  }),
]);

export type RunRequest = z.infer<typeof RunRequestSchema>;
export type NativeRun = z.infer<typeof NativeRunSchema>;
export type BrowserRequest = z.infer<typeof BrowserRequestSchema>;
export type NativeBrowser = z.infer<typeof NativeBrowserSchema>;
export type BridgeErrorCode = z.infer<typeof BridgeErrorCodeSchema>;
export type BridgeError = z.infer<typeof BridgeErrorSchema>;
export type RunResponse = z.infer<typeof RunResponseSchema>;
export type SaveRecipeRequest = z.infer<typeof SaveRecipeRequestSchema>;
export type ListRecipesRequest = z.infer<typeof ListRecipesRequestSchema>;
export type DeleteRecipeRequest = z.infer<typeof DeleteRecipeRequestSchema>;
export type GetConfigRequest = z.infer<typeof GetConfigRequestSchema>;
export type SetConfigRequest = z.infer<typeof SetConfigRequestSchema>;
export type BrowserInfo = z.infer<typeof BrowserInfoSchema>;
export type IdentifyRequest = z.infer<typeof IdentifyRequestSchema>;
export type HostEntry = z.infer<typeof HostEntrySchema>;
export type HostRequest = z.infer<typeof HostRequestSchema>;
export type HostResponse = z.infer<typeof HostResponseSchema>;
export type PageStatePushEvent = z.infer<typeof PageStatePushEventSchema>;
export type PageClosedPushEvent = z.infer<typeof PageClosedPushEventSchema>;
export type ExtensionPushEvent = z.infer<typeof ExtensionPushEventSchema>;
export type LiveStateRequest = z.infer<typeof LiveStateRequestSchema>;
export type SubscribeStateRequest = z.infer<typeof SubscribeStateRequestSchema>;
export type StateStreamEvent = z.infer<typeof StateStreamEventSchema>;
