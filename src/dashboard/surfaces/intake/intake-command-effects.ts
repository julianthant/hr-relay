import { IntakeSessionWireSchema, type IntakeSessionWire } from "../../../models/intake/wire.js";
import { deriveMappingSnapshotHash } from "../../../models/intake/mapping.js";
import { resolveInspectSelection } from "../../../models/intake/parse.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import type { CommandRequest, CommandResult } from "../../../rules/commands/commands.js";
import type { CommandReadbackVerification } from "../../app/commands/command-executor.js";
import type { DashboardClient } from "../../client/index.js";
import { serverLocalDay } from "../shell/date-navigation-model.js";
import { openSession, receiptEvaluationHolds, retainedSnapshotHolds, snapshotAdmits, snapshotBindingsResolve, type IntakeReceipt } from "./intake-receipt.js";

type IntakeRequest = Extract<CommandRequest, { family: "intake" }>;
type Payload<Type extends IntakeRequest["type"]> = Extract<IntakeRequest, { type: Type }> extends { payload: infer Fields } ? Fields : never;
type Applied = Extract<CommandResult, { state: "applied" | "already-applied" }>;
type Manifest = NonNullable<IntakeSessionWire["manifest"]>;
type EffectInput = Readonly<{ request: IntakeRequest; before: IntakeSessionWire; next: IntakeSessionWire; reply: Applied; zone: string; changed: boolean }>;
const same = (left: unknown, right: unknown) => canonicalJsonStringify(left) === canonicalJsonStringify(right);
function keeps(before: IntakeSessionWire, next: IntakeSessionWire, ...fields: readonly (keyof IntakeSessionWire)[]): boolean {
  return fields.every(field => before[field] === next[field]
    || before[field] !== undefined && next[field] !== undefined && same(before[field], next[field]));
}
const IDENTITY = ["intakeSessionId", "targets", "workflow", "sourceName", "reservedManifestId", "artifact"] as const;
const DECISIONS = ["bindings", "corrections", "exclusions"] as const;
const REVIEW = ["state", "validation"] as const;
const FINGERPRINTS = ["headerFingerprint", "comparisonManifestId"] as const;
const UNCHANGED = ["workbookSource", ...REVIEW, "createdAt", "updatedAt", "sheet", "headerRowIndex", ...FINGERPRINTS, ...DECISIONS, "intakeManifestId", "manifest"] as const;
const layoutKept = (before: IntakeSessionWire, next: IntakeSessionWire) => keeps(before, next, "sheet", "headerRowIndex");
const reviewCleared = (next: IntakeSessionWire) => next.state === "mapping" && next.validation.state === "none";
const isAppliedReply = (reply: CommandResult): reply is Applied => reply.state === "applied" || reply.state === "already-applied";
function earlierReceiptVersionHolds(receipt: IntakeReceipt, request: IntakeRequest, changed: boolean, servedVersion: number): boolean {
  const settled = receipt.appliedVersion ?? receipt.noOpVersion;
  return settled !== undefined && settled <= servedVersion && receiptEvaluationHolds(receipt, request, changed)
    && ((receipt.appliedVersion === null ? receipt.noOpVersion : receipt.appliedVersion - 1) !== request.target.expectedVersion || settled < servedVersion);
}
function commandChanged(request: IntakeRequest, before: IntakeSessionWire): boolean {
  switch (request.type) {
    case "inspect-intake": {
      const { sheet, headerRowIndex } = resolveInspectSelection(before, request.payload);
      return sheet !== before.sheet || headerRowIndex !== before.headerRowIndex
        || (request.payload.comparisonManifestId ?? before.comparisonManifestId) !== before.comparisonManifestId;
    }
    case "confirm-intake-mapping": {
      const { targetFieldId, sourceColumnId } = request.payload;
      return !before.bindings.some(row => row.targetFieldId === targetFieldId && row.sourceColumnId === sourceColumnId);
    }
    case "correct-intake-row": {
      const { sourceRow, field, correctedValue } = request.payload;
      return !before.corrections.some(row => row.sourceRow === sourceRow && row.field === field && row.correctedValue === correctedValue);
    }
    case "exclude-intake-row": {
      const { sourceRow, reason } = request.payload;
      return !before.exclusions.some(row => row.sourceRow === sourceRow && row.reason === reason);
    }
    case "validate-intake":
    case "enqueue-intake-manifest": return true;
  }
}

function identityHolds(request: IntakeRequest, before: IntakeSessionWire, next: IntakeSessionWire, reply: Applied): boolean {
  const { intakeSessionId, expectedVersion } = request.target;
  const targets = reply.affectedTargets.filter(target => target.family === "intake");
  return targets.length === 1 && targets[0]?.intakeSessionId === intakeSessionId
    && before.intakeSessionId === intakeSessionId && before.expectedVersion === expectedVersion
    && keeps(before, next, ...IDENTITY);
}

function inspectEffect(payload: Payload<"inspect-intake">, before: IntakeSessionWire, next: IntakeSessionWire, layoutChanged = false): boolean {
  const { sheet, headerRowIndex, comparisonManifestId } = payload;
  const headerHolds = headerRowIndex === undefined ? next.sheet !== before.sheet || next.headerRowIndex === before.headerRowIndex
    : next.headerRowIndex === headerRowIndex;
  const comparisonHolds = comparisonManifestId === undefined ? next.comparisonManifestId === before.comparisonManifestId
    : next.comparisonManifestId === comparisonManifestId && next.rerun?.intakeManifestId === comparisonManifestId;
  return next.sheet === (sheet ?? before.sheet) && headerHolds && comparisonHolds
    && (!layoutChanged && layoutKept(before, next) ? keeps(before, next, ...REVIEW, ...DECISIONS)
      : reviewCleared(next) && next.bindings.length + next.corrections.length + next.exclusions.length === 0);
}

function replacesOne<Row>(before: readonly Row[], next: readonly Row[], slot: (row: Row) => boolean, holds: (row: Row) => boolean): boolean {
  const others = (rows: readonly Row[]) => rows.filter(row => !slot(row));
  const written = next.filter(slot);
  return written.length === 1 && written.every(holds) && same(others(next), others(before));
}

function mappingEffect(payload: Payload<"confirm-intake-mapping">, before: IntakeSessionWire, next: IntakeSessionWire): boolean {
  const { targetFieldId, sourceColumnId } = payload;
  const canonicalFieldId = before.targets.find(target => target.targetFieldId === targetFieldId)?.canonicalFieldId;
  return replacesOne(before.bindings, next.bindings, row => row.targetFieldId === targetFieldId,
    row => row.sourceColumnId === sourceColumnId && row.canonicalFieldId === canonicalFieldId)
    && keeps(before, next, "corrections", "exclusions");
}
function correctionEffect(payload: Payload<"correct-intake-row">, before: IntakeSessionWire, next: IntakeSessionWire, atAppliedRevision: boolean): boolean {
  const { sourceRow, field, correctedValue } = payload;
  return replacesOne(before.corrections, next.corrections, row => row.sourceRow === sourceRow && row.field === field,
    row => row.correctedValue === correctedValue && (!atAppliedRevision || row.correctedAt === next.updatedAt))
    && keeps(before, next, "bindings", "exclusions");
}
function exclusionEffect({ sourceRow, reason }: Payload<"exclude-intake-row">, before: IntakeSessionWire, next: IntakeSessionWire): boolean {
  return replacesOne(before.exclusions, next.exclusions, row => row.sourceRow === sourceRow, row => row.reason === reason)
    && keeps(before, next, "bindings", "corrections");
}
function validateEffect(before: IntakeSessionWire, next: IntakeSessionWire): boolean {
  const { validation } = next;
  return next.state === "validated" && validation.state === "validated"
    && validation.validatedAt === next.updatedAt && validation.readAt === validation.validatedAt
    && keeps(before, next, ...DECISIONS);
}
function manifestHolds(before: IntakeSessionWire, next: IntakeSessionWire, manifest: Manifest): boolean {
  const { reservedManifestId, validation, headerRowIndex, headerFingerprint, workflow, sheet, bindings, constants } = before;
  return next.state === "enqueued" && reservedManifestId !== undefined
    && next.intakeManifestId === reservedManifestId && manifest.manifestId === reservedManifestId
    && validation.state === "validated" && keeps(before, next, "validation", ...DECISIONS)
    && manifest.totals.valid === validation.validRows && manifest.totals.sourceRows === before.rowCount
    && headerRowIndex !== null && headerFingerprint !== null && manifest.mappingFingerprint === headerFingerprint
    && manifest.mappingSnapshotHash === deriveMappingSnapshotHash({ workflow, sheet, headerRowIndex, headerFingerprint, bindings, constants });
}

async function enqueueEffect(client: DashboardClient, { request, before, next, reply, zone }: EffectInput, dryRun: boolean): Promise<boolean> {
  const { manifest } = next;
  if (manifest === undefined || !manifestHolds(before, next, manifest)) return false;
  const { affectedTargets } = reply;
  const runIds = new Set(affectedTargets.flatMap(target => target.family === "run" ? [target.runId] : []));
  if (runIds.size === 0 || affectedTargets.length !== runIds.size + 1 || runIds.size !== manifest.validRows.length) return false;
  const day = serverLocalDay({ now: manifest.createdAt, zone });
  const queue = await client.dashboardDay(day);
  const rows = queue.queueSurfaces.flatMap(row => {
    const { session } = row;
    return session.state === "present" && session.origin?.kind === "intake-manifest" && session.origin.intakeManifestId === manifest.manifestId
      ? [{ row, sessionId: session.sessionId, openedBy: session.origin.actorId }] : [];
  });
  const items = new Set(manifest.validRows.map(row => row.itemId));
  return queue.day === day && rows.length === runIds.size && new Set(rows.map(({ sessionId }) => sessionId)).size === 1
    && rows.every(({ row, openedBy }) => runIds.delete(row.runId) && row.workflowId === before.workflow
      && row.descriptorHash === manifest.workflowContractFingerprint && row.dryRun === dryRun
      && row.actorId === request.requestedBy && openedBy === request.requestedBy && items.delete(row.itemId))
    && runIds.size === 0 && items.size === 0;
}

async function typedEffect(client: DashboardClient, input: EffectInput, receipt: IntakeReceipt | undefined, atReceiptRevision = false): Promise<boolean> {
  const { request, before, next, changed } = input;
  if (request.type === "inspect-intake") return inspectEffect(request.payload, before, next, atReceiptRevision && changed);
  if (!snapshotAdmits(request, next)) return false;
  const rowHolds = () => changed ? reviewCleared(next) : keeps(before, next, ...REVIEW);
  switch (request.type) {
    case "confirm-intake-mapping": return mappingEffect(request.payload, before, next) && rowHolds();
    case "correct-intake-row": return correctionEffect(request.payload, before, next, receipt?.appliedVersion === next.expectedVersion) && rowHolds();
    case "exclude-intake-row": return exclusionEffect(request.payload, before, next) && rowHolds();
    case "validate-intake": return validateEffect(before, next);
    case "enqueue-intake-manifest": return enqueueEffect(client, input, request.payload.dryRun);
  }
}

function commandVersionHolds({ request, next, changed }: EffectInput, receipt: IntakeReceipt | undefined): boolean {
  const version = request.target.expectedVersion + (changed ? 1 : 0);
  return next.expectedVersion === version && (receipt === undefined || (changed ? receipt.appliedVersion === version
    : receipt.appliedVersion === null && (receipt.noOpVersion === undefined || receipt.noOpVersion === version)));
}
async function commandEffect(client: DashboardClient, input: EffectInput, receipt: IntakeReceipt | undefined): Promise<boolean> {
  const { request, before, next, reply, changed } = input;
  return commandVersionHolds(input, receipt) && snapshotBindingsResolve(before) && same(before.constants, next.constants)
    && (changed || keeps(before, next, ...UNCHANGED)) && await typedEffect(client, input, receipt)
    && (request.type === "inspect-intake" || layoutKept(before, next) && keeps(before, next, ...FINGERPRINTS))
    && (request.type === "enqueue-intake-manifest" || reply.affectedTargets.length === 1);
}
async function earlierReceiptMatches(client: DashboardClient, input: EffectInput, receipt: IntakeReceipt): Promise<boolean> {
  const { request, before, next, reply, changed } = input;
  const { result, appliedVersion, noOpVersion } = receipt;
  return request.type !== "enqueue-intake-manifest" && same(before.constants, next.constants)
    && isAppliedReply(result) && reply.affectedTargets.length === 1
    && same(result.affectedTargets, reply.affectedTargets) && earlierReceiptVersionHolds(receipt, request, changed, next.expectedVersion)
    && ((appliedVersion ?? noOpVersion) !== next.expectedVersion
      || (appliedVersion !== null || openSession(next))
        && await typedEffect(client, { ...input, before: next, changed: appliedVersion !== null }, receipt, true));
}

type VerifyBasis = Readonly<{ before: IntakeSessionWire; zone: string; receipt?: IntakeReceipt | undefined }>;
export async function verifyIntakeCommand(client: DashboardClient, { before, zone, receipt }: VerifyBasis, request: IntakeRequest, reply: CommandResult): Promise<CommandReadbackVerification> {
  if (!isAppliedReply(reply) || (request.type === "enqueue-intake-manifest"
    && (request.payload.reviewBinding === undefined || request.payload.reviewBinding !== before.reviewBinding))) return { state: "mismatch", evidence: reply };
  const changed = commandChanged(request, before);
  let next: IntakeSessionWire;
  try {
    next = IntakeSessionWireSchema.parse(await client.intakeSession(request.target.intakeSessionId));
  } catch (cause) {
    if (receipt && !(receiptEvaluationHolds(receipt, request, changed) && retainedSnapshotHolds(receipt, request, before))) {
      return { state: "mismatch", evidence: cause };
    }
    throw cause;
  }
  return verifyIntakeSession(client, { request, before, next, reply, zone, changed }, receipt);
}
async function verifyIntakeSession(client: DashboardClient, input: EffectInput, receipt: IntakeReceipt | undefined): Promise<CommandReadbackVerification> {
  const { request, before, next, reply, changed } = input;
  const evidence = { session: next, reply };
  if (!identityHolds(request, before, next, reply) || !snapshotBindingsResolve(next)) return { state: "mismatch", evidence };
  if (receipt && !retainedSnapshotHolds(receipt, request, before)) return { state: "mismatch", evidence };
  if (await commandEffect(client, input, receipt)) return { state: "matched", evidence };
  if (receipt && await earlierReceiptMatches(client, input, receipt)) return { state: "matched", evidence: { ...evidence, earlierReceipt: receipt } };
  const newer = next.expectedVersion > request.target.expectedVersion + (changed ? 1 : 0);
  return { state: receipt === undefined && newer ? "conflict" : "mismatch", evidence };
}
