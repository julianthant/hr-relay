import assert from "node:assert/strict";
import { describe, it } from "vitest";
import {
  COMMAND_ASSISTANT_METADATA,
  COMMAND_EFFECT_BY_ACTION,
  CommandActionSchema,
  CommandEffectClassSchema,
  CommandRequestSchema,
  type CommandRequest,
} from "../../../src/rules/commands/commands.js";
import { HASH_A, NOW, UUID_1, UUID_2, UUID_3 } from "../../support/fixtures/phase1c-contract-fixtures.js";

const envelope = { commandId: UUID_1, requestedAt: NOW, requestedBy: "local-operator", source: "dashboard" };

type ActionCase = {
  valid: { family: CommandRequest["family"]; target: object; payload?: object };
  invalid: { target: object } | { payload: object };
};

const runTarget = { runId: UUID_2, expectedVersion: 1 };
const runVersionCase = {
  valid: { family: "run", target: runTarget },
  invalid: { target: { ...runTarget, expectedVersion: 0 } },
} satisfies ActionCase;
const writeTarget = {
  ...runTarget, writeIntentId: UUID_1, intentGeneration: 1, writeAttemptId: UUID_3, bindingProofDigest: HASH_A,
};
const writeResolutionCase = {
  valid: { family: "run", target: writeTarget, payload: { occurrenceKeyDigest: HASH_A } },
  invalid: { payload: { occurrenceKeyDigest: "invalid" } },
} satisfies ActionCase;

const ocrTarget = { runId: UUID_2, expectedRevision: 1 };
const recordId = `${HASH_A}#emergency-contact#1`;
const ocrDispositionCase = {
  valid: { family: "ocr-review", target: ocrTarget, payload: { recordId } },
  invalid: { payload: { recordId: UUID_3 } },
} satisfies ActionCase;
const runtimeTarget = { runtimeGeneration: 1 };
const intakeTarget = { intakeSessionId: UUID_2, expectedVersion: 1 };
const poolTarget = { workflowId: "onboarding", expectedVersion: 0 };
const memberTarget = { workerId: "worker-1", lifetimeId: UUID_3, expectedVersion: 1 };
const workerTarget = { ...memberTarget, workflowId: "onboarding" };
const workerMemberCase = {
  valid: { family: "worker-browser", target: workerTarget },
  invalid: { target: { ...workerTarget, lifetimeId: "invalid" } },
} satisfies ActionCase;
const browserTarget = { ...memberTarget, browserSessionId: UUID_2 };
const workerBrowserCase = {
  valid: { family: "worker-browser", target: browserTarget },
  invalid: { target: { ...browserTarget, lifetimeId: null } },
} satisfies ActionCase;
const parkedWriteTarget = {
  ...workerTarget, installationId: UUID_1, profileId: UUID_2, itemId: UUID_3,
  runId: UUID_2, runVersion: 1, runAttempt: 1, traceId: "sep-120000-0002", nodeId: "submit-write",
  writeIntentId: UUID_1, intentVersion: 1, intentGeneration: 1, writeAttemptId: UUID_3,
  bindingProofDigest: HASH_A, occurrenceKeyDigest: HASH_A,
};
const settingsTarget = { expectedRevision: 1 };
const settingsPayload = { settingsSchemaHash: HASH_A, patchFingerprint: HASH_A, patch: { "browser.headless": { set: false } } };
const protectedSettingsPayload = { protectedSchemaHash: HASH_A, writeId: UUID_3, entries: {} };
const notificationMember = { notificationId: UUID_3, expectedVersion: 1 };
const notificationTarget = { ...notificationMember, actorId: envelope.requestedBy };
const notificationCase = {
  valid: { family: "notification", target: notificationTarget },
  invalid: { target: { ...notificationTarget, expectedVersion: 0 } },
} satisfies ActionCase;
const emptyNotificationTarget = { actorId: envelope.requestedBy, members: [], matchingCount: 0 };
const notificationCollectionCase = {
  valid: { family: "notification", target: emptyNotificationTarget },
  invalid: { target: { ...emptyNotificationTarget, matchingCount: 1 } },
} satisfies ActionCase;

const actionCases = {
  "correct-ocr-record": {
    valid: {
      family: "ocr-review", target: ocrTarget,
      payload: {
        recordId, assertedEid: null,
        fields: {
          answers: [{ path: "employee.name", state: "absent", reason: "blank" }],
          blockingPaths: ["employee.name"], answersFingerprint: HASH_A,
        },
      },
    },
    invalid: { payload: { recordId, assertedEid: null } },
  },
  "discard-ocr-record": ocrDispositionCase,
  "restore-ocr-record": ocrDispositionCase,
  "add-ocr-record": {
    valid: { family: "ocr-review", target: ocrTarget, payload: { pages: [{ pageKind: "emergency-contact", sourcePage: 1 }] } },
    invalid: { payload: { pages: [] } },
  },
  "pause-all": {
    valid: { family: "application", target: runtimeTarget, payload: { targets: [] } },
    invalid: { payload: {} },
  },
  "pause-all-and-quit": {
    valid: { family: "application", target: runtimeTarget, payload: { confirmed: true, targets: [] } },
    invalid: { payload: { confirmed: false, targets: [] } },
  },
  "check-parked-write": {
    valid: { family: "worker-browser", target: parkedWriteTarget },
    invalid: { target: { ...parkedWriteTarget, occurrenceKeyDigest: "invalid" } },
  },
  "set-assistant-model-preference": {
    valid: {
      family: "assistant-model-preference", target: { profileId: UUID_2, epoch: 0, expectedRevision: 0 },
      payload: { slug: "gpt-6.2-sol", effort: "high" },
    },
    invalid: { payload: { slug: "gpt-6.2-sol" } },
  },
  "annotate-failure": {
    valid: { family: "failure-resolution", target: { ...runTarget, failureId: UUID_3 }, payload: { action: "resolve" } },
    invalid: { payload: { action: "resolve", note: "Reviewed" } },
  },
  "set-batch-grouping": {
    valid: { family: "workflow-batch", target: { batchId: UUID_2, expectedVersion: 1 }, payload: { groupInQueue: false } },
    invalid: { payload: { groupInQueue: "false" } },
  },
  "start-run": {
    valid: {
      family: "start", target: { workflowId: "onboarding", startPlanId: UUID_2, expectedVersion: 1 },
      payload: {
        descriptorFingerprint: HASH_A, configFingerprint: HASH_A, ingressSchemaHash: HASH_A,
        canonicalInputSchemaHash: HASH_A, inputFingerprint: HASH_A,
      },
    },
    invalid: {
      payload: {
        descriptorFingerprint: HASH_A, configFingerprint: HASH_A, ingressSchemaHash: HASH_A,
        canonicalInputSchemaHash: HASH_A,
      },
    },
  },
  "inspect-intake": {
    valid: { family: "intake", target: intakeTarget, payload: {} },
    invalid: { payload: { headerRowIndex: -1 } },
  },
  "confirm-intake-mapping": {
    valid: {
      family: "intake", target: intakeTarget,
      payload: { targetFieldId: "employee.name", sourceColumnId: "ZW1wbG95ZWU", headerFingerprint: HASH_A },
    },
    invalid: { payload: { targetFieldId: "employee.name", sourceColumnId: "short", headerFingerprint: HASH_A } },
  },
  "correct-intake-row": {
    valid: { family: "intake", target: intakeTarget, payload: { sourceRow: 1, field: "employee.name", correctedValue: "Example" } },
    invalid: { payload: { sourceRow: 0, field: "employee.name", correctedValue: "Example" } },
  },
  "exclude-intake-row": {
    valid: { family: "intake", target: intakeTarget, payload: { sourceRow: 1, reason: "Outside this batch" } },
    invalid: { payload: { sourceRow: 1, reason: "" } },
  },
  "validate-intake": {
    valid: { family: "intake", target: intakeTarget },
    invalid: { payload: {} },
  },
  "enqueue-intake-manifest": {
    valid: { family: "intake", target: intakeTarget, payload: { dryRun: true } },
    invalid: { payload: {} },
  },
  "plan-worker-count": {
    valid: { family: "worker-browser", target: poolTarget, payload: { desiredWorkers: 0 } },
    invalid: { payload: { desiredWorkers: -1 } },
  },
  "spawn-worker": {
    valid: { family: "worker-browser", target: poolTarget, payload: { workerId: "worker-1" } },
    invalid: { payload: {} },
  },
  "stop-worker": workerMemberCase,
  "remove-worker": workerMemberCase,
  "retry-worker": workerMemberCase,
  "pause-worker": workerMemberCase,
  "resume-worker": workerMemberCase,
  "refresh-browser": workerBrowserCase,
  "reopen-browser": workerBrowserCase,
  "apply-settings": {
    valid: { family: "settings", target: settingsTarget, payload: settingsPayload },
    invalid: { payload: { ...settingsPayload, patch: {} } },
  },
  "apply-protected-settings": {
    valid: { family: "settings", target: settingsTarget, payload: protectedSettingsPayload },
    invalid: { payload: { ...protectedSettingsPayload, entries: { unexpectedSetting: { clear: true } } } },
  },
  retry: runVersionCase,
  "recover-run": runVersionCase,
  pause: runVersionCase,
  resume: runVersionCase,
  cancel: runVersionCase,
  bump: runVersionCase,
  rename: {
    valid: { family: "run", target: runTarget, payload: { displayName: "Example run" } },
    invalid: { payload: { displayName: 3 } },
  },
  delete: runVersionCase,
  "recheck-write": {
    valid: writeResolutionCase.valid,
    invalid: { payload: { ...writeResolutionCase.valid.payload, transactionId: "invalid" } },
  },
  "resolve-write-absent": writeResolutionCase,
  "fail-read-back": writeResolutionCase,
  "resolve-workbook-row": {
    valid: {
      family: "run", target: { ...runTarget, libraryId: "library-1", operationId: "operation-1", receiptDigest: HASH_A, workbookVersion: 1 },
      payload: { sheetId: "sheet-1", rowId: "row-1" },
    },
    invalid: { payload: { sheetId: "sheet-1" } },
  },
  "resolve-workbook-reference-row": {
    valid: {
      family: "run",
      target: { ...runTarget, libraryId: "library-1", typeId: "roster", referenceDigest: HASH_A, key: "sample", workbookVersion: 1, gateId: "roster-choice" },
      payload: { sheetId: "sheet-1", rowId: "row-1" },
    },
    invalid: { payload: { sheetId: "sheet-1", rowId: "row-1", workbookVersion: 0 } },
  },
  "resolve-gate": {
    valid: {
      family: "gate", target: { ...runTarget, gateId: "identity-approval" },
      payload: { result: { schemaHash: HASH_A, value: "approved" } },
    },
    invalid: { payload: { result: { value: "approved" } } },
  },
  "notification-read": notificationCase,
  "notification-unread": notificationCase,
  "notification-snooze": notificationCase,
  "notification-unsnooze": notificationCase,
  "notification-read-all": notificationCollectionCase,
  "notification-unread-all": notificationCollectionCase,
  "notification-snooze-all": notificationCollectionCase,
  "notification-unsnooze-all": notificationCollectionCase,
  "notification-clear": {
    valid: {
      family: "notification",
      target: { actorId: envelope.requestedBy, members: [notificationMember], matchingCount: 1 },
    },
    invalid: { target: emptyNotificationTarget },
  },
  "notification-read-listed": {
    valid: {
      family: "notification",
      target: { actorId: envelope.requestedBy, members: [notificationMember], matchingCount: 1 },
    },
    invalid: { target: emptyNotificationTarget },
  },
} satisfies Record<(typeof CommandActionSchema.options)[number], ActionCase>;

describe.each(CommandActionSchema.options)("%s command", (action) => {
  const { valid, invalid } = actionCases[action];
  const request = { ...envelope, type: action, ...valid };

  it("accepts the minimal request", () => {
    assert.deepEqual(CommandRequestSchema.parse(request), request);
  });

  it("rejects a malformed target or payload", () => {
    assert.equal(CommandRequestSchema.safeParse({ ...request, ...invalid }).success, false);
  });

  it("declares an effect class and assistant summary", () => {
    assert.ok(Object.hasOwn(COMMAND_EFFECT_BY_ACTION, action), `${action} needs an effect class`);
    CommandEffectClassSchema.parse(COMMAND_EFFECT_BY_ACTION[action]);
    assert.ok(Object.hasOwn(COMMAND_ASSISTANT_METADATA, action), `${action} needs assistant metadata`);
    assert.match(COMMAND_ASSISTANT_METADATA[action], /\S/u);
  });
});
