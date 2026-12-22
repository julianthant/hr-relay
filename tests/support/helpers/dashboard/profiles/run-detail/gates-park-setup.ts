import { publicWriteTarget } from "../../../../../../src/backend/runs/commands/write-command-target.js";
import { parkedWriteDecision } from "../../../../../../src/backend/runs/queries/run-detail/gate-park.js";
import { ActionDescriptorWireSchema } from "../../../../../../src/models/dashboard/actions.js";
import { traceOf } from "../../../../fixtures/dashboard/fixture-identity.js";
import { sectionResponse } from "../../../../fixtures/dashboard/run-detail/section-wire.js";
import { SubjectProofSchema, WriteIntentRecordSchema, WriteAttemptRecordSchema, deriveWriteBindingProofDigest, deriveIdempotencyKeyDigest } from "../../../../../../src/rules/write-safety/write-safety.js";
import { deriveWriteAuthorityReason } from "../../../../../../src/rules/write-safety/write-authority-reason.js";
import { idempotencyKeyDigestReference } from "../../../../../../src/rules/redaction/redaction.js";
import type * as FixtureGateTypes from "../../../../fixtures/dashboard/fixture-gate.js";
import type * as FixtureIdentityTypes from "../../../../fixtures/dashboard/fixture-identity.js";
import type * as FixtureQueueTypes from "../../../../fixtures/dashboard/fixture-queue.js";

type Setup = {
  buildFixtureIdentityGate: typeof FixtureGateTypes.buildFixtureIdentityGate;
  at: typeof FixtureIdentityTypes.at;
  uuidOf: typeof FixtureIdentityTypes.uuidOf;
  FIXTURE_IDS: typeof FixtureQueueTypes.FIXTURE_IDS;
};

const PARKED_WRITE_SYSTEM = "ucpath";

const PARKED_WRITE_REVISION = 6;

function identityGates({ buildFixtureIdentityGate, at, FIXTURE_IDS }: Setup) {
  const FIXTURE_IDENTITY_GATE = { ...buildFixtureIdentityGate({
    runId: FIXTURE_IDS.openGateRun,
    label: "Identity Approval",
    parkedAt: at(49),
    order: 4,
    expectedVersion: 5,
    observedAt: at(48),
    documentName: "Morrow, Bea",
  }) };

  const FIXTURE_IDENTITY_GATE_NAME_MISMATCH = { ...buildFixtureIdentityGate({
    runId: FIXTURE_IDS.gateNameMismatchRun,
    label: "Identity Approval",
    parkedAt: at(24),
    order: 4,
    expectedVersion: 44,
    observedAt: at(23),
    documentName: "Okonkwo, Adaeze",
  }) };
  return { FIXTURE_IDENTITY_GATE, FIXTURE_IDENTITY_GATE_NAME_MISMATCH };
}

function parkedIntent({ at, uuidOf, FIXTURE_IDS }: Setup) {
  const PARKED_WRITE_INTENT_ID = uuidOf(906);

  const PARKED_WRITE_PROOF = SubjectProofSchema.parse({
    kind: "subject-match", version: 1, proofId: uuidOf(907), runId: FIXTURE_IDS.parkedRun,
    attempt: 1, leaseId: uuidOf(908), taskId: "ucpath/terminate-person",
    observationId: "ucpath.termination.subject", pageStateId: "ucpath.termination-ready",
    expected: { kind: "person", identifierKind: "eid", bindingDigest: "3".repeat(64), displaySuffix: "7012" },
    observed: { kind: "person", identifierKind: "eid", bindingDigest: "3".repeat(64), displaySuffix: "7012" },
    match: "match", observedAt: at(44), afterPrepareSpanPath: "termination/prepare",
  });

  const PARKED_WRITE_BINDING_DIGEST = deriveWriteBindingProofDigest(PARKED_WRITE_PROOF);

  const PARKED_WRITE_KEY = "10807012|termination|2026-08-28";

  const PARKED_WRITE_REASON = deriveWriteAuthorityReason("post-click-verifier-unknown", "probe", "fixture verifier unknown");

  const PARKED_WRITE_ATTEMPT = WriteAttemptRecordSchema.parse({
    writeAttemptId: uuidOf(909), writeIntentId: PARKED_WRITE_INTENT_ID, generation: 1,
    runId: FIXTURE_IDS.parkedRun, runAttempt: 1, leaseId: PARKED_WRITE_PROOF.leaseId,
    bindingProof: PARKED_WRITE_PROOF, bindingProofDigest: PARKED_WRITE_BINDING_DIGEST,
    fencedAt: at(44), recordedAt: at(45),
    outcome: { state: "parked", code: "unknown", message: "Fixture verification unknown", authorityReason: PARKED_WRITE_REASON },
  });

  const PARKED_WRITE_INTENT = WriteIntentRecordSchema.parse({
    writeIntentId: PARKED_WRITE_INTENT_ID, workflowId: "person-lookup", itemId: uuidOf(910),
    taskId: PARKED_WRITE_PROOF.taskId, system: "ucpath", idempotencyKey: PARKED_WRITE_KEY,
    idempotencyKeyDigest: deriveIdempotencyKeyDigest("ucpath", PARKED_WRITE_KEY),
    currentAttemptId: PARKED_WRITE_ATTEMPT.writeAttemptId, generation: 1, runId: FIXTURE_IDS.parkedRun,
    runAttempt: 1, bindingProof: PARKED_WRITE_PROOF, bindingProofDigest: PARKED_WRITE_BINDING_DIGEST,
    fencedAt: at(44), version: 2, createdAt: at(44), updatedAt: at(45), status: "parked",
    parkedCode: "unknown", message: "Fixture verification unknown", authorityReason: PARKED_WRITE_REASON,
  });

  const PARKED_WRITE_TARGET = publicWriteTarget({ writeIntentId: PARKED_WRITE_INTENT.writeIntentId,
    intentGeneration: PARKED_WRITE_INTENT.generation, writeAttemptId: PARKED_WRITE_ATTEMPT.writeAttemptId,
    bindingProofDigest: PARKED_WRITE_BINDING_DIGEST, occurrenceKeyDigest: PARKED_WRITE_INTENT.idempotencyKeyDigest });
  return { PARKED_WRITE_INTENT_ID, PARKED_WRITE_INTENT, PARKED_WRITE_TARGET };
}

function proofContract() {
  return {
      state: "served",
      commitTaskId: "ucpath/terminate-person",
      completionKind: "save-verify",
      schemaHash: "c".repeat(64),
      fields: [
        { kind: "fixed", path: "kind", value: "ucpath-termination" },
        { kind: "text", path: "emplId", pattern: "^10\\d{6}$", serverOnlyRules: false },
        {
          kind: "text",
          path: "effectiveDate",
          pattern: "^(0[1-9]|1[0-2])/(0[1-9]|[12]\\d|3[01])/\\d{4}$",
          serverOnlyRules: false,
        },
        { kind: "text", path: "transactionId", pattern: "^T\\d{6,}$", serverOnlyRules: false },
        {
          kind: "choice",
          path: "approvalStatus",
          options: ["Approved", "Denied", "Error", "Manually Processed", "Pending", "Pushed Back"],
        },
        { kind: "text", path: "displayedName", minLength: 1, serverOnlyRules: false },
        { kind: "fixed", path: "source", value: "ss-smart-hr-detail-read" },
      ],
  } as const;
}

function parkedActions(PARKED_WRITE_TARGET: ReturnType<typeof parkedIntent>["PARKED_WRITE_TARGET"]) {
  return [
      {
        key: "recheck-write",
        label: "Check again",
        detail: "Files nothing.",
        intent: "warning",
        icon: "resolve",
        placement: ["banner", "footer"],
        kind: "command",
        command: "recheck-write",
        expectedVersion: PARKED_WRITE_REVISION,
        confirm: {
          title: "Check the target system again",
          body: "Reads ucpath; submits nothing.",
          confirmLabel: "Check again",
          tone: "neutral",
        },
        writeTarget: PARKED_WRITE_TARGET,
      },
      {
        key: "confirm-write-saved",
        label: "Saved",
        detail: "Relay checks for a matching record and records your confirmation.",
        intent: "warning",
        icon: "resolve",
        placement: ["review"],
        kind: "command",
        command: "recheck-write",
        confirmsSaved: true,
        expectedVersion: PARKED_WRITE_REVISION,
        confirm: {
          title: "Confirm the write saved",
          body: "Relay reads ucpath; submits nothing. It records your confirmation only if one record matches.",
          confirmLabel: "It saved",
          tone: "neutral",
        },
        writeTarget: PARKED_WRITE_TARGET,
      },
      {
        key: "resolve-write-absent",
        label: "I confirmed it is NOT there",
        detail: "Relay checks the system before filing again.",
        intent: "primary",
        icon: "resolve",
        placement: ["banner", "footer"],
        kind: "command",
        command: "resolve-write-absent",
        expectedVersion: PARKED_WRITE_REVISION,
        confirm: {
          title: "Confirm the transaction is absent",
          body: `Relay reads ${PARKED_WRITE_SYSTEM} again and files only if the write is absent.`,
          confirmLabel: "It is not there",
          tone: "destructive",
        },
        writeTarget: PARKED_WRITE_TARGET,
      },
  ] as const;
}

function parkedWrite({ at, uuidOf, FIXTURE_IDS }: Setup, { PARKED_WRITE_INTENT_ID, PARKED_WRITE_TARGET }: ReturnType<typeof parkedIntent>) {
  const PARKED_WRITE_BASE = {
    acceptsTransactionId: true,
    runId: FIXTURE_IDS.parkedRun,
    native: { eventId: uuidOf(9960), order: 50, runId: FIXTURE_IDS.parkedRun, attempt: 1, traceId: traceOf(6), nodeId: "terminate" },
    writeIntentId: PARKED_WRITE_INTENT_ID,
    generation: 1,
    runAttempt: 1,
    system: PARKED_WRITE_SYSTEM,
    taskId: "ucpath/terminate-person",
    idempotencyKeyDigest: "7".repeat(64),
    fencedAt: at(44),
    parkedAt: at(45),
    parkedCode: "unknown",
    parkedMessage: `Write intent ${PARKED_WRITE_INTENT_ID} is parked (unknown) for `
      + `${idempotencyKeyDigestReference("7".repeat(64))}. Verify the target system, then use one typed resolution.`,
    subject: {
      state: "subject-match",
      proofId: uuidOf(907),
      observedAt: at(44),
      evidence: {
        kind: "person",
        identifierKind: "eid",
        bindingDigest: "3".repeat(64),
        displaySuffix: "7012",
      },
    },
    proofContract: proofContract(),
    actions: parkedActions(PARKED_WRITE_TARGET),
  } as const;

  const FIXTURE_PARKED_WRITE = { ...PARKED_WRITE_BASE,
    decision: parkedWriteDecision({ taskId: PARKED_WRITE_BASE.taskId, parkedCode: PARKED_WRITE_BASE.parkedCode, readBack: false, acceptsTransactionId: PARKED_WRITE_BASE.acceptsTransactionId },
      ActionDescriptorWireSchema.array().parse(PARKED_WRITE_BASE.actions)) };
  return FIXTURE_PARKED_WRITE;
}

export function createGatesParkSetup(setup: Setup) {
  const { FIXTURE_IDS } = setup;
  const { FIXTURE_IDENTITY_GATE, FIXTURE_IDENTITY_GATE_NAME_MISMATCH } = identityGates(setup);
  const intent = parkedIntent(setup);
  const { PARKED_WRITE_INTENT } = intent;
  const FIXTURE_PARKED_WRITE = parkedWrite(setup, intent);
  const FIXTURE_GATE_PARK_SECTIONS = Object.freeze({
    [FIXTURE_IDS.parkedRun]: Object.freeze({
      "parked-write": sectionResponse({ section: "parked-write", payload: FIXTURE_PARKED_WRITE }),
    }),
    [FIXTURE_IDS.openGateRun]: Object.freeze({
      "identity-gate": sectionResponse({
        section: "identity-gate",
        payload: { state: "available", value: FIXTURE_IDENTITY_GATE },
      }),
    }),
    [FIXTURE_IDS.gateNameMismatchRun]: Object.freeze({
      "identity-gate": sectionResponse({
        section: "identity-gate",
        payload: { state: "available", value: FIXTURE_IDENTITY_GATE_NAME_MISMATCH },
      }),
    }),
  });

  return { PARKED_WRITE_INTENT, FIXTURE_IDENTITY_GATE, FIXTURE_IDENTITY_GATE_NAME_MISMATCH, FIXTURE_PARKED_WRITE, FIXTURE_GATE_PARK_SECTIONS };
}
