import { z } from "zod";
import { HostConfigFactsSchema } from "../../../../models/config/host-display.js";
import { PROTECTED_SETTINGS_SCHEMA_HASH, ProtectedSettingsReadbackSchema, ProtectedStoreEntriesSchema } from "../../../../models/config/protected-settings.js";
import { CommandResultSchema, SettingsCommandRequestSchema } from "../../../../rules/commands/commands.js";

const RoleSchema = z.enum(["editor", "ordinary-command"]);
export type SettingsProcessRole = z.infer<typeof RoleSchema>;
export const LaunchSchema = z.tuple([z.coerce.number().int().positive().max(65535), z.uuid(),
  z.coerce.number().int().nonnegative(), RoleSchema, z.literal("fixture").optional()]);
export const RequestSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("read"), id: z.uuid() }),
  z.strictObject({ kind: z.literal("apply"), id: z.uuid(), command: SettingsCommandRequestSchema, hostFacts: HostConfigFactsSchema }),
  z.strictObject({ kind: z.literal("stop") }),
]);
type Request = Exclude<z.infer<typeof RequestSchema>, { kind: "stop" }>;
export type WorkerRequest = Omit<Extract<Request, { kind: "read" }>, "id"> | Omit<Extract<Request, { kind: "apply" }>, "id">;
export const FactsSchema = z.strictObject({ protectedSchemaHash: z.literal(PROTECTED_SETTINGS_SCHEMA_HASH), readback: ProtectedSettingsReadbackSchema,
  record: z.strictObject({ entries: ProtectedStoreEntriesSchema }) });
export const ReplySchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("ready") }),
  z.strictObject({ kind: z.literal("read"), id: z.uuid(), facts: FactsSchema }),
  z.strictObject({ kind: z.literal("command"), id: z.uuid(), result: CommandResultSchema, committed: z.boolean() }),
  z.strictObject({ kind: z.literal("unavailable"), id: z.uuid() }),
]);
export type WorkerReply = Extract<z.infer<typeof ReplySchema>, { kind: "read" | "command" }>;
