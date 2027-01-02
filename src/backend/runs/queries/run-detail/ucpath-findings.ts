import type { RunDetailQueryDeps } from "../run-detail-types.js";
import type { RunRecord } from "../../../../models/run/record.js";
import type { CommandAuditRecord } from "../../../../rules/commands/commands.js";
import type { WriteIntentRecord } from "../../../../rules/write-safety/write-safety.js";
import { UcpathFindingsDetailSchema, type UcpathFindingsDetail } from "../../../../models/dashboard/ucpath-findings.js";
import { UcpathReadTransactionFindings } from "../../../../models/systems/ucpath/read-transaction-findings.js";
import { UcpathTerminationTargetSchema, isClassifiedTransaction, isUcpathTerminationAction } from "../../../../models/ui/ucpath-smart-hr-termination.js";
import { UcpathTransactionFindingsReadSchema, type UcpathTransactionFindingsRead } from "../../../../models/ui/ucpath-transaction-findings.js";
import { deriveSchemaHash } from "../../../../models/validation/schema-bound-value.js";
import { taskImplFingerprint } from "../../../../workflow-kit/fingerprints.js";
import { rebuildCommitInput, requireWriteResolutionBinding } from "../../../runtime/writes/write-resolution-binding.js";
import { LogIdentityRefusedError } from "../../commands/refusals.js";
import { deriveStableUuid } from "../../../../rules/identity/identifiers.js";
import { canonicalJsonStringify } from "../../../../rules/validation/canonical-json.js";
import { sha256Hex } from "../../../../rules/validation/sha256.js";
import { firstDisagreeingName } from "../../../systems/ucpath/termination-verdict.js";

export function projectUcpathFindings(scan: UcpathTransactionFindingsRead, targetValue: unknown): UcpathFindingsDetail {
  const parsedTarget = UcpathTerminationTargetSchema.safeParse(targetValue);
  if (!parsedTarget.success) throw new LogIdentityRefusedError("UCPATH_FINDINGS_TARGET_INVALID");
  const target = parsedTarget.data;
  if (scan.emplId !== target.emplId || scan.rows.some(row => row.emplId !== target.emplId)
    || firstDisagreeingName(scan, target.expectedName) !== undefined) throw new LogIdentityRefusedError("UCPATH_FINDINGS_SUBJECT_MISMATCH");
  return UcpathFindingsDetailSchema.parse({ state: "found", findings: scan,
    selectorVerification: "pending-live-verification", authoritative: false,
    matches: scan.rows.map(row => ({ transactionId: row.transactionId,
      match: !isClassifiedTransaction(row, target.effectiveDate) ? "ambiguous"
        : isUcpathTerminationAction(row.action) && row.startDate === target.effectiveDate ? "exact" : "different" })) });
}

function retainedDescriptor(canonical: RunDetailQueryDeps["canonical"], run: RunRecord) {
  const descriptor = canonical?.descriptors.resolve(run.envelope.workflow);
  return descriptor?.version === run.envelope.descriptorVersion && descriptor.contractFingerprint === run.envelope.contractFingerprint
    ? descriptor : undefined;
}

export function retainedUcpathFindings(deps: RunDetailQueryDeps, run: RunRecord, intent: WriteIntentRecord,
  retained: CommandAuditRecord | undefined): UcpathFindingsDetail {
  const canonical = deps.canonical;
  const descriptor = retainedDescriptor(canonical, run);
  const ack = retained?.parkedWriteCheck;
  if (intent.taskId !== "ucpath/create-termination" || canonical?.database === undefined || descriptor === undefined
    || retained === undefined || ack?.findingsIdentity === undefined) return { state: "unavailable" };
  const identity = ack.findingsIdentity;
  const { result, evidence } = ack;
  const target = result.target;
  const commandMismatch = () =>
    retained.request.type !== "check-parked-write" || retained.request.commandId !== result.commandId
    || retained.request.requestedBy !== "local-operator" || retained.request.source !== "run-detail"
    || result.requestedBy !== retained.request.requestedBy || canonicalJsonStringify(retained.request.target) !== canonicalJsonStringify(target)
    || target.installationId !== deps.authorityIdentity?.installationId || target.profileId !== deps.authorityIdentity?.profileId;
  const runMismatch = () =>
    target.runId !== run.envelope.runId || target.runVersion !== run.version || target.runAttempt !== run.envelope.attempt
    || target.workflowId !== run.envelope.workflow || target.itemId !== run.envelope.itemId || target.traceId !== run.envelope.traceId;
  const intentMismatch = () =>
    intent.status !== "parked" || target.writeIntentId !== intent.writeIntentId || target.intentVersion !== intent.version
    || target.intentGeneration !== intent.generation || target.writeAttemptId !== intent.currentAttemptId
    || target.bindingProofDigest !== intent.bindingProofDigest || target.occurrenceKeyDigest !== intent.idempotencyKeyDigest
    || intent.bindingProof.afterPrepareSpanPath !== `${target.traceId}/${target.nodeId}/prepare`;
  const identityMismatch = () =>
    identity.descriptorVersion !== descriptor.version || identity.contractFingerprint !== descriptor.contractFingerprint
    || Number(identity.claimGeneration) !== Number(run.claimGeneration)
    || result.probeTaskId !== UcpathReadTransactionFindings.id || result.provenance !== "system-probe" || result.state !== "unknown";
  const mismatched = () => commandMismatch() || runMismatch() || intentMismatch() || identityMismatch();
  if (mismatched() || evidence === undefined
    || result.evidenceDigest !== sha256Hex(canonicalJsonStringify({ target, state: result.state, code: result.code, evidence, findingsIdentity: identity }))) {
    throw new LogIdentityRefusedError("UCPATH_FINDINGS_EVIDENCE_MISMATCH");
  }
  verifyActivity(canonical.database, identity.activityId, target, result.observedAt);
  const { node } = requireWriteResolutionBinding({ arm: "recovery-probe", descriptor, run, intent, repositories: canonical.database.authority });
  if (node.id !== target.nodeId) throw new LogIdentityRefusedError("UCPATH_FINDINGS_NODE_MISMATCH");
  if (identity.implFingerprint !== taskImplFingerprint(UcpathReadTransactionFindings)) return { state: "unavailable" };
  return projectUcpathFindings(parseFindings(evidence), rebuildCommitInput(canonical.database.authority, descriptor, node, { run, intent }));
}

function parseFindings(evidence: NonNullable<Check["evidence"]>) {
  if (evidence.schemaHash !== deriveSchemaHash(UcpathReadTransactionFindings.output, "output")) {
    throw new LogIdentityRefusedError("UCPATH_FINDINGS_EVIDENCE_MISMATCH");
  }
  const parsed = UcpathTransactionFindingsReadSchema.safeParse(evidence.value);
  if (!parsed.success) throw new LogIdentityRefusedError("UCPATH_FINDINGS_PAYLOAD_INVALID");
  return parsed.data;
}

type Check = NonNullable<CommandAuditRecord["parkedWriteCheck"]>;
function verifyActivity(database: NonNullable<NonNullable<RunDetailQueryDeps["canonical"]>["database"]>,
  activityId: NonNullable<Check["findingsIdentity"]>["activityId"], target: Check["result"]["target"], observedAt: string) {
  const start = database.authority.timelineEvents.get(activityId);
  const end = database.authority.timelineEvents.get(deriveStableUuid("recovery-activity-ended", activityId));
  if (start?.payload.kind !== "recovery-activity-started" || end?.payload.kind !== "recovery-activity-ended") {
    throw new LogIdentityRefusedError("UCPATH_FINDINGS_ACTIVITY_UNCONFIRMED");
  }
  const { kind: _endKind, endedAt, ...ended } = end.payload;
  const { kind: _startKind, ...opened } = start.payload;
  const wrongActivity = () => canonicalJsonStringify(ended) !== canonicalJsonStringify(opened) || opened.activityId !== activityId || opened.operation !== "parked-write-check"
    || Date.parse(endedAt) < Date.parse(opened.openedAt) || Date.parse(endedAt) > Date.parse(observedAt);
  if (wrongActivity() || opened.runId !== target.runId || opened.workflow !== target.workflowId || opened.attempt !== target.runAttempt
    || opened.traceId !== target.traceId || opened.nodeId !== target.nodeId || opened.writeIntentId !== target.writeIntentId
    || opened.generation !== target.intentGeneration || opened.writeAttemptId !== target.writeAttemptId) {
    throw new LogIdentityRefusedError("UCPATH_FINDINGS_ACTIVITY_MISMATCH");
  }
}
