import type { z } from "zod";
import type { AuthorityDatabase } from "../storage/sqlite/authority-database.js";
import type { AuthorityRepositories } from "../storage/sqlite/authority-repositories.js";
import type { RunRecord } from "../../models/run/record.js";
import { canonicalJsonStringify } from "../../rules/validation/canonical-json.js";
import type { Clock } from "../../rules/time/clock.js";
import { WorkbookLibraryError } from "../workbooks/workbook-library-error.js";
import { readRetainedWorkbookReference, retainedRunWorkbookRows } from "../workbooks/carried-run-references.js";
import type { AnyWorkflowDescriptor } from "../../workflow-kit/workflow.js";
import { WorkbookReferenceReadRequestSchema, WorkbookReferenceReadSchema } from "../../models/processing/workbooks/read-reference.js";
import { ReadReferenceFieldsRequestSchema, ReadReferenceFieldsResultSchema } from "../../models/processing/workbooks/reference-fields.js";
import { onbaseParentReferenceReview, referencesFor } from "./workbook-references.js";

export function claimedRun(repositories: AuthorityRepositories, captured: RunRecord): RunRecord {
  const run = repositories.runs.get(captured.envelope.runId);
  if (run?.lifecycle.state !== "running" || run.cancelRequested === true || repositories.deletedRuns.get(captured.envelope.runId) !== undefined
    || Number(run.claimGeneration) !== Number(captured.claimGeneration)
    || canonicalJsonStringify(run.envelope) !== canonicalJsonStringify(captured.envelope)
    || canonicalJsonStringify(run.input) !== canonicalJsonStringify(captured.input)) throw new WorkbookLibraryError("WORKBOOK_INVALID");
  return run;
}

export type RunWorkbookServiceDeps = Readonly<{ database: AuthorityDatabase; clock: Clock;
  resolveDescriptor?: (workflowId: string) => AnyWorkflowDescriptor | undefined }>;

type RowMatch = ReturnType<ReturnType<typeof retainedRunWorkbookRows>["matchesFor"]>[number];

function matchedFields(command: z.output<typeof ReadReferenceFieldsRequestSchema>, { sheet, row }: RowMatch) {
  return command.columns.flatMap(field => {
    const columns = sheet.columnBindings?.flatMap((binding, index) =>
      binding.fieldId === field && binding.basis !== "unmapped" ? [index] : []) ?? [];
    if (columns.length > 1) throw new WorkbookLibraryError("WORKBOOK_INVALID");
    if (columns[0] === undefined) return [];
    const cell = row.cells[columns[0]]?.value;
    const value = cell instanceof Date ? cell.toISOString().slice(0, 10)
      : typeof cell === "string" || typeof cell === "number" ? String(cell).trim() : "";
    return [{ field, value }];
  });
}

export function read(deps: RunWorkbookServiceDeps, captured: RunRecord, value: z.input<typeof WorkbookReferenceReadRequestSchema>) {
  const command = WorkbookReferenceReadRequestSchema.parse(value);
  return deps.database.withAuthorityReadSnapshot(() => {
    const repositories = deps.database.authority, run = claimedRun(repositories, captured);
    const sources = referencesFor(run, command.typeId).map(reference => {
      const read = readRetainedWorkbookReference(repositories.workbooks, reference.bound, command);
      return { referenceDigest: read.referenceDigest, reference: read.reference };
    });
    const first = sources[0];
    if (first === undefined) throw new WorkbookLibraryError("WORKBOOK_INVALID");
    return WorkbookReferenceReadSchema.parse({ state: "read", ...first, sources });
  });
}

export function readReferenceFields(deps: RunWorkbookServiceDeps, captured: RunRecord, value: z.input<typeof ReadReferenceFieldsRequestSchema>) {
  const command = ReadReferenceFieldsRequestSchema.parse(value);
  return deps.database.withAuthorityReadSnapshot(() => {
    const repositories = deps.database.authority;
    const run = claimedRun(repositories, captured);
    const selection = referencesFor(run, command.typeId);
    const sheets = referenceSheets(repositories, command, selection);
    const parentReview = onbaseParentReferenceReview(repositories, run, command, selection);
    return ReadReferenceFieldsResultSchema.parse({ state: "read-fields", sheets, ...(parentReview === undefined ? {} : { parentReview }) });
  });
}

function referenceSheets(repositories: AuthorityRepositories, command: z.output<typeof ReadReferenceFieldsRequestSchema>, selection: ReturnType<typeof referencesFor>) {
  return selection.flatMap(({ value: reference, digest, bound }) => {
    const keyField = command.keyField ?? reference.snapshot.type.keyFieldId;
    const { matchesFor } = retainedRunWorkbookRows(repositories.workbooks, bound, { lookupKeyField: command.keyField,
      normalizeKey: keyField === "email" ? key => key.trim().toLowerCase() : key => key.trim() });
    const matches = matchesFor(command.key);
    return reference.snapshot.worksheets.map(worksheet => ({
      source: `${digest}/${worksheet.sheetId}`, sheet: worksheet.name,
      rows: matches.filter(({ sheet }) => sheet.id === worksheet.sheetId).map(({ sheet, row, rowNumber }) => ({
        row: rowNumber,
        values: matchedFields(command, { sheet, row, rowNumber }),
      })),
    }));
  });
}
