import type { AssistantProposalPlan, AssistantReplyPart } from "../../../models/dashboard/assistant.js";
import { lineText, type SessionPart } from "./assistant-table-model.js";

export type SaidPart = Extract<AssistantReplyPart, { kind: "text" | "bullets" }>;
type PlanPart = Extract<AssistantReplyPart, { kind: "plan" }>;
type SpokenPart = Exclude<AssistantReplyPart, PlanPart>;
type ReplyBlock = { readonly kind: "said"; readonly parts: SaidPart[] } | { readonly kind: "runs"; readonly parts: SessionPart[] } | Exclude<SpokenPart, SaidPart | SessionPart>;
export type StartedRuns = Readonly<{ runs: readonly SessionPart[]; whole: boolean }>;
export type ReplyProposal = Readonly<{ from: number; plan?: AssistantProposalPlan | undefined }> & (Readonly<{ state: "open" | "superseded" }>
  | Readonly<{ state: "answered"; answer: Readonly<{ messageId: string; at: string }>; started?: StartedRuns }>);

export function isRefusal(part: SaidPart): boolean {
  return part.kind === "text" && part.runs[0]?.kind === "failure";
}

const isSaid = (part: AssistantReplyPart): part is SaidPart => part.kind === "text" || part.kind === "bullets";
const isSpoken = (part: AssistantReplyPart): part is SpokenPart => part.kind !== "plan";
const isSession = (part: AssistantReplyPart): part is SessionPart => part.kind === "session";
const isFinished = (part: AssistantReplyPart) => part.kind === "plan" && part.steps.every(step => step.state === "done");
const plain = (text: string): SaidPart => ({ kind: "text", runs: [{ kind: "plain", text }] });
const isStopped = (part: AssistantReplyPart) => part.kind === "text" && lineText(part.runs) === "Stopped.";

function spokenParts(parts: readonly AssistantReplyPart[]): SpokenPart[] {
  const failed = parts.flatMap(part => part.kind === "plan" ? part.steps : []).find(step => step.state === "failed");
  const spoken = parts.filter(isSpoken).filter(part => failed === undefined || !isStopped(part));
  if (failed !== undefined) {
    const at = spoken.findIndex(isSaid);
    spoken.splice(at === -1 ? spoken.length : at, 0, plain(`Stopped at ${lineText(failed.runs)}.`));
  }
  return spoken.length === 0 && parts.length > 0 && parts.every(isFinished) ? [plain("Done.")] : spoken;
}

const planList = (part: PlanPart): SaidPart[] => part.steps.length < 2 ? [] : [{ kind: "bullets", start: 1, items: part.steps.map(step => step.runs) }];

export type SplitProposal = Readonly<{ before: readonly SpokenPart[]; said: readonly SaidPart[]; request?: SaidPart; placed: ReadonlyMap<AssistantReplyPart, AssistantProposalPlan["steps"][number]> }>;

export function splitProposal(parts: readonly AssistantReplyPart[], proposal: ReplyProposal | undefined): SplitProposal {
  const placed = new Map((proposal?.plan?.steps ?? []).map(step => [parts[step.at], step]));
  if (proposal === undefined) return { before: spokenParts(parts), said: [], placed };
  const own = parts.slice(proposal.from), said = own.filter(isSaid), last = said.at(-1);
  const steps = proposal.state === "open"
    ? parts.flatMap(part => part.kind === "plan" && part.steps.length !== placed.size ? planList(part) : []) : [];
  const before = [...parts.slice(0, proposal.from), ...own.filter(part => !isSaid(part))].filter(isSpoken);
  if (proposal.state === "open" && said.length === 1 && last?.kind === "text") return { before, said: steps, request: last, placed };
  return said.length > 1 && last?.kind === "text" ? { before, said: [...steps, ...said.slice(0, -1)], request: last, placed } : { before, said: [...steps, ...said], placed };
}

function addSaid(held: SaidPart[], part: SaidPart): void {
  const last = held.at(-1);
  if (last?.kind === "bullets" && part.kind === "bullets" && last.report !== undefined && last.report === part.report) held.splice(-1, 1, { ...last, items: [...last.items, ...part.items] });
  else held.push(part);
}

export function replyBlocks(parts: readonly SpokenPart[]): ReplyBlock[] {
  const blocks: ReplyBlock[] = [];
  for (const part of parts) {
    const last = blocks.at(-1);
    if (isSaid(part)) {
      if (last?.kind === "said") addSaid(last.parts, part);
      else blocks.push({ kind: "said", parts: [part] });
    } else if (isSession(part)) {
      if (last?.kind === "runs") last.parts.push(part);
      else blocks.push({ kind: "runs", parts: [part] });
    } else blocks.push(part);
  }
  return blocks;
}

export function handOver(parts: readonly AssistantReplyPart[]): { started: StartedRuns; rest: readonly AssistantReplyPart[] } | undefined {
  const runs = parts.filter(isSession), others = parts.filter(part => !isSession(part));
  if (runs.length === 0) return undefined;
  return { started: { runs, whole: !others.some(isSaid) }, rest: others.every(isFinished) ? [] : others };
}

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

export function replyText(parts: readonly AssistantReplyPart[]): string {
  return parts.flatMap(partLines).join("\n");
}
