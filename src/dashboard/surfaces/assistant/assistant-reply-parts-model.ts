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

function labelled([first, ...rest]: Runs): ReplyFact | undefined {
  const read = first?.kind === "plain" ? LABELLED.exec(first.text) : null;
  if (read === null) return undefined;
  const value: Runs = read[2] === "" ? rest : [{ kind: "plain", text: read[2] }, ...rest];
  return value.length === 0 ? undefined : { label: read[1], value };
}

function fact(runs: Runs): ReplyFact | undefined {
  const read = labelled(runs);
  if (read !== undefined) return lineText(read.value).includes(" · ") ? undefined : read;
  const [first, ...rest] = runs;
  return first?.kind === "plain" && rest.length === 1 && rest[0].kind !== "plain" && first.text.length <= 28 && SHORT_LABEL.test(first.text)
    ? { label: first.text.trimEnd(), value: rest } : undefined;
}

const every = <T>(values: readonly (T | undefined)[], least = 2): T[] | undefined => {
  const read = values.filter(value => value !== undefined);
  return read.length >= least && read.length === values.length ? read : undefined;
};

export function replyFacts(items: readonly Runs[]): ReplyFact[] | undefined {
  return every(items.map(fact));
}

function cells(runs: Runs): Runs[] {
  const read: Inline[][] = [[]];
  for (const run of runs) {
    if (run.kind !== "plain") {
      read.at(-1)?.push(run);
      continue;
    }
    const [head, ...others] = run.text.split(" · ").map((text): Inline[] => text === "" ? [] : [{ kind: "plain", text }]);
    read.at(-1)?.push(...head);
    read.push(...others);
  }
  return read;
}

const TABLE_WIDTH = 448;
const COLUMN_GAP = 16;
const CHARACTER_WIDTH = 7;
export type ReplyTable = Readonly<{ names: readonly string[]; rows: readonly (readonly Runs[])[]; fits: boolean }>;

export function replyTable(items: readonly Runs[]): ReplyTable | undefined {
  const records = every(items.map(runs => every(cells(runs).map(labelled))), 1);
  const names = records?.[0].map(({ label }) => label);
  if (records === undefined || names === undefined) return undefined;
  if (records.some(record => record.length !== names.length || record.some(({ label }, column) => label !== names[column]))) return undefined;
  const rows = records.map(record => record.map(({ value }) => value));
  const characters = names.reduce((sum, name, column) => sum + Math.max(name.length, ...rows.map(row => lineText(row[column]).length)), 0);
  return { names, rows, fits: characters * CHARACTER_WIDTH + (names.length - 1) * COLUMN_GAP <= TABLE_WIDTH };
}

function proposalTitle(part: SaidPart | undefined): { title: string; lead: string } | undefined {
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

const BROWSER_LINE = /^Runs in a (hidden|visible) browser, screenshots (on|off)\.$/u;
const SAVES = "Runs for real and saves.", READS = "Reads data and saves nothing.";
const DRY_LINE = /^Stops before the commit(?:: .+)?\.$/u;
const NAMES_EFFECT = /^Reply yes to [^,.]*\b(?:save|file|dry runs?|lookups?)\b/u;
const isEffect = (line: string) => line === SAVES || line === READS || DRY_LINE.test(line);
const plainLine = (part: SaidPart | undefined) => part?.kind === "text" && part.runs.length === 1 && part.runs[0].kind === "plain" ? part.runs[0].text : undefined;

function nameEffect(request: string, effects: readonly string[]): string | undefined {
  if (effects.length === 0) return request;
  const saves = effects.includes(SAVES);
  let named = request.replace(/^Reply yes to approve these steps/u, saves ? "$& and save" : "$& and save nothing");
  if (saves) named = named.replace(/^Reply yes to start (?:this run|all \d+ runs)/u, "$& and save");
  else if (effects.every(effect => effect === READS)) named = named.replace(/^Reply yes to start all \d+(?=,)/u, "$& lookups").replace(/^Reply yes to start(?=,)/u, "$& this lookup");
  return NAMES_EFFECT.test(named) ? named : undefined;
}

function browserFact(lines: readonly (string | undefined)[]): ReplyFact | undefined {
  const [, browser, screenshots] = lines.map(line => BROWSER_LINE.exec(line ?? "")).find(read => read !== null && (read[1] === "visible" || read[2] === "off")) ?? [];
  if (browser === undefined) return undefined;
  return { label: "Browser", value: [{ kind: "plain", text: `${browser === "visible" ? "Visible" : "Hidden"}${screenshots === "off" ? ", no screenshots" : ""}` }] };
}

export function proposalView(said: readonly SaidPart[], request: SaidPart | undefined) {
  const lines = said.map(plainLine), asked = plainLine(request);
  const named = asked === undefined ? undefined : nameEffect(asked, lines.filter(line => line !== undefined && isEffect(line)));
  const heading = proposalTitle(said[0]);
  const shown = said.filter((_, at) => {
    const line = lines[at];
    return !(at === 0 && heading !== undefined) && (line === undefined || !BROWSER_LINE.test(line) && (named === undefined || !isEffect(line)));
  });
  const ask = /^(Reply yes to [^,.]+)(.*)$/su.exec(named ?? asked ?? "");
  return { heading, shown, browser: browserFact(lines), ask: ask === null ? undefined : { lead: ask[1], rest: ask[2] } };
}

export function replyText(parts: readonly AssistantReplyPart[]): string {
  return parts.flatMap(partLines).join("\n");
}
