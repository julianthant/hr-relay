import { crossCheckNotice, renderSeparationsCrossCheck } from "./separations-cross-check-reply.js";
import { ASSISTANT_START_ROWS_MAX, type AssistantAcceptedTurn, type AssistantFailureCode, type AssistantM1ConversationWire, type AssistantReplyPart } from "../../models/dashboard/assistant.js";
import type { WorkbookLibraryEntry } from "../../models/dashboard/workbook-library.js";
import { collapseWhitespace, parseUsOrIsoDate } from "../../models/fields/cell-coercion.js";
import type { RunRecord } from "../../models/run/record.js";
import { UcpathCheckInput } from "../../models/workflows/ucpath-check/read-job-row.js";
import { EidSchema } from "../../rules/identity/ids.js";
import { resolveWorksheetRows } from "../../rules/spreadsheets/reference-rows.js";
import type { Clock } from "../../rules/time/clock.js";
import type { WorkbookLibraryService } from "../workbooks/workbook-library-service.js";
import { WorkbookLibraryError } from "../workbooks/workbook-library-error.js";
import { AssistantToolRefusal } from "./plugins/plugin.js";
import { SeparationsCrossCheckArguments } from "./plugins/sessions/index.js";
import type { AssistantReferenceTable } from "./references.js";
import type { createAssistantSessionAuthorization } from "./authorization.js";

const ROW_LIMIT = 200;
const FIELDS = ["eid", "fullName", "separationDate"] as const;
const normalize = (value: string) => collapseWhitespace(value).toLowerCase();
const position = (sheet: number, row: number) => `worksheet ${String(sheet)} data row ${String(row)}`;

export type CrossCheckFields = Readonly<{ eid: string; name: string; date: string }>;
export type CrossCheckRow = Readonly<{ position: string; fields: CrossCheckFields; dateKey: string }>;
export type CrossCheckResult = Readonly<{ state: "found"; fields: CrossCheckFields }> | Readonly<{ state: "not-found" | "multiple-matches" }>;
export type CrossCheckObservation = Readonly<{ row: CrossCheckRow; run: RunRecord;
  result: CrossCheckResult | Readonly<{ state: "unavailable"; code: AssistantFailureCode }> }>;
export type CrossCheckReply = Readonly<{ parts: AssistantReplyPart[]; modelText: string }>;

export interface CrossCheckPorts {
  workbooks(): Pick<WorkbookLibraryService, "catalog" | "createReferenceCapture" | "read">;
  runs: Readonly<{
    read(runId: string): RunRecord | undefined;
    result(runId: string, version: number): CrossCheckResult | null;
    observe(runId: string, listener: () => void): () => void;
    cancel(run: RunRecord): Promise<boolean>;
  }>;
  clock: Clock;
}

function separationsCrossCheckIntent(text: string) {
  const match = /^(?:please\s+)?(?:check|compare)\s+(?:the\s+)?(.+?)\s+(?:against|with)\s+UCPath\b\s*(.*?)\s*[.!?]?$/iu.exec(text.trim());
  if (match === null) return undefined;
  const choices = match[2].replace(/[.!?]$/u, "").trim();
  if (choices !== "" && !/^using worksheet \d+ data row \d+(?:, worksheet \d+ data row \d+)*$/iu.test(choices)) return undefined;
  return { title: normalize(match[1]), choices: choices === "" ? [] : normalize(choices.slice("using ".length)).split(", ") };
}

function selectCrossCheckWorkbook(ports: CrossCheckPorts, title: string): WorkbookLibraryEntry | CrossCheckReply {
  const matches = ports.workbooks().catalog().filter(entry => !entry.state.removed && normalize(entry.name) === title);
  if (matches.length !== 1) return crossCheckNotice(matches.length === 0
    ? "I couldn't find that workbook in the Spreadsheets library."
    : "More than one library workbook has that name. Use a unique workbook name to check it.");
  return matches[0];
}

function dateCell(value: unknown, readAt: string): { date: string; dateKey: string } | undefined {
  if (value === null || typeof value === "string" && /^(?:none)?$/iu.test(value.trim())) return { date: "None", dateKey: "None" };
  const date = typeof value === "string" ? value.trim() : typeof value === "object" && value !== null && "type" in value && value.type === "date"
    && "value" in value && typeof value.value === "string" ? value.value.slice(0, 10) : undefined;
  const dateKey = date === undefined ? null : parseUsOrIsoDate(date, readAt);
  if (dateKey !== null && date !== undefined) return { date, dateKey };
  return undefined;
}

type Capture = ReturnType<ReturnType<CrossCheckPorts["workbooks"]>["createReferenceCapture"]>;
function collectRows(snapshot: ReturnType<Capture>, index: number, readAt: string, byEid: Map<string, CrossCheckRow[]>) {
  for (const [offset, item] of snapshot.rows.entries()) {
    const location = position(index + 1, offset + 1), values = item.matches[0]?.values;
    const employeeId = values?.eid;
    const eid = EidSchema.safeParse(typeof employeeId === "number" ? String(employeeId) : typeof employeeId === "string" ? employeeId.trim() : undefined);
    const name = typeof values?.fullName === "string" ? values.fullName.trim() : "";
    const date = dateCell(values?.separationDate, readAt);
    if (!eid.success || name.length === 0 || date === undefined) return crossCheckNotice(`I couldn't check ${location} because it needs a valid EID, name and termination date.`);
    const row = { position: location, fields: { eid: eid.data, name, date: date.date }, dateKey: date.dateKey };
    const prior = byEid.get(row.fields.eid);
    if (prior === undefined) byEid.set(row.fields.eid, [row]);
    else prior.push(row);
  }
  return undefined;
}

function resolveRows(byEid: Map<string, CrossCheckRow[]>, selectedPositions: readonly string[]) {
  const requested = new Set(selectedPositions), result: CrossCheckRow[] = [];
  for (const copies of byEid.values()) {
    const resolved = resolveWorksheetRows(copies, row => row.fields);
    if (resolved.state === "resolved") result.push(resolved.row);
    if (resolved.state !== "ambiguous") continue;
    const chosen = copies.filter(row => requested.has(row.position));
    if (chosen.length !== 1) return crossCheckNotice(`To resolve the conflicting EID in ${copies.map(row => row.position).join(", ")}, ask again using one of those rows.`);
    requested.delete(chosen[0].position);
    result.push(chosen[0]);
  }
  return requested.size === 0 ? result : crossCheckNotice("A selected row does not match a conflicting tracker row.");
}

function currentTracker(entry: WorkbookLibraryEntry | undefined, selected: WorkbookLibraryEntry) {
  if (entry === undefined || entry.state.removed || entry.version !== selected.version || entry.state.revision !== selected.state.revision)
    return crossCheckNotice("The workbook changed while I was preparing the cross-check. Ask again to check the current content.");
  if (!["separations", "separations tracker"].includes(normalize(entry.type.name)) || entry.type.keyFieldId !== "eid"
    || FIELDS.some(field => !entry.type.fields.includes(field))) return crossCheckNotice("I can only cross-check a Separations tracker.");
  return entry;
}

export function readCrossCheckRows(ports: CrossCheckPorts, selected: WorkbookLibraryEntry,
  selectedPositions: readonly string[]): readonly CrossCheckRow[] | CrossCheckReply {
  const library = ports.workbooks(), candidate = library.catalog().find(candidate => candidate.libraryId === selected.libraryId);
  const entry = currentTracker(candidate, selected);
  if ("parts" in entry) return entry;
  const byEid = new Map<string, CrossCheckRow[]>();
  const read = library.createReferenceCapture(), readAt = ports.clock.now().toISOString();
  let rows = 0;
  try {
    const current = library.read(entry.libraryId);
    if (current.version !== entry.version) return crossCheckNotice("The workbook changed while I was preparing the cross-check. Ask again to check the current content.");
    const rowCount = current.workbook.sheets.reduce((count, sheet) => count + sheet.rows.length - (sheet.headerRow ?? 1), 0);
    if (rowCount > ROW_LIMIT) return crossCheckNotice(`This tracker has ${String(rowCount)} rows and a cross-check can check up to ${String(ROW_LIMIT)}.`);
    for (const [index, sheet] of current.workbook.sheets.entries()) {
      const snapshot = read({ kind: "selected-source", typeId: entry.type.id, keyFieldId: "eid", fields: [...FIELDS], writableFields: [],
        mode: "all", keys: [], libraryId: entry.libraryId, sheetId: sheet.id, expectedVersion: entry.version });
      rows += snapshot.rows.length;
      const error = collectRows(snapshot, index, readAt, byEid);
      if (error !== undefined) return error;
    }
  } catch (error) {
    if (error instanceof WorkbookLibraryError) return crossCheckNotice("I couldn't read the selected Separations tracker and its required columns.");
    throw error;
  }
  if (rows > ROW_LIMIT) return crossCheckNotice(`This tracker has ${String(rows)} rows and a cross-check can check up to ${String(ROW_LIMIT)}.`);
  if (rows === 0) return crossCheckNotice("This Separations tracker has no rows to check.");
  return resolveRows(byEid, selectedPositions);
}

async function waitForCheck(runs: CrossCheckPorts["runs"], runId: string, signal: AbortSignal): Promise<RunRecord | undefined> {
  for (;;) {
    const current = runs.read(runId);
    if (current === undefined || current.lifecycle.state === "terminal" || signal.aborted) return current;
    let detach = () => {}, wake = () => {};
    try {
      await new Promise<void>(resolve => {
        wake = resolve;
        detach = runs.observe(runId, wake);
        signal.addEventListener("abort", wake, { once: true });
        if (signal.aborted || runs.read(runId)?.version !== current.version) wake();
      });
    } finally { detach(); signal.removeEventListener("abort", wake); }
  }
}

type CheckInput = Readonly<{
  rows: readonly CrossCheckRow[];
  start(entries: readonly string[]): Promise<readonly RunRecord[]>;
  runs: CrossCheckPorts["runs"];
  signal: AbortSignal;
  operatorStopped(): boolean;
  assertOwner(): void;
  progress(completed: number): void;
}>;
function admittedRow(admitted: RunRecord, members: Map<string, CrossCheckRow>) {
  const parsed = UcpathCheckInput.safeParse(admitted.input.parsed.value);
  const row = parsed.success ? members.get(parsed.data.emplId) : undefined;
  if (row === undefined || admitted.envelope.workflow !== "ucpath-check" || admitted.envelope.dryRun) throw new AssistantToolRefusal("ASSISTANT_READ_UNAVAILABLE");
  members.delete(row.fields.eid);
  return row;
}

async function observeCheck(input: CheckInput, admitted: RunRecord, members: Map<string, CrossCheckRow>,
  counts: { completed: number; stopUnconfirmed: number }): Promise<CrossCheckObservation | undefined> {
  const { runs, signal, operatorStopped } = input;
  const row = admittedRow(admitted, members);
  const runId = admitted.envelope.runId;
  let current = await waitForCheck(runs, runId, signal);
  input.assertOwner();
  if (operatorStopped() && current !== undefined && current.lifecycle.state !== "terminal") {
    if (!await runs.cancel(current)) counts.stopUnconfirmed++;
    input.assertOwner();
    current = runs.read(runId);
  }
  if (current?.lifecycle.state !== "terminal") return undefined;
  if (current.lifecycle.outcome !== "cancelled") input.progress(++counts.completed);
  if (current.lifecycle.outcome !== "done") return undefined;
  try {
    const result: CrossCheckObservation["result"] = runs.result(runId, current.version) ?? { state: "unavailable", code: "ASSISTANT_READ_UNAVAILABLE" };
    return { row, run: current, result };
  } catch (error) {
    if (!(error instanceof AssistantToolRefusal)) throw error;
    return { row, run: current, result: { state: "unavailable", code: error.code } };
  }
}

export async function runSeparationsCrossCheck(input: CheckInput) {
  const { rows, signal, operatorStopped } = input, observations: CrossCheckObservation[] = [];
  const limit = ASSISTANT_START_ROWS_MAX;
  const counts = { completed: 0, stopUnconfirmed: 0 };
  let startRefusal: AssistantFailureCode | undefined;
  for (let offset = 0; offset < rows.length && !signal.aborted; offset += limit) {
    const wave = rows.slice(offset, offset + limit), members = new Map(wave.map(row => [row.fields.eid, row]));
    let started: readonly RunRecord[];
    try { started = await input.start(wave.map(row => row.fields.eid)); }
    catch (error) {
      if (signal.aborted && (error === signal.reason || error instanceof DOMException && error.name === "AbortError")) break;
      if (!(error instanceof AssistantToolRefusal)) throw error;
      startRefusal = error.code;
      break;
    }
    input.assertOwner();
    const outcomes = await Promise.all(started.map(admitted => observeCheck(input, admitted, members, counts)));
    observations.push(...outcomes.flatMap(observation => observation === undefined ? [] : [observation]));
    if (members.size > 0) throw new AssistantToolRefusal("ASSISTANT_READ_UNAVAILABLE");
  }
  return { observations, stopped: operatorStopped(), startRefusal, stopUnconfirmed: counts.stopUnconfirmed };
}

export function prepareSeparationsCrossCheck(ports: CrossCheckPorts | undefined, message: string, references: AssistantReferenceTable) {
  const intent = ports === undefined ? undefined : separationsCrossCheckIntent(message);
  if (ports === undefined || intent === undefined) return undefined;
  const workbook = selectCrossCheckWorkbook(ports, intent.title);
  if ("parts" in workbook) return workbook;
  const workbookRef = references.issue("S", workbook.libraryId, workbook.name);
  return {
    prompt: `\n\nFor this tracker cross-check, call start_session once with workflow separations-cross-check and entries ["${workbookRef}"]. Relay runs the batch and provides the reply.`,
    async execute(parameters: unknown, turn: Readonly<{
      accepted: AssistantAcceptedTurn;
      start: ReturnType<typeof createAssistantSessionAuthorization>["start"] | undefined;
      signal: AbortSignal;
      stopped(): boolean;
      assertOwner(): void;
      assertCurrent(): void;
      progress(read: (() => NonNullable<AssistantM1ConversationWire["crossCheck"]>) | undefined): void;
    }>) {
      const batch = SeparationsCrossCheckArguments.safeParse(parameters), { start, signal, stopped } = turn;
      if (!batch.success || batch.data.entries[0] !== workbookRef || start === undefined) throw new AssistantToolRefusal("ASSISTANT_PROPOSAL_REFUSED");
      const rows = readCrossCheckRows(ports, workbook, intent.choices);
      if ("parts" in rows) return rows;
      let completed = 0;
      turn.progress(() => ({ messageId: turn.accepted.messageId, completed, total: rows.length, stopping: stopped(), label: "Cross-check · Separations tracker" }));
      try {
        const result = await runSeparationsCrossCheck({ rows, runs: ports.runs, signal, operatorStopped: stopped,
          assertOwner: turn.assertOwner, progress: count => { completed = count; },
          start: entries => start(turn.accepted, { workflowId: "ucpath-check", entries }, { approvalMode: "ask", signal, assertCurrent: turn.assertCurrent }) });
        return renderSeparationsCrossCheck(result, rows.length);
      } finally { turn.progress(undefined); }
    },
  };
}
