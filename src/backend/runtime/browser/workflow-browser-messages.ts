import { z } from "zod";
import { AbsolutePathSchema } from "../../../models/config/schema.js";
import { BrowserPresentationModeSchema } from "../../../models/run/envelope.js";
import { BrowserSystemIdSchema, FingerprintSchema, PositiveIntSchema } from "../../../rules/identity/ids.js";
import { JsonValueSchema } from "../../../rules/validation/canonical-json.js";
import { WorkerCdpCommandSchema } from "./shared-cdp-pipe.js";

export const WORKFLOW_BROWSER_PREFIX = "workflow-browser-";

const Id = z.uuid();
export const BrowserHostOperation = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("probe"), profileDirectory: z.string().min(1) }),
  z.strictObject({ type: z.literal("open"), system: BrowserSystemIdSchema, browserMode: BrowserPresentationModeSchema,
    fingerprint: FingerprintSchema, profileDirectory: z.string().min(1) }),
  z.strictObject({ type: z.literal("acquire-login"), attachment: Id }),
  z.strictObject({ type: z.literal("release-login"), login: Id }),
  z.strictObject({ type: z.literal("release"), attachment: Id, closeTab: z.boolean() }),
  z.strictObject({ type: z.literal("start-duo"), attachment: Id, generation: PositiveIntSchema }),
  z.strictObject({ type: z.literal("admit-duo"), attachment: Id }),
  z.strictObject({ type: z.literal("stop-duo"), attachment: Id }),
  z.strictObject({ type: z.literal("discard"), profileDirectory: z.string().min(1), system: BrowserSystemIdSchema }),
]);
export type BrowserHostOperation = z.infer<typeof BrowserHostOperation>;

export const BrowserHostRequest = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("workflow-browser-request"), id: Id, operation: BrowserHostOperation }),
  z.strictObject({ kind: z.literal("workflow-browser-cancel"), id: Id }),
  z.strictObject({ kind: z.literal("workflow-browser-send"), attachment: Id, command: WorkerCdpCommandSchema }),
]);
export type BrowserHostRequest = z.infer<typeof BrowserHostRequest>;

export const BrowserHostResponse = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("workflow-browser-response"), id: Id, outcome: z.literal("opened"), revision: PositiveIntSchema, profileDirectory: AbsolutePathSchema }),
  z.strictObject({ kind: z.literal("workflow-browser-done"), id: Id }),
  z.strictObject({ kind: z.literal("workflow-browser-profile-discarded"), id: Id, profileDirectory: AbsolutePathSchema }),
  z.strictObject({ kind: z.literal("workflow-browser-waiting"), id: Id }),
  z.strictObject({ kind: z.literal("workflow-browser-refused"), id: Id, reason: z.enum(["unavailable", "closing-unproved", "cancelled"]) }),
  z.strictObject({ kind: z.literal("workflow-browser-message"), attachment: Id, message: z.record(z.string(), JsonValueSchema) }),
  z.strictObject({ kind: z.literal("workflow-browser-disconnected"), attachment: Id }),
]);
export type BrowserHostResponse = z.infer<typeof BrowserHostResponse>;
