import type { IntakeSessionWire } from "../../../models/intake/wire.js";
import { deriveMappingSnapshotHash } from "../../../models/intake/mapping.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import type { CommandRequest, CommandResult } from "../../../rules/commands/commands.js";
import type { DashboardClient } from "../../client/index.js";
import { serverLocalDay } from "../shell/date-navigation-model.js";

type IntakeRequest = Extract<CommandRequest, { family: "intake" }>;
type Request<Type extends IntakeRequest["type"]> = Extract<IntakeRequest, { type: Type }>;
type Applied = Extract<CommandResult, { state: "applied" | "already-applied" }>;
type Manifest = NonNullable<IntakeSessionWire["manifest"]>;
type EffectInput = Readonly<{ request: IntakeRequest; before: IntakeSessionWire; next: IntakeSessionWire; reply: Applied; zone: string; changed: boolean }>;

export function same(left: unknown, right: unknown): boolean {
  return canonicalJsonStringify(left) === canonicalJsonStringify(right);
}

export function commandChanged(request: IntakeRequest, before: IntakeSessionWire, next: IntakeSessionWire): boolean {
  switch (request.type) {
    case "inspect-intake": return before.sheet !== next.sheet || before.headerRowIndex !== next.headerRowIndex
      || (request.payload.comparisonManifestId !== undefined && before.comparisonManifestId !== request.payload.comparisonManifestId);
    case "confirm-intake-mapping": return !before.bindings.some(row => row.targetFieldId === request.payload.targetFieldId && row.sourceColumnId === request.payload.sourceColumnId);
    case "correct-intake-row": return !before.corrections.some(row => row.sourceRow === request.payload.sourceRow && row.field === request.payload.field && row.correctedValue === request.payload.correctedValue);
    case "exclude-intake-row": return !before.exclusions.some(row => row.sourceRow === request.payload.sourceRow && row.reason === request.payload.reason);
    case "validate-intake": case "enqueue-intake-manifest": return true;
  }
}

export function identityHolds(request: IntakeRequest, before: IntakeSessionWire, next: IntakeSessionWire, reply: Applied): boolean {
  const targets = reply.affectedTargets.filter(target => target.family === "intake");
  return !(targets.length !== 1 || targets[0]?.intakeSessionId !== request.target.intakeSessionId
    || before.intakeSessionId !== request.target.intakeSessionId || next.intakeSessionId !== before.intakeSessionId
    || !same(next.targets, before.targets) || next.workflow !== before.workflow || next.sourceName !== before.sourceName || next.reservedManifestId !== before.reservedManifestId || !same(next.artifact, before.artifact)
    || before.expectedVersion !== request.target.expectedVersion);
}

function inspectLayoutHolds(request: Request<"inspect-intake">, before: IntakeSessionWire, next: IntakeSessionWire): boolean {
  return (next.sheet === (request.payload.sheet ?? before.sheet))
    && (request.payload.headerRowIndex === undefined ? next.sheet !== before.sheet || next.headerRowIndex === before.headerRowIndex
      : next.headerRowIndex === request.payload.headerRowIndex);
}

function inspectComparisonHolds(request: Request<"inspect-intake">, before: IntakeSessionWire, next: IntakeSessionWire): boolean {
  return request.payload.comparisonManifestId === undefined ? next.comparisonManifestId === before.comparisonManifestId
    : next.comparisonManifestId === request.payload.comparisonManifestId && next.rerun?.intakeManifestId === request.payload.comparisonManifestId;
}

function inspectStateHolds(before: IntakeSessionWire, next: IntakeSessionWire): boolean {
  const layoutChanged = before.sheet !== next.sheet || before.headerRowIndex !== next.headerRowIndex;
  return layoutChanged ? next.state === "mapping" && next.validation.state === "none" && next.bindings.length === 0 && next.corrections.length === 0 && next.exclusions.length === 0
    : next.state === before.state && same(next.validation, before.validation) && same(next.bindings, before.bindings) && same(next.corrections, before.corrections) && same(next.exclusions, before.exclusions);
}

function mappingEffect({ payload }: Request<"confirm-intake-mapping">, before: IntakeSessionWire, next: IntakeSessionWire): boolean {
  return next.headerFingerprint === payload.headerFingerprint
    && next.bindings.filter(row => row.targetFieldId === payload.targetFieldId).length === 1
    && next.bindings.some(row => row.targetFieldId === payload.targetFieldId && row.sourceColumnId === payload.sourceColumnId
      && row.canonicalFieldId === before.targets.find(target => target.targetFieldId === payload.targetFieldId)?.canonicalFieldId)
    && same(next.bindings.filter(row => row.targetFieldId !== payload.targetFieldId), before.bindings.filter(row => row.targetFieldId !== payload.targetFieldId))
    && same(next.corrections, before.corrections) && same(next.exclusions, before.exclusions);
}

function correctionEffect({ payload }: Request<"correct-intake-row">, before: IntakeSessionWire, next: IntakeSessionWire): boolean {
  return next.corrections.filter(row => row.sourceRow === payload.sourceRow && row.field === payload.field).length === 1
    && next.corrections.some(row => row.sourceRow === payload.sourceRow && row.field === payload.field && row.correctedValue === payload.correctedValue)
    && same(next.corrections.filter(row => row.sourceRow !== payload.sourceRow || row.field !== payload.field), before.corrections.filter(row => row.sourceRow !== payload.sourceRow || row.field !== payload.field))
    && same(next.bindings, before.bindings) && same(next.exclusions, before.exclusions);
}

function exclusionEffect({ payload }: Request<"exclude-intake-row">, before: IntakeSessionWire, next: IntakeSessionWire): boolean {
  return next.exclusions.filter(row => row.sourceRow === payload.sourceRow).length === 1
    && next.exclusions.some(row => row.sourceRow === payload.sourceRow && row.reason === payload.reason)
    && same(next.exclusions.filter(row => row.sourceRow !== payload.sourceRow), before.exclusions.filter(row => row.sourceRow !== payload.sourceRow))
    && same(next.bindings, before.bindings) && same(next.corrections, before.corrections);
}

function validateEffect(before: IntakeSessionWire, next: IntakeSessionWire): boolean {
  return next.state === "validated" && next.validation.state === "validated"
    && next.validation.validatedAt === next.updatedAt && next.validation.readAt === next.validation.validatedAt
    && same(next.bindings, before.bindings) && same(next.corrections, before.corrections) && same(next.exclusions, before.exclusions);
}

function manifestStateHolds(before: IntakeSessionWire, next: IntakeSessionWire, manifest: Manifest): boolean {
  return !(next.state !== "enqueued" || before.reservedManifestId === undefined
    || next.intakeManifestId !== before.reservedManifestId || manifest.manifestId !== before.reservedManifestId
    || before.validation.state !== "validated" || next.validation.state !== "validated"
    || !same(next.validation, before.validation) || !same(next.bindings, before.bindings)
    || !same(next.corrections, before.corrections) || !same(next.exclusions, before.exclusions));
}

function manifestMappingHolds(before: IntakeSessionWire, manifest: Manifest): boolean {
  if (before.validation.state !== "validated" || before.headerRowIndex === null || before.headerFingerprint === null) return false;
  return manifest.totals.valid === before.validation.validRows && manifest.totals.sourceRows === before.rowCount
    && manifest.mappingFingerprint === before.headerFingerprint
    && manifest.mappingSnapshotHash === deriveMappingSnapshotHash({ workflow: before.workflow, sheet: before.sheet,
      headerRowIndex: before.headerRowIndex, headerFingerprint: before.headerFingerprint, bindings: before.bindings, constants: before.constants });
}

function enqueuedRunIds(reply: Applied, manifest: Manifest): string[] | undefined {
  const runIds = reply.affectedTargets.flatMap(target => target.family === "run" ? [target.runId] : []);
  if (reply.affectedTargets.length !== runIds.length + 1 || new Set(runIds).size !== runIds.length || runIds.length !== manifest.validRows.length || runIds.length === 0) return undefined;
  return runIds;
}

async function enqueueEffect(client: DashboardClient, { request, before, next, reply, zone }: EffectInput, payload: Request<"enqueue-intake-manifest">["payload"]): Promise<boolean> {
  const manifest = next.manifest;
  if (manifest === undefined || !manifestStateHolds(before, next, manifest) || !manifestMappingHolds(before, manifest)) return false;
  const runIds = enqueuedRunIds(reply, manifest);
  if (runIds === undefined) return false;
  const day = serverLocalDay({ now: manifest.createdAt, zone });
  const queue = await client.dashboardDay(day);
  const rows = queue.queueSurfaces.filter(row => row.session.state === "present" && row.session.origin?.kind === "intake-manifest" && row.session.origin.intakeManifestId === manifest.manifestId);
  const items = new Set(manifest.validRows.map(row => row.itemId));
  const sessions = new Set(rows.flatMap(row => row.session.state === "present" ? [row.session.sessionId] : []));
  return queue.day === day && rows.length === runIds.length && sessions.size === 1
    && rows.every(row => runIds.includes(row.runId) && row.workflowId === before.workflow && row.descriptorHash === manifest.workflowContractFingerprint && row.actorId === request.requestedBy && row.dryRun === payload.dryRun && items.delete(row.itemId)
      && row.session.state === "present" && row.session.origin?.kind === "intake-manifest" && row.session.origin.actorId === request.requestedBy)
    && items.size === 0;
}

async function typedEffect(client: DashboardClient, input: EffectInput): Promise<boolean> {
  const { request, before, next } = input;
  switch (request.type) {
    case "inspect-intake": return inspectLayoutHolds(request, before, next) && inspectComparisonHolds(request, before, next) && inspectStateHolds(before, next);
    case "confirm-intake-mapping": return mappingEffect(request, before, next);
    case "correct-intake-row": return correctionEffect(request, before, next);
    case "exclude-intake-row": return exclusionEffect(request, before, next);
    case "validate-intake": return validateEffect(before, next);
    case "enqueue-intake-manifest": return enqueueEffect(client, input, request.payload);
  }
}

function rowCommandHolds({ request, before, next, changed }: EffectInput): boolean {
  if (request.type !== "confirm-intake-mapping" && request.type !== "correct-intake-row" && request.type !== "exclude-intake-row") return true;
  const stateHolds = changed ? next.state === "mapping" && next.validation.state === "none" : next.state === before.state && same(next.validation, before.validation);
  return stateHolds && next.sheet === before.sheet && next.headerRowIndex === before.headerRowIndex && next.headerFingerprint === before.headerFingerprint;
}

function layoutHolds({ request, before, next, reply }: EffectInput): boolean {
  if (request.type !== "inspect-intake" && !(next.sheet === before.sheet && next.headerRowIndex === before.headerRowIndex
    && next.headerFingerprint === before.headerFingerprint && next.comparisonManifestId === before.comparisonManifestId)) return false;
  return request.type === "enqueue-intake-manifest" || reply.affectedTargets.length === 1;
}

export async function commandEffect(client: DashboardClient, input: EffectInput): Promise<boolean> {
  return await typedEffect(client, input) && rowCommandHolds(input) && layoutHolds(input);
}
