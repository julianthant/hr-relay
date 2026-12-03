import type { z } from "zod";
import type { CommandRequest } from "./commands.js";
import { CommandRequestSchema } from "./families/request.js";

export function parseCommand(input: unknown): CommandRequest {
  return CommandRequestSchema.parse(input);
}

export function safeParseCommand(input: unknown): z.ZodSafeParseResult<CommandRequest> {
  return CommandRequestSchema.safeParse(input);
}
