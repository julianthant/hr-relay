import type { AssistantReplyPart, AssistantSessionView } from "../../../models/dashboard/assistant.js";

export type Inline = Extract<AssistantReplyPart, { kind: "text" }>["runs"][number];
export type Runs = readonly Inline[];
export type SessionPart = Extract<AssistantReplyPart, { kind: "session" }>;
export type Sessions = ReadonlyMap<string, AssistantSessionView>;
type Bullets = Extract<AssistantReplyPart, { kind: "bullets" }>;
export type ReplyFact = Readonly<{ label: string; value: Runs }>;
export type ReplyTable = Readonly<{ title?: string; note?: string; names: readonly string[]; rows: readonly (readonly Runs[])[] }>;

export const SKIPPED = "Skipped";
export const EMPLOYEE_ID = "Employee ID";
const LABELLED = /^([^:·\n]{1,28}): +(.*)$/su;
const SHORT_LABEL = /^\S+(?: \S+){0,2} $/u;
const PERSON_NAME = /^[^,\d]+, [^,\d]+$/u;
const FILE_NAME = /\.[a-z\d]{2,5}$/iu;

const inlineText = (run: Inline) => run.kind === "value" ? run.value : run.kind === "link" ? run.label : run.text;
export const lineText = (runs: Runs) => runs.map(inlineText).join("");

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

function labelledTable(items: readonly Runs[]): ReplyTable | undefined {
  const records = every(items.map(runs => every(cells(runs).map(labelled))), 1);
  const names = records?.[0].map(({ label }) => label);
  if (records === undefined || names === undefined) return undefined;
  if (records.some(record => record.length !== names.length || record.some(({ label }, column) => label !== names[column]))) return undefined;
  return { names, rows: records.map(record => record.map(({ value }) => value)) };
}

type NamedRow = Readonly<{ first: Inline; rest: ReadonlyMap<string, Runs> }>;

function namedRow(runs: Runs, plainName: string): NamedRow | undefined {
  const [[first, ...others], ...rest] = cells(runs);
  if (first === undefined || first.kind === "plain" || first.kind === "failure" || others.length > 0) return undefined;
  const values = new Map<string, Runs>();
  for (const cell of rest) {
    if (cell.length === 0) continue;
    const read = fact(cell), value = read?.value ?? cell;
    const label = read === undefined ? cell.length === 1 && cell[0].kind === "link" ? "Run" : plainName : read.label === "EID" ? EMPLOYEE_ID : read.label;
    const held = values.get(label);
    values.set(label, held === undefined ? value : [...held, { kind: "plain", text: " · " }, ...value]);
  }
  return { first, rest: values };
}

function firstName(rows: readonly NamedRow[], fallback: string): string {
  const shown = rows.map(({ first }) => inlineText(first));
  if (rows.some(({ rest }) => rest.has(EMPLOYEE_ID)) || shown.every(text => PERSON_NAME.test(text))) return "Person";
  return shown.every(text => FILE_NAME.test(text)) ? "File" : fallback;
}

function withoutEid(row: NamedRow): NamedRow | undefined {
  const { first, rest } = row;
  return first.kind === "bold" && first.text.startsWith("EID ") ? { first: { ...first, text: first.text.slice(4) }, rest } : undefined;
}

export function namedTable(items: readonly Runs[], { plainName = "Details", fallback = "Name" }: Readonly<{ plainName?: string; fallback?: string }> = {}): ReplyTable | undefined {
  const read = every(items.map(runs => namedRow(runs, plainName)), 1);
  if (read === undefined) return undefined;
  const byId = every(read.map(withoutEid), 1), rows = byId ?? read;
  const names = [...new Set(rows.flatMap(({ rest }) => [...rest.keys()]))];
  return { names: [byId === undefined ? firstName(rows, fallback) : EMPLOYEE_ID, ...names],
    rows: rows.map(({ first, rest }) => [[first], ...names.map(name => rest.get(name) ?? [])]) };
}

const isRunLink = (runs: Runs) => runs.length === 1 && runs[0].kind === "link" && runs[0].target.kind === "run";

export function replyTable({ items, report }: Pick<Bullets, "items" | "report">): ReplyTable | undefined {
  const read = labelledTable(items);
  if (read !== undefined) return read;
  if (items.every(isRunLink)) return namedTable(items, { fallback: "Run" });
  return items.every(runs => cells(runs).length > 1) ? namedTable(items, report === undefined ? {} : { plainName: "Row" }) : undefined;
}

export function runCell(name: string, view: AssistantSessionView | undefined): Runs {
  return [view === undefined ? { kind: "bold", text: name } : { kind: "link", label: name, target: view.target }];
}

export function startedTables(parts: readonly SessionPart[], sessions: Sessions | undefined): ReplyTable[] {
  const groups = new Map<string | undefined, SessionPart[]>();
  for (const part of parts) {
    const workflow = sessions?.get(part.runId)?.workflow, held = groups.get(workflow);
    if (held === undefined) groups.set(workflow, [part]);
    else held.push(part);
  }
  return [...groups].map(([workflow, runs]) => {
    const labels = runs.map(({ runId, label }) => sessions?.get(runId)?.label ?? label);
    return { title: `Started ${workflow ?? (runs.length === 1 ? "a run" : `${String(runs.length)} runs`)}`, names: [labels.every(label => PERSON_NAME.test(label)) ? "Person" : "Run"],
      rows: runs.map(({ runId }, index) => [runCell(labels[index], sessions?.get(runId))]) };
  });
}
