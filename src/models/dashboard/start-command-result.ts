import { z } from "zod";
import { CommandResultSchema, StartCommandRequestSchema } from "../../rules/commands/commands.js";
import { LOCAL_OPERATOR_ACTOR_ID } from "../../rules/identity/ids.js";

export const StartCommandResultWireSchema = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("unavailable") }),
  z.strictObject({ state: z.literal("pending") }),
  z.strictObject({ state: z.literal("recorded"), request: StartCommandRequestSchema, result: CommandResultSchema }).superRefine((record, context) => {
    if (record.request.commandId !== record.result.commandId || record.request.requestedBy !== LOCAL_OPERATOR_ACTOR_ID
      || record.result.state === "pending") context.addIssue({ code: "custom", message: "start command result identity mismatch" });
  }),
]);
export type StartCommandResultWire = z.infer<typeof StartCommandResultWireSchema>;
