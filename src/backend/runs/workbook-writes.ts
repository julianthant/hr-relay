import type { z } from "zod";
import type { AuthorityRepositories } from "../storage/sqlite/authority-repositories.js";
import type { WorkbookOperationReceipt, WorkbookOperationRecord } from "../../models/dashboard/workbooks.js";
import { WorkbookBatchResultSchema, WorkbookReferenceWriteSchema } from "../../models/processing/workbooks/read-result.js";
import type { RunRecord } from "../../models/run/record.js";
import { deriveStableUuid } from "../../rules/identity/identifiers.js";
import { canonicalJsonStringify } from "../../rules/validation/canonical-json.js";
import { WorkbookLibraryError } from "../workbooks/workbook-library-error.js";
import { writeRecordedRunWorkbook, verifyCurrentWorkbookReference } from "../workbooks/workbook-library-service.js";
import { runReferenceWriteSource } from "../workbooks/carried-run-references.js";
import type { OnboardingRosterBindingSchema } from "../../models/workflows/onboarding/roster.js";
import { onboardingRosterChoiceCopies } from "../../rules/onboarding/roster.js";
import { resolveWorksheetRows } from "../../rules/spreadsheets/reference-rows.js";
import { references } from "./workbook-references.js";
import { onboardingReference } from "./workbook-events.js";
import { authenticateOnboardingRosterExecution } from "./workbook-audit.js";
import { referenceOfOperation, appendReceipt, expectedSourceChange } from "./workbook-operations.js";
import { claimedRun, type RunWorkbookServiceDeps } from "./workbook-reads.js";

type WriteCommand = z.output<typeof WorkbookReferenceWriteSchema>;
type Copy = Readonly<{ binding: z.output<typeof OnboardingRosterBindingSchema>; expectedVersion: number }>;
type WriteContext = { deps: RunWorkbookServiceDeps; repositories: AuthorityRepositories; run: RunRecord; command: WriteCommand };

function verifyPrevious(previous: WorkbookOperationRecord, command: WriteCommand, values: unknown, copy?: Copy) {
  if ((previous.operation.source.kind !== "run-reference" && previous.operation.source.kind !== "run")
    || previous.operation.source.referenceDigest !== command.referenceDigest
    || previous.operation.change.kind !== "patch" || previous.operation.change.key !== command.key
    || canonicalJsonStringify(previous.operation.change.values) !== canonicalJsonStringify(values)
    || copy !== undefined && (previous.operation.change.selection?.sheetId !== copy.binding.sheetId
      || previous.operation.change.selection.rowId !== copy.binding.rowId || previous.operation.change.selection.expectedVersion !== copy.expectedVersion)) {
    throw new WorkbookLibraryError("WORKBOOK_OPERATION_CONFLICT");
  }
}

function writeDeclaration({ deps, repositories, run }: WriteContext, reference: ReturnType<typeof references>[number]) {
  const descriptor = deps.resolveDescriptor?.(run.envelope.workflow), declaration = descriptor?.workbookReference;
  if (run.envelope.dryRun || run.cancelRequested === true || repositories.deletedRuns.get(run.envelope.runId) !== undefined
    || descriptor === undefined || descriptor.contractFingerprint !== run.envelope.contractFingerprint || declaration === undefined
    || declaration.mode !== "keys") throw new WorkbookLibraryError("WORKBOOK_INVALID");
  const checkFields = () => {
    if (declaration.id !== reference.value.request.typeId
      || declaration.id !== reference.value.snapshot.type.id
      || declaration.keyFieldId !== reference.value.snapshot.type.keyFieldId
      || canonicalJsonStringify(descriptor.requiredWorkbookFields) !== canonicalJsonStringify(reference.value.request.fields)
      || !reference.value.request.fields.includes(declaration.keyFieldId)
      || declaration.writableFields.length === 0
      || declaration.writableFields.some(field => !reference.value.request.fields.includes(field))) throw new WorkbookLibraryError("WORKBOOK_INVALID");
  };
  checkFields();
  return declaration;
}

function onboardingBinding({ repositories, run, command }: WriteContext, reference: ReturnType<typeof references>[number], copy?: Copy) {
  const roster = copy === undefined ? onboardingReference(run) : undefined;
  if (roster !== undefined && roster.copies.length > 0) throw new WorkbookLibraryError("WORKBOOK_INVALID");
  const binding = copy?.binding ?? (roster?.roster.state === "resolved" ? roster.roster.row.binding
    : authenticateOnboardingRosterExecution(repositories, run)?.row.binding);
  if (binding === undefined || binding.referenceDigest !== reference.digest
    || binding.referenceDigest !== command.referenceDigest || binding.workbookId !== reference.value.snapshot.libraryId
    || binding.workbookType !== command.typeId
    || binding.rowKey.email !== command.key) throw new WorkbookLibraryError("WORKBOOK_INVALID");
  return binding;
}

function selectRow(context: WriteContext, reference: ReturnType<typeof references>[number]) {
  const { repositories, run, command } = context;
  const declaration = writeDeclaration(context, reference);
  const row = reference.value.snapshot.rows.find(row => row.key === command.key);
  if (row === undefined || command.values.some(cell => !reference.value.request.fields.includes(cell.fieldId))) throw new WorkbookLibraryError("WORKBOOK_INVALID");
  const { snapshot } = reference.value, { source, live, expectedVersion: capturedVersion } = runReferenceWriteSource(repositories.workbooks, reference, run.envelope.runId, declaration);
  if (repositories.workbooks.libraryState(snapshot.libraryId).removed) throw new WorkbookLibraryError("WORKBOOK_NOT_FOUND");
  if (repositories.workbooks.read(snapshot.libraryId)?.version === capturedVersion) verifyCurrentWorkbookReference(repositories.workbooks, live);
  if (command.values.some(cell => !source.authority.writableFields.includes(cell.fieldId))) throw new WorkbookLibraryError("WORKBOOK_INVALID");
  return { source, row, capturedVersion };
}

function writeSelection(context: WriteContext, reference: ReturnType<typeof references>[number], copy?: Copy) {
  const { run } = context;
  const { source, row, capturedVersion } = selectRow(context, reference);
  const admitted = "selectedRow" in reference.value.request ? reference.value.request.selectedRow : undefined;
  const matched = run.envelope.workflow !== "onboarding" && row.state === "matched" ? row.matches[0] : undefined;
  let chosen = admitted ?? (matched === undefined ? undefined : { sheetId: matched.sheetId, rowId: matched.rowId });
  let expectedVersion = capturedVersion;
  if (run.envelope.workflow === "onboarding") {
    const binding = onboardingBinding(context, reference, copy);
    chosen = { sheetId: binding.sheetId, rowId: binding.rowId };
    expectedVersion = copy?.expectedVersion ?? binding.workbookVersion;
  }
  if (chosen === undefined || chosen.sheetId !== source.authority.sheetId
    || (run.envelope.workflow !== "onboarding" || copy !== undefined) && !row.matches.some(candidate =>
      candidate.sheetId === chosen.sheetId && candidate.rowId === chosen.rowId)) throw new WorkbookLibraryError("WORKBOOK_INVALID");
  const selection = { ...chosen, expectedVersion };
  return { source, selection, expectedVersion };
}

function writeRow(context: WriteContext, copy?: Copy): WorkbookOperationReceipt {
  const { deps, repositories, run, command } = context;
  const reference = references(run).find(candidate => candidate.value.request.typeId === command.typeId && candidate.digest === command.referenceDigest);
  if (reference === undefined || "mode" in reference.value.request) throw new WorkbookLibraryError("WORKBOOK_INVALID");
  const operationId = deriveStableUuid("run-workbook-write-request", canonicalJsonStringify({ runId: run.envelope.runId, writeId: command.writeId,
    ...(copy === undefined ? {} : { referenceDigest: command.referenceDigest, sheetId: copy.binding.sheetId, rowId: copy.binding.rowId }) }));
  const previous = repositories.workbooks.runOperations(run.envelope.runId).find(entry => entry.operation.operationId === operationId);
  if (previous !== undefined && previous.libraryId !== reference.value.snapshot.libraryId) throw new WorkbookLibraryError("WORKBOOK_OPERATION_CONFLICT");
  const values = Object.fromEntries(command.values.map(cell => [cell.fieldId, cell.value]));
  if (previous !== undefined) {
    verifyPrevious(previous, command, values, copy);
    referenceOfOperation(run, previous);
    appendReceipt(repositories, run, previous.receipt);
    return previous.receipt;
  }
  const { source, selection, expectedVersion } = writeSelection(context, reference, copy);
  const receipt = writeRecordedRunWorkbook(repositories.workbooks, deps.clock, { source, libraryId: reference.value.snapshot.libraryId, operationId },
    { kind: "patch", key: command.key, values, expectedVersion, selection });
  appendReceipt(repositories, run, receipt);
  return receipt;
}

export function write(deps: RunWorkbookServiceDeps, captured: RunRecord, value: z.infer<typeof WorkbookReferenceWriteSchema>): WorkbookOperationReceipt {
  const command = WorkbookReferenceWriteSchema.parse(value);
  return deps.database.withAuthorityTransaction(repositories => writeRow({ deps, repositories, run: claimedRun(repositories, captured), command }));
}

export function writeCopies(deps: RunWorkbookServiceDeps, captured: RunRecord, value: z.infer<typeof WorkbookReferenceWriteSchema>): z.output<typeof WorkbookBatchResultSchema> | undefined {
  if (captured.envelope.workflow !== "onboarding") return undefined;
  const command = WorkbookReferenceWriteSchema.parse(value);
  return deps.database.withAuthorityTransaction(repositories => recordCopies({ deps, repositories, run: claimedRun(repositories, captured), command }));
}

function recordCopies(context: WriteContext) {
  const { repositories, run, command } = context;
  const { roster, copies: resolvedCopies, group } = onboardingReference(run);
  const primary = roster.state === "resolved" ? roster.row.binding : authenticateOnboardingRosterExecution(repositories, run)?.row.binding;
  if (primary === undefined) return undefined;
  const copies = roster.state === "resolved" ? resolvedCopies
    : onboardingRosterChoiceCopies(group.map(reference => reference.bound), primary.rowKey.email, roster.binding.capturedAt, primary);
  if (copies.length === 0) return undefined;
  if (run.envelope.dryRun || command.typeId !== primary.workbookType || command.key !== primary.rowKey.email
    || command.referenceDigest !== primary.referenceDigest) throw new WorkbookLibraryError("WORKBOOK_INVALID");
  const gateSelected = roster.state === "resolve-required";
  const authorizedValues = (binding: typeof primary) => {
    const reference = group.find(member => member.digest === binding.referenceDigest);
    const match = reference?.value.snapshot.rows.find(row => row.key === binding.rowKey.email)?.matches
      .find(candidate => candidate.sheetId === binding.sheetId && candidate.rowId === binding.rowId);
    return reference?.value.snapshot.version === binding.workbookVersion ? match?.values : undefined;
  };
  const chosen = gateSelected ? authorizedValues(primary) : undefined;
  const stale = new Set(gateSelected ? copies.filter(copy => {
    const values = authorizedValues(copy);
    return chosen === undefined || values === undefined
      || resolveWorksheetRows([chosen, values], match => match).state !== "resolved";
  }) : []);
  const appliedVersions = new Map<string, number>();
  return WorkbookBatchResultSchema.parse({ state: "batch-recorded", rows: [primary, ...copies].map(binding => {
    const address = { libraryId: binding.workbookId, sheetId: binding.sheetId, rowId: binding.rowId };
    if (stale.has(binding)) {
      return { ...address, state: "refused", code: "WORKBOOK_VERSION_CONFLICT", message: "This row no longer matches the chosen row; update it by hand." };
    }
    const expectedVersion = appliedVersions.get(binding.workbookId) ?? binding.workbookVersion;
    try {
      const receipt = writeRow({ ...context, command: { ...command, referenceDigest: binding.referenceDigest } }, { binding, expectedVersion });
      if (receipt.state === "applied") appliedVersions.set(binding.workbookId, receipt.version);
      return { ...address, state: "recorded", operationId: receipt.operationId, receiptState: receipt.state,
        ...(receipt.reason === undefined ? {} : { reason: receipt.reason }) };
    } catch (cause) {
      if (!(cause instanceof WorkbookLibraryError) || cause.code !== "WORKBOOK_METADATA_UNSUPPORTED" && !expectedSourceChange(cause)) throw cause;
      return { ...address, state: "refused", code: cause.code, message: cause.message };
    }
  }) });
}
