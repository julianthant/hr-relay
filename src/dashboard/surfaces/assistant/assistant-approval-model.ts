import type { AssistantProposalFact, AssistantProposalPlan, AssistantReplyPart } from "../../../models/dashboard/assistant.js";
import type { ReplyProposal, SaidPart, SplitProposal } from "./assistant-reply-parts-model.js";
import { EMPLOYEE_ID, lineText, namedTable, runCell, SKIPPED, startedTables, type ReplyTable, type SessionPart, type Sessions } from "./assistant-table-model.js";

type ServedStep = AssistantProposalPlan["steps"][number];
type Request = Readonly<{ label: string; verb: "Start" | "Rerun" | undefined; workflow: string; dryRun: boolean }>;
const plainText = (text: string): SaidPart => ({ kind: "text", runs: [{ kind: "plain", text }] });
const plainLine = (part: SaidPart | undefined) => part?.kind === "text" && part.runs.length === 1 && part.runs[0].kind === "plain" ? part.runs[0].text : undefined;

function requestOf({ label, dryRun }: ServedStep): Request {
  const verb = (["Start", "Rerun"] as const).find(candidate => label.startsWith(`${candidate} `));
  return { label, verb, workflow: verb === undefined ? label : label.slice(verb.length + 1), dryRun };
}

const NOUNS: Readonly<Record<string, readonly [string, string]>> = { Person: ["person", "people"], [EMPLOYEE_ID]: ["person", "people"], File: ["file", "files"], Request: ["request", "requests"] };
const counted = (table: ReplyTable, count: number) => `${String(count)} ${NOUNS[table.names[0]][count === 1 ? 0 : 1]}`;

function askedTitle({ label, verb, workflow, dryRun }: Request, target: string): string {
  const dry = { Start: `Start a dry run of ${workflow}`, Rerun: `Rerun ${workflow} as a dry run` };
  return `${!dryRun ? label : verb === undefined ? `${label} as a dry run` : dry[verb]}${target}`;
}

function namedTitle({ label, verb, workflow, dryRun }: Request, target: string): string {
  if (dryRun) return `${verb === "Rerun" ? "Dry rerun" : "Dry run"} of ${workflow}${target}`;
  return `${verb === "Start" ? workflow : label}${target}`;
}

function startedTitle({ verb, workflow, dryRun }: Request, target: string): string {
  const what = verb === "Rerun" ? dryRun ? `a dry rerun of ${workflow}` : `a rerun of ${workflow}` : dryRun ? `a dry run of ${workflow}` : workflow;
  return `Started ${what}${target}`;
}

type Pool = { runs: readonly SessionPart[]; readonly whole: boolean; readonly sessions: Sessions | undefined };

const only = <T>(values: readonly T[]): T | undefined => values.length === 1 ? values[0] : undefined;

function linkRows(table: ReplyTable, request: Request, pool: Pool): { table: ReplyTable; count: number } {
  const { sessions, whole } = pool, skipped = table.names.indexOf(SKIPPED);
  const asked = table.rows.filter(row => skipped === -1 || row[skipped].length === 0);
  const own = pool.runs.filter(({ runId }) => {
    const workflow = sessions?.get(runId)?.workflow;
    return request.verb === undefined || workflow === undefined || workflow === request.workflow;
  });
  const inOrder = whole && own.length === asked.length, used = new Set<string>(), names = asked.map(([name]) => lineText(name));
  const ofName = (name: string) => own.filter(({ runId, label }) => (sessions?.get(runId)?.label ?? label) === name);
  const started = names.filter((name, at) => inOrder || ofName(name).length > names.slice(0, at).filter(earlier => earlier === name).length);
  const rows = table.rows.map(row => {
    const at = asked.indexOf(row), name = lineText(row[0]);
    if (at === -1 || names.indexOf(name) !== names.lastIndexOf(name)) return row;
    const run = inOrder ? own[at] : only(ofName(name));
    if (run === undefined) return row;
    used.add(run.runId);
    return [runCell(name, sessions?.get(run.runId)), ...row.slice(1)];
  });
  pool.runs = pool.runs.filter(({ runId }) => !used.has(runId));
  return { table: { ...table, rows }, count: started.length };
}

export type ApprovalBlock = SaidPart | Readonly<{ kind: "table"; table: ReplyTable; facts: readonly AssistantProposalFact[] }> | Readonly<{ kind: "facts"; facts: readonly AssistantProposalFact[] }>;
type Step = Readonly<{ request: Request; table: ReplyTable | undefined; facts: readonly AssistantProposalFact[]; lines: string[]; rest: SaidPart[] }>;

const SAVES_NOTHING = "Saves nothing.";
const isTitle = (part: SaidPart) => part.kind === "text" && part.runs.at(-1)?.kind === "bold";

function readSteps(said: readonly SaidPart[], placed: ReadonlyMap<AssistantReplyPart, ServedStep>): { before: SaidPart[]; steps: Step[] } {
  const before: SaidPart[] = [], steps: Step[] = [];
  let own = false;
  said.forEach((part, at) => {
    const served = placed.get(part), next = said.at(at + 1), step = steps.at(-1), line = plainLine(part);
    if (served !== undefined) {
      own = true;
      steps.push({ request: requestOf(served), table: next?.kind === "bullets" ? namedTable(next.items, { fallback: "Request" }) : undefined,
        facts: served.facts ?? [], lines: served.dryRun && served.facts === undefined ? [SAVES_NOTHING] : [], rest: [] });
      return;
    }
    if (step === undefined) {
      before.push(part);
      return;
    }
    if (isTitle(part)) own = false;
    if (!own) step.rest.push(part);
    else if (line === undefined) {
      if (!placed.has(said[at - 1])) before.push(part);
      else if (step.table === undefined) step.rest.push(part);
    } else if (!step.facts.some(fact => fact.line === line)) step.lines.push(line);
  });
  return { before, steps };
}

const sentence = (line: string) => /[.?!]$/u.test(line) ? line : `${line.replace(" · ", ": ")}.`;

type Asking = Readonly<{ open: boolean; ask: string | undefined; name: string | undefined }>;

function stepTitle({ request, table }: Step, started: number, name: string | undefined): string {
  const skipped = table?.names.indexOf(SKIPPED) ?? -1, total = table?.rows.filter(row => skipped === -1 || row[skipped].length === 0).length ?? 0;
  const people = table === undefined || total === 0 ? "" : counted(table, total);
  if (started > 0) return startedTitle(request, started === total ? "" : ` for ${String(started)} of ${people}`);
  const target = request.verb === undefined || people === "" ? "" : ` for ${people}`;
  return name === undefined ? askedTitle(request, target) : `${name}${namedTitle(request, target)}`;
}

function stepBlocks(step: Step, { open, ask, name }: Asking, pool: Pool): ApprovalBlock[] {
  const { facts, rest } = step, linked = step.table && linkRows(step.table, step.request, pool);
  const note = [...step.lines.map(sentence), ask].filter(Boolean).join(" ");
  const said = stepTitle(step, linked?.count ?? 0, name), title = `${said}${name !== undefined ? note === "" ? "" : "." : open ? "?" : note === "" ? "" : "."}`;
  if (linked) return [{ kind: "table", table: { ...linked.table, title, note }, facts }, ...rest];
  return [{ kind: "text", runs: [{ kind: "bold", text: title }, ...(note === "" ? [] : [{ kind: "plain" as const, text: ` ${note}` }])] }, ...rest,
    ...(facts.length === 0 ? [] : [{ kind: "facts" as const, facts }])];
}

function withAsk(before: readonly SaidPart[], ask: string | undefined): readonly SaidPart[] {
  const question = plainLine(before.at(-1));
  if (ask === undefined) return before;
  return question === undefined ? [...before, plainText(ask)] : [...before.slice(0, -1), plainText(`${question} ${ask}`)];
}

function planLead(ask: string, count: number | undefined): SaidPart {
  return { kind: "text", runs: [{ kind: "bold", text: count === undefined ? "Start these steps?" : `Start these ${String(count)} steps?` }, { kind: "plain", text: ` ${ask}` }] };
}

function askedBlocks(before: readonly SaidPart[], steps: readonly Step[], asking: Pick<Asking, "open" | "ask"> & { served: boolean }, pool: Pool): ApprovalBlock[] {
  const { open, ask, served } = asking;
  if (steps.length === 0) return [...withAsk(before, ask)];
  if (ask === undefined || steps.length === 1) return [...before, ...steps.flatMap(step => stepBlocks(step, { open, ask, name: undefined }, pool))];
  const numbered = !before.some(part => part.kind === "bullets" && part.start !== undefined);
  return [...before, planLead(ask, served ? steps.length : undefined), ...steps.flatMap((step, index) =>
    stepBlocks(step, { open, ask: undefined, name: numbered ? `${String(index + 1)}. ` : "" }, pool))];
}

export function approvalView({ said, request, placed }: Pick<SplitProposal, "said" | "request" | "placed">, proposal: ReplyProposal, sessions: Sessions | undefined) {
  const open = proposal.state === "open", started = proposal.state === "answered" ? proposal.started : undefined;
  const pool: Pool = { runs: started?.runs ?? [], whole: started?.whole === true, sessions };
  const { before, steps } = readSteps(said, placed), served = open ? proposal.plan?.ask : undefined;
  const ask = open ? served ?? plainLine(request) : undefined, blocks = askedBlocks(before, steps, { open, ask, served: served !== undefined }, pool);
  if (open && request !== undefined && ask === undefined) blocks.push(request);
  const linked = pool.runs.length < (started?.runs.length ?? 0);
  return { blocks: [...blocks, ...startedTables(pool.runs, sessions).map(table => ({ kind: "table" as const, table, facts: [] }))], linked };
}
