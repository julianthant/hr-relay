import type { ReplyProposal, SaidPart } from "./assistant-reply-parts-model.js";
import { EMPLOYEE_ID, lineText, namedTable, runCell, SKIPPED, startedTables, type ReplyTable, type SessionPart, type Sessions } from "./assistant-table-model.js";

const BROWSER_LINE = /^Runs in a (hidden|visible) browser, screenshots (on|off)\.$/u;
const DRY_LEAD = "Dry run, saves nothing.", DRY_LINE = /^Stops before the commit(?:: .+)?\.$/u;
const SAYS = { saves: "Saves.", nothing: "Saves nothing." } as const;
type Effect = keyof typeof SAYS;
const LINE_EFFECT = new Map<string, Effect>([["Runs for real and saves.", "saves"], ["Reads data and saves nothing.", "nothing"]]);
const effectOf = (line: string): Effect | undefined => DRY_LINE.test(line) ? "nothing" : LINE_EFFECT.get(line);
const plainText = (text: string): SaidPart => ({ kind: "text", runs: [{ kind: "plain", text }] });
const plainLine = (part: SaidPart | undefined) => part?.kind === "text" && part.runs.length === 1 && part.runs[0].kind === "plain" ? part.runs[0].text : undefined;

type Request = Readonly<{ label: string; verb: "Start" | "Rerun" | undefined; workflow: string; dryRun: boolean; lead: string }>;

function requestOf(part: SaidPart): Request | undefined {
  if (part.kind !== "text") return undefined;
  const title = part.runs.at(-1), before = part.runs.slice(0, -1);
  if (title?.kind !== "bold" || !before.every(run => run.kind === "plain")) return undefined;
  const lead = lineText(before).trim(), label = title.text, dryRun = lead === DRY_LEAD;
  const verb = (["Start", "Rerun"] as const).find(candidate => label.startsWith(`${candidate} `));
  return { label, verb, workflow: verb === undefined ? label : label.slice(verb.length + 1), dryRun, lead: dryRun ? "" : lead };
}

const NOUNS: Readonly<Record<string, readonly [string, string]>> = { Person: ["person", "people"], [EMPLOYEE_ID]: ["person", "people"], File: ["file", "files"], Request: ["request", "requests"] };
const counted = (table: ReplyTable, count: number) => `${String(count)} ${NOUNS[table.names[0]][count === 1 ? 0 : 1]}`;

function askedTitle({ label, verb, workflow, dryRun, lead }: Request, target: string): string {
  const dry = { Start: `Start a dry run of ${workflow}`, Rerun: `Rerun ${workflow} as a dry run` };
  return `${lead === "" ? "" : `${lead} `}${!dryRun ? label : verb === undefined ? `${label} as a dry run` : dry[verb]}${target}`;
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

export type ApprovalBlock = SaidPart | Readonly<{ kind: "table"; table: ReplyTable }>;
type Step = Readonly<{ request: Request; table: ReplyTable | undefined; lines: string[]; rest: SaidPart[] }>;

function readSteps(said: readonly SaidPart[]): { before: SaidPart[]; steps: Step[] } {
  const before: SaidPart[] = [], steps: Step[] = [];
  said.forEach((part, at) => {
    const request = requestOf(part), next = said.at(at + 1), step = steps.at(-1), line = plainLine(part);
    if (request !== undefined) {
      steps.push({ request, table: next?.kind === "bullets" ? namedTable(next.items, { fallback: "Request" }) : undefined, lines: [], rest: [] });
    } else if (step === undefined) before.push(part);
    else if (line !== undefined) step.lines.push(line);
    else if (step.table === undefined || requestOf(said[at - 1]) === undefined) step.rest.push(part);
  });
  return { before, steps };
}

const stepEffect = ({ request, lines }: Step): Effect | undefined => lines.map(effectOf).find(effect => effect !== undefined) ?? (request.dryRun ? "nothing" : undefined);

function browserWords(lines: readonly string[], started = false): string {
  const read = lines.map(line => BROWSER_LINE.exec(line)).find(found => found !== null);
  return read && (!started || read[1] === "visible") ? ` with the browser ${read[1]} and ${read[2] === "on" ? "screenshots on" : "no screenshots"}` : "";
}

function askWords(asked: string, steps: readonly Step[]): string {
  const effects = steps.map(stepEffect), nothing = steps.length > 0 && effects.every(effect => effect === "nothing");
  const ends = effects.includes("saves") ? " and save" : nothing ? " and save nothing" : "";
  return asked.replace(/^(Reply yes to (?:start\b|[^,.]+))[^.]*\.$/u, "$1.").replace(/^Reply yes to approve these steps/u, `$&${ends}`);
}

const sentence = (line: string) => /[.?!]$/u.test(line) ? line : `${line.replace(" · ", ": ")}.`;

function stepTitle({ request, table, lines }: Step, started: number): string {
  const skipped = table?.names.indexOf(SKIPPED) ?? -1, total = table?.rows.filter(row => skipped === -1 || row[skipped].length === 0).length ?? 0;
  const people = table === undefined || total === 0 ? "" : counted(table, total);
  if (started > 0) return startedTitle(request, `${started === total ? "" : ` for ${String(started)} of ${people}`}${browserWords(lines, true)}`);
  return askedTitle(request, `${request.verb === undefined || people === "" ? "" : ` for ${people}`}${browserWords(lines)}`);
}

function stepNote(step: Step, open: boolean, ask: string | undefined): string {
  const effect = open ? stepEffect(step) : undefined, others = step.lines.filter(line => effectOf(line) === undefined && !BROWSER_LINE.test(line)).map(sentence);
  return [effect && SAYS[effect], ...others, ask].filter(Boolean).join(" ");
}

function stepBlocks(step: Step, { open, ask }: { open: boolean; ask: string | undefined }, pool: Pool): ApprovalBlock[] {
  const linked = step.table && linkRows(step.table, step.request, pool), note = stepNote(step, open, ask);
  const said = stepTitle(step, linked?.count ?? 0), title = `${said}${open ? "?" : note === "" ? "" : "."}`;
  if (linked) return [{ kind: "table", table: { ...linked.table, title, note } }, ...step.rest];
  return [{ kind: "text", runs: [{ kind: "bold", text: title }, ...(note === "" ? [] : [{ kind: "plain" as const, text: ` ${note}` }])] }, ...step.rest];
}

function withAsk(before: readonly SaidPart[], ask: string | undefined): readonly SaidPart[] {
  const question = plainLine(before.at(-1));
  if (ask === undefined) return before;
  return question === undefined ? [...before, plainText(ask)] : [...before.slice(0, -1), plainText(`${question} ${ask}`)];
}

export function approvalView(said: readonly SaidPart[], request: SaidPart | undefined, proposal: ReplyProposal, sessions: Sessions | undefined) {
  const open = proposal.state === "open", started = proposal.state === "answered" ? proposal.started : undefined;
  const pool: Pool = { runs: started?.runs ?? [], whole: started?.whole === true, sessions };
  const { before, steps } = readSteps(said), asked = open ? plainLine(request) : undefined, ask = asked === undefined ? undefined : askWords(asked, steps);
  const inTitle = steps.length === 1 && steps[0].rest.length === 0;
  const blocks: ApprovalBlock[] = [...withAsk(before, inTitle ? undefined : ask), ...steps.flatMap(step => stepBlocks(step, { open, ask: inTitle ? ask : undefined }, pool))];
  if (open && request !== undefined && asked === undefined) blocks.push(request);
  const linked = pool.runs.length < (started?.runs.length ?? 0);
  return { blocks: [...blocks, ...startedTables(pool.runs, sessions).map(table => ({ kind: "table" as const, table }))], linked };
}
