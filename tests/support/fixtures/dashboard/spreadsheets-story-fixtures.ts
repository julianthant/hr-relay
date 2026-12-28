import { DateOnlySchema, IsoInstantSchema, RunIdSchema, WorkflowIdSchema } from "../../../../src/rules/identity/ids.js";
import { createDashboardClient, type DashboardClient } from "../../../../src/dashboard/client/index.js";
import { WorkbookCloneRequestSchema, WorkbookLibraryActionSchema, WorkbookLibraryImportRequestSchema, projectWorkbookCompatibility, workbookLocalImportLibraryId, type WorkbookLibraryAction, type WorkbookLibraryEntry,
  type WorkbookLibraryState, type WorkbookLibrarySyncStatus, type WorkflowWorkbookRequirementInput } from "../../../../src/models/dashboard/workbook-library.js";
import { decodeEditableWorkbook, encodeEditableWorkbook, type EditableWorkbookWire, type WorkbookSummary, type WorkbookType } from "../../../../src/models/dashboard/workbooks.js";
import { copyColumnMapping } from "../../../../src/rules/spreadsheets/column-mapping.js";
import { cellText } from "../../../../src/rules/spreadsheets/cell-text.js";
const BASE_URL = "http://relay.story.test";
const SHAREPOINT_URL = "https://relay-audit-fixture-two-1.sharepoint.com/sites/people/Shared%20Documents/Roster.xlsx";
const at = (day: number) => IsoInstantSchema.parse(`2026-09-${String(day).padStart(2, "0")}T09:00:00.000Z`);
export type SheetsCatalogRead = "answer" | "never" | "fail" | "fail-once";
export type SheetsOpenRead = "answer" | "never" | "fail";
export type SheetsAction = "applied" | "refused" | "lost";
export type SheetsSave = "applied" | "refused";
export type SheetsSeed = "mixed" | "few" | "none" | "no-match" | "formulas" | "many" | "large" | "sync";
export interface SheetsStoryServerOptions {
  readonly seed?: SheetsSeed;
  readonly workflows?: readonly WorkflowWorkbookRequirementInput[];
  readonly catalog?: SheetsCatalogRead;
  readonly open?: SheetsOpenRead;
  readonly action?: SheetsAction;
  readonly sync?: "fail";
  readonly save?: SheetsSave;
  readonly recovery?: "setup" | "newer" | "retained";
  readonly add?: "running" | "refused" | "lost" | "duplicate";
  readonly beforeRequest?: (url: URL, init?: RequestInit) => void;
}
export interface SheetsStoryServer {
  readonly client: DashboardClient;
  readonly actions: readonly WorkbookLibraryAction[];
}
interface Seed {
  readonly id: string;
  readonly name: string;
  readonly tags?: readonly string[];
  readonly pinned?: boolean;
  readonly sharePoint?: boolean;
  readonly mapped?: boolean;
  readonly sheets?: number;
  readonly formulas?: boolean;
  readonly contentRevision?: number;
  readonly rows?: number;
  readonly sync?: WorkbookLibrarySyncStatus;
  readonly workflow?: { readonly id: string; readonly label: string };
}
const EMPLOYEE_IDS = ["10000001", "10000002", "10000003", "10000004", "10000000"] as const;
const HEADERS = ["Employee ID", "Name", "Notes"] as const;
const FIELDS = ["eid", "fullName", null] as const;
const TYPE: WorkbookType = { id: "local", name: "Local", keyFieldId: null, fields: [], defaultWorkbookId: null };
const WORKFLOWS: readonly WorkflowWorkbookRequirementInput[] = [{ id: "person-lookup", label: "Person Lookup", requiredWorkbookFields: ["eid"],
  workbookReference: { id: "roster", keyFieldId: "eid", mode: "keys", writableFields: [] } }];
const LONG_WORKSHEET = 11;
const worksheetName = (sheet: number): string => sheet === LONG_WORKSHEET ? "Fall quarter onboarding, Graduate Division" : `Sheet${sheet + 1}`;
function rowsOf(rows: number, version: number) {
  return [{ id: "header", cells: HEADERS.map(value => ({ value })) },
    ...Array.from({ length: rows }, (_, row) => ({ id: `row-${row}`, cells: [{ value: EMPLOYEE_IDS[(row + version) % EMPLOYEE_IDS.length] ?? "" }, { value: `Sample, Person ${row + 1}` }, { value: row % 2 === 0 ? "Active" : "" }] }))];
}
function workbookOf(seed: Seed, version: number): EditableWorkbookWire {
  return { name: seed.name, libraryId: seed.id, themes: [], hasFormulas: seed.formulas === true,
    sheets: Array.from({ length: seed.sheets ?? 1 }, (_, sheet) => {
      let rows: ReturnType<typeof rowsOf> | undefined;
      return { id: `sheet-${sheet + 1}`, name: worksheetName(sheet), width: HEADERS.length, hidden: [], headerRow: 1,
        columnBindings: HEADERS.map((sourceHeader, column) => { const mapped = seed.mapped !== false && sheet === 0 && FIELDS[column] !== null;
          return { id: `sheet-${sheet + 1}-column-${column}`, sourceColumn: column, sourceHeader, fieldId: mapped ? FIELDS[column] : null, basis: mapped ? "header" as const : "unmapped" as const }; }),
        get rows() { return (rows ??= rowsOf(seed.rows ?? 4, version)); } };
    }) };
}
interface Library { entry: WorkbookLibraryEntry; workbook: EditableWorkbookWire; createdAt: ReturnType<typeof at> }
function libraryOf(seed: Seed, index: number): Library {
  const version = seed.contentRevision ?? 1;
  const createdAt = at(index + 1);
  const origin: WorkbookLibraryState["origin"] = seed.workflow === undefined ? { kind: "local" }
    : { kind: "workflow" as const, runId: RunIdSchema.parse("7d1f4c2e-5a3b-4e6d-8f90-1a2b3c4d5e6f"), partitionDay: DateOnlySchema.parse("2026-09-20"), workflowId: WorkflowIdSchema.parse(seed.workflow.id), workflowLabel: seed.workflow.label, rowCount: seed.rows ?? 4, rowSubject: "person" };
  const state: WorkbookLibraryState = { libraryId: seed.id, revision: 1, origin, removed: false, pinned: seed.pinned ?? false, tags: [...seed.tags ?? []] };
  const entry: WorkbookLibraryEntry = { libraryId: seed.id, version, name: seed.name, updatedAt: at(index + version), worksheets: [{ id: "sheet-1", name: "Sheet1" }],
    rowCount: seed.rows ?? 4, metadata: { typeId: TYPE.id, sharePoint: seed.sharePoint === true ? { url: SHAREPOINT_URL, verifiedAt: at(index + 1) } : null }, type: TYPE, state,
    ...(seed.sync === undefined ? {} : { sync: seed.sync }) };
  return { entry, workbook: workbookOf(seed, version), createdAt };
}

const FAILED_SYNC: WorkbookLibrarySyncStatus = { state: "idle", lastFinishedAt: at(18), lastResult: "failed", lastFailureCode: "WORKBOOK_SYNC_IMPORT_FAILED" };
const SEEDS: Readonly<Record<SheetsSeed, readonly Seed[]>> = {
  mixed: [
    { id: "roster", name: "Department roster.xlsx", pinned: true, sharePoint: true, contentRevision: 3, tags: ["HR"] },
    { id: "linked", name: "Hiring tracker.xlsx", sharePoint: true, sync: FAILED_SYNC, tags: ["Hiring"] },
    { id: "plain", name: "Onboarding list.xlsx", tags: ["HR", "Onboarding"], sheets: 3 },
    { id: "unmapped", name: "Imported contacts.xlsx", mapped: false, rows: 2 },
    { id: "output", name: "Person Lookup results.xlsx", workflow: { id: "person-lookup", label: "Person Lookup" }, rows: 6 },
  ],
  few: [{ id: "plain", name: "Onboarding list.xlsx" }],
  large: [
    { id: "plain", name: "Onboarding list.xlsx", rows: 1200 },
    ...Array.from({ length: 10 }, (_, index) => ({ id: `roster-${index}`, name: `Student services and graduate division onboarding for the spring quarter, department ${index + 1}.xlsx` })),
  ],
  sync: [
    { id: "running", name: "New hires.xlsx", sharePoint: true, sync: { state: "running" } },
    { id: "new", name: "New roster.xlsx", sharePoint: true, sync: { state: "idle" } },
    { id: "failed", name: "Hiring tracker.xlsx", sharePoint: true, sync: FAILED_SYNC },
    { id: "done", name: "Team.xlsx", sharePoint: true, sync: { state: "idle", lastResult: "ok", lastFinishedAt: at(20) } },
  ],
  none: [],
  formulas: [{ id: "plain", name: "Onboarding list.xlsx", sheets: 3, formulas: true }],
  many: [{ id: "plain", name: "Onboarding list.xlsx", tags: ["HR", "Onboarding"], sheets: 20 }],
  "no-match": [{ id: "plain", name: "Onboarding list.xlsx" }],
};

const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const refusal = (code: string, message: string, status = 422): Response => json({ state: "error", code, message, retryable: false }, status);
const never = (): Promise<Response> => new Promise<Response>(() => undefined);

function sheetsState(options: SheetsStoryServerOptions, actions: WorkbookLibraryAction[]) {
  const { seed = "mixed", catalog = "answer", open = "answer", action = "applied", save = "applied" } = options;
  const libraries = new Map<string, Library>(SEEDS[seed].map((item, index) => [item.id, libraryOf(item, index)]));
  let created = 0;
  const entries = (): WorkbookLibraryEntry[] => [...libraries.values()].map(library => library.entry);
  const compatibility = () => projectWorkbookCompatibility(options.workflows ?? WORKFLOWS, entries().map(entry => ({ libraryId: entry.libraryId, version: entry.version,
    origin: entry.state.origin, removed: entry.state.removed,
    sheets: libraries.get(entry.libraryId)!.workbook.sheets.map(sheet => ({ id: sheet.id, name: sheet.name,
      mappings: (sheet.columnBindings ?? []).flatMap(binding => binding.fieldId === null || binding.basis === "unmapped" || binding.sourceColumn === null ? []
        : [{ fieldId: binding.fieldId, column: binding.sourceColumn, basis: binding.basis }]) })) })));
  const saved = (library: Library) => { const { entry } = library; const workbook = library.workbook;
    return { libraryId: entry.libraryId, version: entry.version, createdAt: library.createdAt, savedAt: entry.updatedAt, workbook }; };
  const summary = (library: Library): WorkbookSummary => { const record = saved(library);
    return { libraryId: record.libraryId, name: library.entry.name, typeId: TYPE.id, version: record.version, createdAt: record.createdAt, savedAt: record.savedAt, rowCount: library.entry.rowCount,
      sheets: decodeEditableWorkbook(record.workbook).sheets.map(sheet => ({ name: sheet.name, headerRow: sheet.headerRow ?? 1,
        columns: sheet.rows[(sheet.headerRow ?? 1) - 1].cells.map(cellText), ...(sheet.columnBindings === undefined ? {} : { columnBindings: sheet.columnBindings }) })) }; };
  const addLibrary = (name: string, from?: Library, stableId?: string): Library => {
    created += 1;
    const id = stableId ?? `added-${created}`;
    const library = libraryOf({ id, name, rows: from?.entry.rowCount ?? 4 }, 20 + created);
    libraries.set(id, library);
    return library;
  };
  return { options, catalog, open, action, save, libraries, actions, catalogReads: 0, entries, compatibility, saved, summary, addLibrary };
}
type SheetsState = ReturnType<typeof sheetsState>;

export function sheetsStoryServer(options: SheetsStoryServerOptions = {}): SheetsStoryServer {
  const actions: WorkbookLibraryAction[] = [];
  let state: SheetsState | undefined;
  const fetchImpl = async (url: string, init?: RequestInit): Promise<Response> => {
    state ??= sheetsState(options, actions);
    const request = new URL(url);
    options.beforeRequest?.(request, init);
    const { pathname } = request;
    const method = init?.method ?? "GET";
    const body: unknown = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    const catalog = catalogResponse(state, pathname);
    if (catalog) return catalog;
    if (method === "POST") {
      const added = addWorkbook(state, pathname, body);
      if (added) return added;
    }
    return workbookResponse(state, pathname, method, body);
  };
  const client = createDashboardClient({ baseUrl: BASE_URL, fetchImpl });
  return { client: options.recovery ? recoveryClient(client, options.recovery) : client, actions };
}

function apply(libraries: Map<string, Library>, library: Library, change: WorkbookLibraryAction["change"], request: WorkbookLibraryAction): WorkbookLibraryState {
  const { entry } = library;
  const state: WorkbookLibraryState = { ...entry.state, revision: request.expectedRevision + 1 };
  let next: WorkbookLibraryEntry = { ...entry, state };
  switch (change.kind) {
    case "pin": case "unpin": next = { ...next, state: { ...state, pinned: change.kind === "pin" } }; break;
    case "set-tags": next = { ...next, state: { ...state, tags: [...change.tags] } }; break;
    case "rename": next = { ...next, name: change.name }; break;
    case "link": next = { ...next, metadata: { ...entry.metadata, sharePoint: { url: change.url, verifiedAt: at(21) } } }; break;
    case "unlink": { const { sync: _sync, ...rest } = next; next = { ...rest, metadata: { ...entry.metadata, sharePoint: null } }; break; }
    case "sync": next = { ...next, sync: { state: "idle", lastFinishedAt: at(22), lastResult: "ok" } }; break;
    case "remove": next = { ...next, state: { ...state, removed: true } }; break;
    default: break;
  }
  library.entry = next;
  if (change.kind === "remove") libraries.delete(entry.libraryId);
  return next.state;
}

function catalogResponse(state: SheetsState, pathname: string) {
  const { catalog, entries, compatibility, libraries, summary } = state;
  if (pathname === "/api/v1/workbooks/catalog") {
    state.catalogReads += 1;
    if (catalog === "never") return never();
    if (catalog === "fail" || (catalog === "fail-once" && state.catalogReads === 1)) return refusal("DASHBOARD_READ_FAILED", "Could not read the library", 500);
    return json(entries());
  }
  if (pathname === "/api/v1/workbooks/compatibility") return catalog === "never" ? never() : json(compatibility());
  if (pathname === "/api/v1/workbooks/types") return json([TYPE]);
  if (pathname === "/api/v1/workbooks/list") return json([...libraries.values()].map(summary));
  return undefined;
}

function importWorkbook({ options, libraries, addLibrary, saved }: SheetsState, body: unknown) {
  const request = WorkbookLibraryImportRequestSchema.parse(body);
  if (options.add === "running") return never();
  if (options.add === "lost") throw new TypeError("Failed to fetch");
  if (options.add === "duplicate") return refusal("WORKBOOK_NAME_EXISTS", "The name is in use.");
  if ('workbook' in request) {
    if (options.add === "refused") return refusal("WORKBOOK_INVALID", "The library refused the spreadsheet.");
    const id = request.importId === undefined ? undefined : workbookLocalImportLibraryId(request.importId);
    const original = id === undefined ? undefined : libraries.get(id);
    if (original) return json({ workbook: saved(original) });
    const library = addLibrary(request.workbook.name, undefined, id);
    const { entry } = library;
    library.workbook = { ...request.workbook, libraryId: entry.libraryId };
    library.entry = { ...entry, state: { ...entry.state, tags: request.tags ?? [] },
      rowCount: request.workbook.sheets.reduce((count, sheet) => count + sheet.rows.length - (sheet.headerRow ?? 1), 0),
      worksheets: request.workbook.sheets.map(({ id, name }) => ({ id, name })) };
    return json({ workbook: saved(library) });
  }
  if (options.add === "refused") return refusal("WORKBOOK_SYNC_IMPORT_FAILED", "The downloaded file is not a supported workbook.");
  const library = addLibrary(request.name);
  return json({ workbook: saved(library) });
}

function addWorkbook(state: SheetsState, pathname: string, body: unknown) {
  if (pathname === "/api/v1/workbooks/import") return importWorkbook(state, body);
  const { options, libraries, addLibrary, saved } = state;
  if (pathname === "/api/v1/workbooks") {
    const { workbook } = body as { workbook: EditableWorkbookWire };
    if (options.add === "refused") return refusal("WORKBOOK_INVALID", "The library refused the spreadsheet.");
    const library = addLibrary(workbook.name);
    library.workbook = { ...workbook, libraryId: library.entry.libraryId };
    return json(saved(library));
  }
  const clone = /^\/api\/v1\/workbooks\/([^/]+)\/clone$/u.exec(pathname);
  if (clone !== null) {
    const source = libraries.get(decodeURIComponent(clone[1]));
    if (source === undefined || options.add === "refused") return refusal("WORKBOOK_NOT_FOUND", "That spreadsheet is no longer in the library.", 404);
    return json({ workbook: saved(addLibrary(WorkbookCloneRequestSchema.parse(body).name, source)) });
  }
  return undefined;
}

function workbookResponse(state: SheetsState, pathname: string, method: string, body: unknown) {
  const { libraries, actions, action, options } = state;
  const status = /^\/api\/v1\/workbooks\/([^/]+)\/library-actions\/([^/]+)$/u.exec(pathname);
  if (status !== null) return json({ state: "absent" });
  const act = /^\/api\/v1\/workbooks\/([^/]+)\/library-actions$/u.exec(pathname);
  if (act !== null && method === "POST") {
    const library = libraries.get(decodeURIComponent(act[1]));
    const request = WorkbookLibraryActionSchema.parse(body);
    actions.push(request);
    if (library === undefined || action === "refused" || (options.sync === "fail" && request.change.kind === "sync")) return refusal("WORKBOOK_SYNC_IMPORT_FAILED", "The change was refused.");
    if (action === "lost") throw new TypeError("Failed to fetch");
    const result = apply(libraries, library, request.change, request);
    return json({ libraryId: library.entry.libraryId, at: at(23), action: request, result });
  }
  return workbookContent(state, pathname, method, body);
}

function workbookContent(state: SheetsState, pathname: string, method: string, body: unknown) {
  const { libraries, save, saved, open } = state;
  const write = /^\/api\/v1\/workbooks\/([^/]+)\/(save|copy-mapping)$/u.exec(pathname);
  if (write !== null && method === "POST") {
    const library = libraries.get(decodeURIComponent(write[1]));
    if (library === undefined || save === "refused") return refusal("WORKBOOK_VERSION_CONFLICT", "This spreadsheet changed elsewhere.", 409);
    const request = body as { expectedVersion: number; workbook?: EditableWorkbookWire; worksheetId?: string };
    const workbook = request.workbook ?? encodeEditableWorkbook(copyColumnMapping(decodeEditableWorkbook(saved(library).workbook), request.worksheetId ?? ""));
    library.workbook = workbook;
    library.entry = { ...library.entry, version: request.expectedVersion + 1, updatedAt: at(24),
      state: { ...library.entry.state, revision: library.entry.state.revision + 1 } };
    return json(saved(library));
  }
  const read = /^\/api\/v1\/workbooks\/([^/]+)$/u.exec(pathname);
  if (read !== null && method === "GET") {
    if (open === "never") return never();
    const library = libraries.get(decodeURIComponent(read[1]));
    if (open === "fail" || library === undefined) return refusal("DASHBOARD_READ_FAILED", "Could not open the spreadsheet", 500);
    return json(saved(library));
  }
  return json({ code: "NOT_SERVED" }, 404);
}

function recoveryClient(client: DashboardClient, mode: NonNullable<SheetsStoryServerOptions["recovery"]>): DashboardClient {
  let changed = false;
  let missing = 0;
  return { ...client,
    workbookOpen: async id => {
      if (missing > 0) {
        missing -= 1;
        throw new TypeError("Readback unavailable");
      }
      const opened = await client.workbookOpen(id);
      if (mode === "retained") return opened;
      if (mode === "newer") return changed ? { ...opened, version: opened.version + 2 } : opened;
      const sheets = opened.workbook.sheets.map(sheet => ({ ...sheet, columnBindings: undefined }));
      return { ...opened, version: changed ? opened.version + 2 : opened.version, workbook: { ...opened.workbook, sheets } };
    },
    workbookSave: async (...args) => {
      if (mode !== "setup") await new Promise<void>(resolve => window.addEventListener("later-edit", () => resolve(), { once: true }));
      if (mode === "retained") {
        await client.workbookSave(...args);
        missing = 2;
      }
      changed = true;
      throw new TypeError("Save reply lost");
    },
  };
}
