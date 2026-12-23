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

export function isHeading(part: SaidPart): boolean {
  return part.kind === "text" && part.runs.every(run => run.kind === "bold");
}

type Runs = readonly Inline[];
export type ReplyFact = Readonly<{ label: string; value: Runs }>;
const LABELLED = /^([^:·\n]{1,28}): +(.*)$/su;
const SHORT_LABEL = /^\S+(?: \S+){0,2} $/u;

function fact(runs: Runs): ReplyFact | undefined {
  const [first, ...rest] = runs;
  if (first?.kind !== "plain") return undefined;
  const labelled = LABELLED.exec(first.text);
  if (labelled === null) return rest.length === 1 && rest[0].kind !== "plain" && first.text.length <= 28 && SHORT_LABEL.test(first.text)
    ? { label: first.text.trimEnd(), value: rest } : undefined;
  const value: Runs = labelled[2] === "" ? rest : [{ kind: "plain", text: labelled[2] }, ...rest];
  return value.length === 0 || lineText(value).includes(" · ") ? undefined : { label: labelled[1], value };
}

const every = <T>(values: readonly (T | undefined)[]): T[] | undefined => {
  const read = values.filter(value => value !== undefined);
  return read.length > 1 && read.length === values.length ? read : undefined;
};

export function replyFacts(items: readonly Runs[]): ReplyFact[] | undefined {
  return every(items.map(fact));
}

export type ReplyField = Readonly<{ label: string; value: string }>;
function fields(runs: Runs): ReplyField[] | undefined {
  if (runs.length !== 1 || runs[0].kind !== "plain") return undefined;
  return every(runs[0].text.split(" · ").map(cell => {
    const read = LABELLED.exec(cell);
    return read === null || read[2] === "" ? undefined : { label: read[1], value: read[2] };
  }));
}

export function replyRecords(items: readonly Runs[]): ReplyField[][] | undefined {
  const records = every(items.map(fields));
  const names = (record: readonly ReplyField[]) => record.map(({ label }) => label).join("\n");
  return records?.every(record => names(record) === names(records[0])) ? records : undefined;
}

export function proposalTitle(part: SaidPart | undefined): { title: string; lead: string } | undefined {
  if (part?.kind !== "text") return undefined;
  const title = part.runs.at(-1), lead = part.runs.slice(0, -1);
  return title?.kind === "bold" && lead.every(run => run.kind === "plain") ? { title: title.text, lead: lineText(lead).trim() } : undefined;
}

export function proposalRow(runs: Runs): { name: Inline; rest: Runs } | undefined {
  const [name, next, ...others] = runs;
  if (name?.kind !== "value") return undefined;
  if (next === undefined) return { name, rest: [] };
  return next.kind === "plain" && next.text.startsWith(" · ") ? { name, rest: [{ kind: "plain", text: next.text.slice(3) }, ...others] } : undefined;
}

export function requestLead(part: SaidPart): [lead: string, rest: string] | undefined {
  if (part.kind !== "text" || part.runs.length !== 1 || part.runs[0].kind !== "plain") return undefined;
  const { text } = part.runs[0], lead = /^Reply yes to [^,.]+/u.exec(text)?.[0];
  return lead === undefined ? undefined : [lead, text.slice(lead.length)];
}

export function replyText(parts: readonly AssistantReplyPart[]): string {
  return parts.flatMap(partLines).join("\n");
}
