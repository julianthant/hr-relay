import type { z } from "zod";
import type { AssistantReplyPart, AssistantSessionView } from "../../../models/dashboard/assistant.js";
import type { QueueStatusSchema } from "../../../models/dashboard/projection.js";

export type SessionChipState = "running" | "stopping" | "finished" | "failed";

export const SESSION_CHIP_STATE = {
  queued: "running", running: "running", blocked: "running", "awaiting-approval": "running",
  cancelling: "stopping", done: "finished", cancelled: "finished", partial: "finished", failed: "failed", interrupted: "failed",
} as const satisfies Record<z.infer<typeof QueueStatusSchema>, SessionChipState>;

const SESSION_STATUS_LABEL = {
  queued: "Queued", running: "Running", blocked: "Blocked", "awaiting-approval": "Awaiting approval",
  cancelling: "Stopping", done: "Done", cancelled: "Stopped", partial: "Partially done", failed: "Failed", interrupted: "Interrupted",
} as const satisfies Record<z.infer<typeof QueueStatusSchema>, string>;

const ENDED: ReadonlySet<AssistantSessionView["state"]> = new Set(["done", "partial", "failed", "interrupted", "cancelled"]);
export function sessionStatus({ state, meta }: Pick<AssistantSessionView, "state" | "meta">): string {
  const label = SESSION_STATUS_LABEL[state];
  if (meta === state || meta === label) return label;
  return ENDED.has(state) ? `${label} · ${meta}` : meta;
}

export type SessionStop = NonNullable<AssistantSessionView["stop"]>;

export type SaidPart = Extract<AssistantReplyPart, { kind: "text" | "bullets" | "plan" }>;
export type ReplyBlock = SaidPart[] | Exclude<AssistantReplyPart, SaidPart>;

export function isRefusal(part: SaidPart): boolean {
  return part.kind === "text" && part.runs[0]?.kind === "failure";
}

export type ReplyProposal = Readonly<{ from: number }> & (Readonly<{ state: "open" | "superseded" }> | Readonly<{ state: "answered"; answer: Readonly<{ at: string }> }>);

const isSaid = (part: AssistantReplyPart): part is SaidPart => part.kind === "text" || part.kind === "bullets" || part.kind === "plan";

export function splitProposal(parts: readonly AssistantReplyPart[], proposal: ReplyProposal | undefined):
{ before: readonly AssistantReplyPart[]; said: readonly SaidPart[]; request?: SaidPart } {
  if (proposal === undefined) return { before: parts, said: [] };
  const own = parts.slice(proposal.from), said = own.filter(isSaid), last = said.at(-1);
  const before = [...parts.slice(0, proposal.from), ...own.filter(part => !isSaid(part))];
  if (proposal.state === "open" && said.length === 1 && last?.kind === "text") return { before, said: [], request: last };
  return said.length > 1 && last?.kind === "text" ? { before, said: said.slice(0, -1), request: last } : { before, said };
}

export function replyBlocks(parts: readonly AssistantReplyPart[]): ReplyBlock[] {
  const blocks: ReplyBlock[] = [];
  for (const part of parts) {
    const last = blocks.at(-1);
    if (!isSaid(part)) blocks.push(part);
    else if (Array.isArray(last)) last.push(part);
    else blocks.push([part]);
  }
  return blocks;
}

type Inline = Extract<AssistantReplyPart, { kind: "text" }>["runs"][number];
const inlineText = (run: Inline) => run.kind === "value" ? run.value : run.kind === "link" ? run.label : run.text;
const lineText = (runs: readonly Inline[]) => runs.map(inlineText).join("");
function partLines(part: AssistantReplyPart): string[] {
  switch (part.kind) {
    case "text": return [lineText(part.runs)];
    case "bullets": return part.items.map((runs, item) => (part.start === undefined ? "" : `${String(part.start + item)}. `) + lineText(runs));
    case "plan": return part.steps.map(step => lineText(step.runs));
    case "session": return [part.label];
    case "answered": return [];
    default: return part satisfies never;
  }
}
export function replyText(parts: readonly AssistantReplyPart[]): string {
  return parts.flatMap(partLines).join("\n");
}
