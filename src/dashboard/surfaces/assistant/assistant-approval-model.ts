import type { ReplyProposal, SaidPart } from "./assistant-reply-parts-model.js";
import { EMPLOYEE_ID, lineText, namedTable, runCell, SKIPPED, startedTables, type ReplyFact, type ReplyTable, type SessionPart, type Sessions } from "./assistant-table-model.js";

const BROWSER_LINE = /^Runs in a (hidden|visible) browser, screenshots (on|off)\.$/u;
const SAVES = "Runs for real and saves.", READS = "Reads data and saves nothing.", DRY_LEAD = "Dry run, saves nothing.";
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

function askedTitle({ label, verb, workflow, dryRun, lead }: Request, target: string, open: boolean): string {
  const dry = { Start: `Start a dry run of ${workflow}`, Rerun: `Rerun ${workflow} as a dry run` };
  const said = `${lead === "" ? "" : `${lead} `}${!dryRun ? label : verb === undefined ? `${label} as a dry run` : dry[verb]}${target}`;
  if (!open) return said;
  return `${said}?${dryRun ? " Saves nothing." : ""}`;
}

function startedTitle({ verb, workflow, dryRun }: Request, target: string): string {
  const what = verb === "Rerun" ? dryRun ? `a dry rerun of ${workflow}` : `a rerun of ${workflow}` : dryRun ? `a dry run of ${workflow}` : workflow;
  return `Started ${what}${target}`;
}

type Pool = { runs: readonly SessionPart[]; readonly whole: boolean; readonly sessions: Sessions | undefined };

function linkRows(table: ReplyTable, request: Request, pool: Pool): { table: ReplyTable; count: number } {
  const { sessions, whole } = pool, skipped = table.names.indexOf(SKIPPED);
  const asked = table.rows.filter(row => skipped === -1 || row[skipped].length === 0);
  const own = pool.runs.filter(({ runId }) => {
    const workflow = sessions?.get(runId)?.workflow;
    return request.verb === undefined || workflow === undefined || workflow === request.workflow;
  });
  const inOrder = whole && own.length === asked.length, used = new Set<string>();
  const rows = table.rows.map(row => {
    const at = asked.indexOf(row), name = lineText(row[0]);
    const run = at === -1 ? undefined : inOrder ? own[at] : own.find(({ runId, label }) => !used.has(runId) && (sessions?.get(runId)?.label ?? label) === name);
    if (run === undefined) return row;
    used.add(run.runId);
    return [runCell(name, sessions?.get(run.runId)), ...row.slice(1)];
  });
  pool.runs = pool.runs.filter(({ runId }) => !used.has(runId));
  return { table: { ...table, rows }, count: used.size };
}

export type ApprovalBlock = SaidPart | Readonly<{ kind: "table"; table: ReplyTable }>;

function approvalTable(request: Request, table: ReplyTable, proposal: ReplyProposal, pool: Pool): ReplyTable {
  const skipped = table.names.indexOf(SKIPPED), total = table.rows.filter(row => skipped === -1 || row[skipped].length === 0).length;
  const linked = linkRows(table, request, pool), target = total === 0 ? "" : ` for ${counted(table, total)}`;
  if (linked.count === 0) return { ...table, title: askedTitle(request, request.verb === undefined ? "" : target, proposal.state === "open") };
  const part = linked.count === total ? "" : ` for ${String(linked.count)} of ${counted(table, total)}`;
  return { ...linked.table, title: startedTitle(request, part) };
}

function approvalBlocks(said: readonly SaidPart[], proposal: ReplyProposal, pool: Pool): ApprovalBlock[] {
  const blocks: ApprovalBlock[] = [];
  let request: Request | undefined;
  said.forEach((part, at) => {
    const next = said.at(at + 1), read = requestOf(part);
    if (read !== undefined) {
      const listed = next?.kind === "bullets" && namedTable(next.items, { fallback: "Request" }) !== undefined;
      request = listed ? read : undefined;
      if (!listed) blocks.push({ kind: "text", runs: [{ kind: "bold", text: askedTitle(read, "", proposal.state === "open") }] });
      return;
    }
    const table = request !== undefined && part.kind === "bullets" ? namedTable(part.items, { fallback: "Request" }) : undefined;
    blocks.push(request === undefined || table === undefined ? part : { kind: "table", table: approvalTable(request, table, proposal, pool) });
    request = undefined;
  });
  return blocks;
}

export function approvalView(said: readonly SaidPart[], request: SaidPart | undefined, proposal: ReplyProposal, sessions: Sessions | undefined) {
  const lines = said.map(plainLine), asked = plainLine(request);
  const named = asked === undefined ? undefined : nameEffect(asked, lines.filter(line => line !== undefined).filter(line => isEffect(line)));
  const shown = said.filter((_, at) => {
    const line = lines[at];
    return line === undefined || !BROWSER_LINE.test(line) && (named === undefined || !isEffect(line));
  });
  const started = proposal.state === "answered" ? proposal.started : undefined;
  const pool: Pool = { runs: started?.runs ?? [], whole: started?.whole === true, sessions };
  const blocks = approvalBlocks(shown, proposal, pool), linked = pool.runs.length < (started?.runs.length ?? 0);
  return { blocks: [...blocks, ...startedTables(pool.runs, sessions).map(table => ({ kind: "table" as const, table }))],
    linked, browser: browserFact(lines), ask: named ?? asked };
}
