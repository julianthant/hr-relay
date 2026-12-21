import type { AssistantFailureCode } from "../../models/dashboard/assistant.js";
import type { WorkbookLibraryEntry } from "../../models/dashboard/workbook-library.js";
import type { RunRecord } from "../../models/run/record.js";
import { EidSchema } from "../../rules/identity/ids.js";
import { WorkbookLibraryError } from "../workbooks/workbook-library-error.js";
import { runCheckBatch, type CheckRuns, type CheckTurn } from "./check-batch.js";
import { currentCheckWorkbook, normalizeCheckText, selectCheckWorkbook, WORKBOOK_CHANGED, worksheetRowPosition } from "./check-workbook.js";
import type { RelayFilingEvidence } from "./onbase-filing-evidence.js";
import { AssistantToolRefusal } from "./plugins/plugin.js";
import { WorksheetCheckArguments } from "./plugins/sessions/index.js";
import type { AssistantReferenceTable } from "./references.js";
import { crossCheckNotice } from "./separations-cross-check-reply.js";
import type { CrossCheckPorts } from "./separations-cross-check.js";
import { renderWorksheetCheck } from "./worksheet-check-reply.js";

const ROW_LIMIT = 200;
const REQUEST = /^(?:please\s+)?check\s+(?:the\s+)?(.+?)\s+for\s+emergency\s+contact\s+(?:documents?|files?|forms?|filings?)\s*(in\s+onbase|(?:filed|uploaded)\s+by\s+relay|)\s*[.!?]?$/iu;
const FILTER = /^(.+?)\s+where\s+(.+?)\s+is\s+(.+)$/iu;
const WORKSHEET = /^(.+?)\s+worksheet\s+(\d{1,3})$/iu;
const SOURCE_QUESTION = "Do you want OnBase checked for each employee's Emergency Contact document, or Relay's own filing records? Ask again ending with \"in OnBase\" or \"filed by Relay\".";
const PRESENCE_UNAVAILABLE = "Relay cannot check OnBase for Emergency Contact documents here. To check Relay's own filing records, ask again ending with \"filed by Relay\".";

type Source = "relay-filing" | "onbase-presence";
type Library = ReturnType<CrossCheckPorts["workbooks"]>;
type Sheet = ReturnType<Library["read"]>["workbook"]["sheets"][number];
type Snapshot = ReturnType<ReturnType<Library["createReferenceCapture"]>>;
type Cell = Snapshot["rows"][number]["matches"][number]["values"][string];
type Filter = Readonly<{ header: string; value: string }>;
type Presence = Readonly<{
  workflowId: string;
  entry(eid: string): string;
  admittedEid(run: RunRecord): string | undefined;
  runs: CheckRuns<Readonly<{ state: "found" | "not-found" | "uncertain" }>>;
}>;
type Subject = Readonly<{ eid: string; rows: readonly WorksheetSourceRow[] }>;
type Subjects = Readonly<{ subjects: readonly Subject[]; invalid: readonly WorksheetSourceRow[]; sourceRows: number; worksheet: number }>;
type Selection = Readonly<{ workbook: WorkbookLibraryEntry; sheet: Readonly<{ index: number; id: string }>; filter: Filter | undefined }>;

export type WorksheetSourceRow = Readonly<{ position: string; sheetId: string; rowId: string }>;
export type WorksheetCheckRow = Subject & Readonly<{ state: "found" | "not-found" | "uncertain" | "failed" | "unchecked"; run?: RunRecord }>;
export type WorksheetCheckOutcome = Omit<Subjects, "subjects"> & Readonly<{ source: Source; rows: readonly WorksheetCheckRow[];
  stopped: boolean; startRefusal: AssistantFailureCode | undefined; stopUnconfirmed: number }>;
export type WorksheetCheckPorts = CrossCheckPorts & Readonly<{
  filings?: (eids: ReadonlySet<string>) => ReadonlyMap<string, RelayFilingEvidence>;
  presence?: Presence;
}>;

function worksheetCheckIntent(text: string) {
  const request = REQUEST.exec(text.trim());
  if (request === null) return undefined;
  const filtered = FILTER.exec(request[1]), target = filtered === null ? request[1] : filtered[1];
  const numbered = WORKSHEET.exec(target), phrase = normalizeCheckText(request[2]);
  const source: Source | undefined = phrase === "" ? undefined : phrase.startsWith("in") ? "onbase-presence" : "relay-filing";
  return { title: normalizeCheckText(numbered === null ? target : numbered[1]), worksheet: numbered === null ? undefined : Number(numbered[2]), source,
    filter: filtered === null ? undefined : { header: normalizeCheckText(filtered[2]), value: normalizeCheckText(filtered[3]) } };
}

function selectWorksheet(workbook: WorkbookLibraryEntry, requested: number | undefined) {
  const count = workbook.worksheets.length, index = (requested ?? 1) - 1;
  if (requested === undefined && count > 1) return `This workbook has ${String(count)} worksheets. Ask again with the worksheet number, such as "worksheet 2".`;
  if (index < 0 || index >= count) return `This workbook has ${String(count)} worksheets and no worksheet ${String(index + 1)}.`;
  return { index, id: workbook.worksheets[index].id };
}

function cellText(value: Cell | undefined): string {
  if (value === null || value === undefined) return "";
  return typeof value === "object" ? value.value.slice(0, 10) : normalizeCheckText(String(value));
}

function filterField(sheet: Sheet, header: string): string | undefined {
  const fields = (sheet.columnBindings ?? []).flatMap(binding => binding.fieldId !== null && binding.basis !== "unmapped"
    && normalizeCheckText(binding.sourceHeader) === header ? [binding.fieldId] : []);
  return fields.length === 1 ? fields[0] : undefined;
}

function collectSubjects(snapshot: Snapshot, worksheet: number, filter: Readonly<{ field: string; value: string }> | undefined): Subjects {
  const byEid = new Map<string, WorksheetSourceRow[]>(), invalid: WorksheetSourceRow[] = [];
  let sourceRows = 0;
  for (const [offset, item] of snapshot.rows.entries()) {
    const match = item.matches[0];
    if (filter !== undefined && cellText(match.values[filter.field]) !== filter.value) continue;
    sourceRows++;
    const row = { position: worksheetRowPosition(worksheet, offset + 1), sheetId: match.sheetId, rowId: match.rowId };
    const eid = EidSchema.safeParse(cellText(match.values.eid)), prior = eid.success ? byEid.get(eid.data) : undefined;
    if (!eid.success) invalid.push(row);
    else if (prior === undefined) byEid.set(eid.data, [row]);
    else prior.push(row);
  }
  return { subjects: [...byEid].map(([eid, rows]) => ({ eid, rows })), invalid, sourceRows, worksheet };
}

function readSubjects(ports: WorksheetCheckPorts, { workbook, sheet: selected, filter }: Selection): Subjects | string {
  const library = ports.workbooks();
  const entry = currentCheckWorkbook(library.catalog().find(candidate => candidate.libraryId === workbook.libraryId), workbook);
  if (entry === undefined) return WORKBOOK_CHANGED;
  try {
    const current = library.read(entry.libraryId), sheet = current.workbook.sheets[selected.index];
    if (current.version !== entry.version || sheet?.id !== selected.id) return WORKBOOK_CHANGED;
    const total = sheet.rows.length - (sheet.headerRow ?? 1);
    if (total > ROW_LIMIT) return `This worksheet has ${String(total)} rows and a check can read up to ${String(ROW_LIMIT)}.`;
    const field = filter === undefined ? undefined : filterField(sheet, filter.header);
    if (filter !== undefined && field === undefined) return "I couldn't find one mapped column with that header in the worksheet. Ask again with a mapped column header.";
    const active = filter !== undefined && field !== undefined ? { field, value: filter.value } : undefined;
    const snapshot = library.createReferenceCapture()({ kind: "selected-source", typeId: entry.type.id, keyFieldId: "eid",
      fields: [...new Set(["eid", ...(active === undefined ? [] : [active.field])])], writableFields: [], mode: "all", keys: [],
      libraryId: entry.libraryId, sheetId: sheet.id, expectedVersion: entry.version });
    return collectSubjects(snapshot, selected.index + 1, active);
  } catch (error) {
    if (error instanceof WorkbookLibraryError) return "I couldn't read a mapped Employee ID column in that worksheet.";
    throw error;
  }
}

function checkFilings(filings: NonNullable<WorksheetCheckPorts["filings"]>, { subjects, ...read }: Subjects): WorksheetCheckOutcome {
  const evidence = filings(new Set(subjects.map(subject => subject.eid)));
  const rows = subjects.map((subject): WorksheetCheckRow => {
    const found = evidence.get(subject.eid);
    return found === undefined ? { ...subject, state: "not-found" } : { ...subject, state: found.state, run: found.run };
  });
  return { ...read, source: "relay-filing", rows, stopped: false, startRefusal: undefined, stopUnconfirmed: 0 };
}

async function checkPresence(source: Presence, { subjects, ...read }: Subjects, turn: CheckTurn): Promise<WorksheetCheckOutcome> {
  const { start, signal, stopped } = turn;
  if (start === undefined) throw new AssistantToolRefusal("ASSISTANT_PROPOSAL_REFUSED");
  if (subjects.length === 0) return { ...read, source: "onbase-presence", rows: [], stopped: false, startRefusal: undefined, stopUnconfirmed: 0 };
  let completed = 0;
  turn.progress(() => ({ messageId: turn.accepted.messageId, completed, total: subjects.length, stopping: stopped(), label: "Worksheet check · Emergency Contact" }));
  try {
    const batch = await runCheckBatch({ rows: subjects, key: subject => subject.eid, runs: source.runs, signal, operatorStopped: stopped,
      admittedKey: run => run.envelope.workflow === source.workflowId && !run.envelope.dryRun ? source.admittedEid(run) : undefined,
      assertOwner: turn.assertOwner, progress: count => { completed = count; },
      start: eids => start(turn.accepted, { workflowId: source.workflowId, entries: eids.map(eid => source.entry(eid)) },
        { approvalMode: "ask", signal, assertCurrent: turn.assertCurrent }) });
    const settled = new Map<string, WorksheetCheckRow>();
    for (const { row, run, result } of batch.observations) settled.set(row.eid, { ...row, run, state: result.state === "unavailable" ? "failed" : result.state });
    for (const { row, run } of batch.failed) settled.set(row.eid, { ...row, run, state: "failed" });
    const rows = subjects.map((subject): WorksheetCheckRow => settled.get(subject.eid) ?? { ...subject, state: "unchecked" });
    return { ...read, source: "onbase-presence", rows, stopped: batch.stopped, startRefusal: batch.startRefusal, stopUnconfirmed: batch.stopUnconfirmed };
  } finally { turn.progress(undefined); }
}

function sourceCheck({ filings, presence }: WorksheetCheckPorts, source: Source | undefined): string | ((read: Subjects, turn: CheckTurn) => Promise<WorksheetCheckOutcome>) {
  if (source === undefined) return SOURCE_QUESTION;
  if (source === "onbase-presence") return presence === undefined ? PRESENCE_UNAVAILABLE : (read: Subjects, turn: CheckTurn) => checkPresence(presence, read, turn);
  return filings === undefined ? "Relay's filing records are not available to check." : (read: Subjects) => Promise.resolve(checkFilings(filings, read));
}

export function prepareWorksheetCheck(ports: WorksheetCheckPorts | undefined, message: string, references: AssistantReferenceTable) {
  const intent = ports === undefined ? undefined : worksheetCheckIntent(message);
  if (ports === undefined || intent === undefined) return undefined;
  const check = sourceCheck(ports, intent.source);
  if (typeof check === "string") return crossCheckNotice(check);
  const workbook = selectCheckWorkbook(ports.workbooks().catalog(), intent.title);
  if (typeof workbook === "string") return crossCheckNotice(workbook);
  const sheet = selectWorksheet(workbook, intent.worksheet);
  if (typeof sheet === "string") return crossCheckNotice(sheet);
  const workbookRef = references.issue("S", workbook.libraryId, workbook.name);
  return {
    prompt: `\n\nFor this worksheet check, call start_session once with workflow worksheet-check and entries ["${workbookRef}"]. Relay runs the check locally and provides the reply.`,
    async execute(parameters: unknown, turn: CheckTurn) {
      const batch = WorksheetCheckArguments.safeParse(parameters);
      if (!batch.success || batch.data.entries[0] !== workbookRef) throw new AssistantToolRefusal("ASSISTANT_PROPOSAL_REFUSED");
      const read = readSubjects(ports, { workbook, sheet, filter: intent.filter });
      if (typeof read === "string") return crossCheckNotice(read);
      if (read.sourceRows === 0) return crossCheckNotice("No rows in that worksheet match, so there is nothing to check.");
      return renderWorksheetCheck(await check(read, turn));
    },
  };
}
