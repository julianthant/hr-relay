import type { z } from "zod";
import { AuthorityTableNameSchema, type TableName } from "../../../../models/config/authority.js";
import { CalendarStoreQuerySchema, CalendarWireSchema, type CalendarWire } from "../../../../models/dashboard/calendar.js";
import { RunSearchRebuildRequestSchema } from "../../../../models/dashboard/search-index.js";
import type { readSingletonImage } from "../authority-change-admission.js";
import { AuthoritySchemaInspectionSchema, type AuthorityMetaSchema } from "../authority-connection.js";
import { tableClassification } from "../migrations.js";
import type { createRunSearchIndex } from "../run-search-index.js";
import type { createRunSummaries } from "../run-summaries.js";

type SummaryQueries = ReturnType<typeof createRunSummaries>;
type ChangePosition = Readonly<{ changeLogSeq: number; schemaCookie: number }>;

export type RunSummaryReadState = {
  summaries?: SummaryQueries;
  calendar?: { position: ChangePosition; entries: Map<string, CalendarWire> };
};

export type RunSummaryReadConnection = Readonly<{
  state: RunSummaryReadState;
  createSummaries(): SummaryQueries;
  authorityReadSnapshot<T>(read: () => T): T;
  validateSources(): void;
  getMeta(): z.infer<typeof AuthorityMetaSchema>;
  mode(): "authority" | "projection" | "read" | undefined;
  searchState(): ReturnType<typeof readSingletonImage>["search_state"];
  capturedPosition(): ChangePosition;
  changeReaderAvailable(): boolean;
  calendarIntervalClear(from: number, through: number): boolean;
  project<T>(run: () => T, searchValidation?: "none" | "progress"): T;
  runSearch(): Pick<ReturnType<typeof createRunSearchIndex>, "register" | "rebuild">;
  now(): string;
  assertOpen(): void;
  tableNames(): TableName[];
  readIntPragma(name: "application_id" | "foreign_keys" | "synchronous" | "busy_timeout"): number;
  readTextPragma(name: "journal_mode"): string;
}>;

export function getRunSummaries(connection: Pick<RunSummaryReadConnection, "state" | "createSummaries">): SummaryQueries {
  return connection.state.summaries ??= connection.createSummaries();
}

type SummaryRead = Pick<RunSummaryReadConnection, "state" | "createSummaries" | "authorityReadSnapshot" | "validateSources" | "getMeta">;

export function summaryWorkflows(connection: SummaryRead) {
  return connection.authorityReadSnapshot(() => {
    connection.validateSources();
    connection.getMeta();
    return getRunSummaries(connection).workflows();
  });
}

export function queryRunSummaries(connection: SummaryRead, query: Parameters<SummaryQueries["query"]>[1]) {
  return connection.authorityReadSnapshot(() => {
    connection.validateSources();
    return getRunSummaries(connection).query(connection.getMeta().authorityGeneration, query);
  });
}


export function runSummaryReadPosition(
  connection: Pick<RunSummaryReadConnection, "mode" | "validateSources" | "getMeta" | "searchState" | "capturedPosition">,
) {
  if (connection.mode() !== "read") return undefined;
  connection.validateSources();
  return { authorityGeneration: connection.getMeta().authorityGeneration, searchState: connection.searchState(), ...connection.capturedPosition() };
}

export function queryRunCalendar(
  connection: SummaryRead & Pick<RunSummaryReadConnection, "mode" | "changeReaderAvailable" | "calendarIntervalClear" | "capturedPosition">,
  query: Parameters<SummaryQueries["calendar"]>[1],
) {
  return connection.authorityReadSnapshot(() => {
    connection.validateSources();
    const authorityGeneration = connection.getMeta().authorityGeneration;
    const read = () => getRunSummaries(connection).calendar(authorityGeneration, query);
    if (connection.mode() !== "read" || !connection.changeReaderAvailable()) return read();
    const { month, day, today } = CalendarStoreQuerySchema.parse(query);
    const key = `${month}|${day}|${today}`;
    const position = connection.capturedPosition();
    const previous = connection.state.calendar;
    const entries = previous !== undefined && previous.position.schemaCookie === position.schemaCookie
      && connection.calendarIntervalClear(previous.position.changeLogSeq, position.changeLogSeq)
      ? previous.entries : new Map<string, CalendarWire>();
    connection.state.calendar = { position, entries };
    const cached = entries.get(key);
    if (cached !== undefined) return CalendarWireSchema.parse({ ...cached, authorityGeneration });
    const wire = read();
    if (entries.size >= 4) {
      const oldest = entries.keys().next().value;
      if (oldest !== undefined) entries.delete(oldest);
    }
    entries.set(key, structuredClone(wire));
    return wire;
  });
}


export function readRunSummaries(connection: SummaryRead) {
  return connection.authorityReadSnapshot(() => {
    connection.validateSources();
    return getRunSummaries(connection).read(connection.getMeta().authorityGeneration);
  });
}

export function registerRunSearchDeclarations(
  connection: Pick<RunSummaryReadConnection, "project" | "runSearch" | "now">, input: unknown,
): void {
  connection.project(() => { connection.runSearch().register(input, connection.now()); });
}

export function rebuildRunSearchIndex(
  connection: Pick<RunSummaryReadConnection, "project" | "runSearch" | "now" | "getMeta">, input: unknown,
) {
  const request = RunSearchRebuildRequestSchema.parse(input);
  return connection.project(() => connection.runSearch().rebuild(request, connection.getMeta().authorityGeneration, connection.now()), request.restart ? "none" : "progress");
}


export function inspectSchema(
  connection: Pick<RunSummaryReadConnection, "assertOpen" | "getMeta" | "tableNames" | "readIntPragma" | "readTextPragma">,
): z.infer<typeof AuthoritySchemaInspectionSchema> {
  connection.assertOpen();
  const meta = connection.getMeta();
  const names = connection.tableNames();
  return AuthoritySchemaInspectionSchema.parse({
    applicationId: connection.readIntPragma("application_id"),
    schemaVersion: meta.schemaVersion,
    authorityGeneration: meta.authorityGeneration,
    pragmas: {
      journalMode: connection.readTextPragma("journal_mode"),
      foreignKeys: connection.readIntPragma("foreign_keys"),
      synchronous: connection.readIntPragma("synchronous"),
      busyTimeoutMs: connection.readIntPragma("busy_timeout"),
    },
    tables: names.map((name) => ({ name, classification: tableClassification(AuthorityTableNameSchema.parse(name)) })),
  });
}
