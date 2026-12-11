import type { z } from "zod";
import type { AssistantReplyPart, AssistantSessionView } from "../../../models/dashboard/assistant.js";
import type { QueueStatusSchema } from "../../../models/dashboard/projection.js";

export type SessionChipState = "running" | "stopping" | "finished" | "failed";

export const SESSION_CHIP_STATE = {
  queued: "running", running: "running", blocked: "running", "awaiting-approval": "running",
  cancelling: "stopping", done: "finished", cancelled: "finished", partial: "finished", failed: "failed", interrupted: "failed",
} as const satisfies Record<z.infer<typeof QueueStatusSchema>, SessionChipState>;

export const SESSION_STATUS_LABEL = {
  queued: "Queued", running: "Running", blocked: "Blocked", "awaiting-approval": "Awaiting approval",
  cancelling: "Stopping", done: "Done", cancelled: "Stopped", partial: "Partially done", failed: "Failed", interrupted: "Interrupted",
} as const satisfies Record<z.infer<typeof QueueStatusSchema>, string>;

export type SessionStop = NonNullable<AssistantSessionView["stop"]>;

type SaidPart = Extract<AssistantReplyPart, { kind: "text" | "bullets" | "plan" }>;
export type ReplyBlock = SaidPart[] | Exclude<AssistantReplyPart, SaidPart>;

export function replyBlocks(parts: readonly AssistantReplyPart[]): ReplyBlock[] {
  const blocks: ReplyBlock[] = [];
  for (const part of parts) {
    const last = blocks.at(-1);
    if (part.kind !== "text" && part.kind !== "bullets" && part.kind !== "plan") blocks.push(part);
    else if (Array.isArray(last)) last.push(part);
    else blocks.push([part]);
  }
  return blocks;
}

type Inline = Extract<AssistantReplyPart, { kind: "text" }>["runs"][number];
const inlineText = (run: Inline) => run.kind === "value" ? run.value : run.kind === "link" ? run.label : run.text;
export function replyText(parts: readonly AssistantReplyPart[]): string {
  return parts.flatMap(part => part.kind === "text" ? [part.runs.map(inlineText).join("")]
    : part.kind === "bullets" ? part.items.map(runs => runs.map(inlineText).join("")) : part.kind === "plan" ? part.steps.map(step => step.runs.map(inlineText).join("")) : part.kind === "session" ? [part.label] : []).join("\n");
}
