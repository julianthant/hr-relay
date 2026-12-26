import { deriveSchemaHash } from "../../../../src/models/validation/schema-bound-value.js";
import { descriptorRuntimeNodes } from "../../../../src/workflow-kit/workflow.js";
import { writeContractViewsOf } from "../../../../src/backend/app/composition/dashboard/run-detail-descriptors.js";
import { DESCRIPTORS } from "../../../../src/backend/app/registries/workflow-registry.js";
import { publicWriteTarget, resolveWriteCommandTarget } from "../../../../src/backend/runs/commands/write-command-target.js";
import { createProfileFixtureSet } from "../../../support/helpers/admission-fixture.js";
import { createRunDetailTestWorld } from "../../../support/helpers/backend/run-detail-world.js";
import assert from "node:assert/strict";
import { afterAll, afterEach, describe, it } from "vitest";
import { availableSections, buildRunDetail, buildRunSection, readRunPanel, resolveSavedWriteAnswer,
  type RunDetailQueryDeps, type RunDetailWriteContractView } from "../../../../src/backend/runs/queries/run-detail.js";
import { snapshotOfPanel } from "../../../support/helpers/dashboard/serve-run-panel.js";
import { projectRunLogs } from "../../../../src/dashboard/state/run-wiring-adapter.js";
import { ParkedWriteDetailWireSchema } from "../../../../src/models/dashboard/run-detail.js";
import { RepeatOccurrenceSchema, repeatOccurrenceKey } from "../../../../src/models/run/rerun.js";
import { PositiveIntSchema } from "../../../../src/rules/identity/ids.js";
import { RunRecordSchema } from "../../../../src/models/run/record.js";
import { CommandRequestSchema, SavedWriteAnswerRequestSchema } from "../../../../src/rules/commands/commands.js";
import { deriveWriteAuthorityReason } from "../../../../src/rules/write-safety/write-authority-reason.js";
import { WriteIntentRecordSchema, deriveIdempotencyKeyDigest, deriveWriteBindingProofDigest, type WriteIntentRecord } from "../../../../src/rules/write-safety/write-safety.js";
import { FIXTURE_PARKED_WRITE } from "../../../support/fixtures/dashboard/fixture-day.js";
import { FIXTURE_PARKED_WRITE_INTENT } from "../../../support/fixtures/dashboard/run-detail/gates-park.js";
import { IDEMPOTENCY_KEY, IDEMPOTENCY_KEY_DIGEST, NOW, SUBJECT_PROOF, UNSCOPED_PROOF } from "../../../support/fixtures/phase1c-contract-fixtures.js";
import { queuedEventOf, runRecordOf, uuidOf, type DashboardWorld } from "../../../support/helpers/backend/dashboard-harness.js";

const profileFixtures = createProfileFixtureSet();
afterAll(() => profileFixtures.close());

const {world, RUN_ID, cleanup } = createRunDetailTestWorld(profileFixtures.create);

afterEach(cleanup);
const ITEM_ID = uuidOf(5001);
const INTENT_ID = uuidOf(11);
const ATTEMPT_ID = uuidOf(12);
const PARK_MESSAGE =
  "recovery probe is indeterminate for key 10101010|termination|2026-08-01: the results grid never rendered";

function proofFor(base: unknown): Record<string, unknown> {
  return { ...(base as Record<string, unknown>), runId: RUN_ID };
}

function parkedIntentOf(input: Readonly<{
  generation?: number;
  readBack?: boolean;
  proof?: unknown;
  status?: "parked" | "attempting";
  taskId?: string;
  system?: string;
  idempotencyKey?: string;
  occurrence?: unknown;
}> = {}) {
  const proof = proofFor(input.proof ?? SUBJECT_PROOF);
  const status = input.status ?? "parked";
  const system = input.system ?? "ucpath";
  const intent = WriteIntentRecordSchema.parse({
    writeIntentId: INTENT_ID,
    workflowId: "person-lookup",
    itemId: ITEM_ID,
    taskId: input.taskId ?? "ucpath/terminate-person",
    system,
    idempotencyKey: input.idempotencyKey ?? IDEMPOTENCY_KEY,
    idempotencyKeyDigest: input.idempotencyKey === undefined ? IDEMPOTENCY_KEY_DIGEST
      : deriveIdempotencyKeyDigest(system, input.idempotencyKey),
    ...(input.occurrence === undefined ? {} : { occurrence: input.occurrence }),
    currentAttemptId: ATTEMPT_ID,
    generation: input.generation ?? 1,
    runId: RUN_ID,
    runAttempt: 1,
    bindingProof: proof,
    bindingProofDigest: deriveWriteBindingProofDigest(proof),
    fencedAt: NOW,
    version: 1,
    createdAt: NOW,
    updatedAt: NOW,
    ...(status === "parked"
      ? { status, parkedCode: "unknown", message: PARK_MESSAGE,
        authorityReason: deriveWriteAuthorityReason(input.readBack ? "post-click-verifier-unknown" : "post-fence-commit-exception", "exception", PARK_MESSAGE) }
      : { status }),
  });
  if (intent.status !== "parked" && intent.status !== "attempting") throw new Error("fixture intent is not fenced");
  return intent;
}

const PARKED_LIFECYCLE = {
  state: "parked-write",
  writeIntentId: INTENT_ID,
  intentGeneration: 1,
  parkedAt: NOW,
  code: "unknown",
  message: PARK_MESSAGE,
} as const;

function depsOf(w: DashboardWorld, writeContracts: RunDetailWriteContractView[] | null = []): RunDetailQueryDeps {
  return { runReader: w.runReader, timeline: w.timeline,
    stateRoot: w.stateRoot,
    projection: w.projection,
    authority: w.authority,
    descriptors: {
      resolve: () => (writeContracts === null ? undefined : { details: [], writeContracts }),
    },
  };
}

const DESCRIBED_TERMINATION_PROOF: RunDetailWriteContractView = {
  commitTaskId: "ucpath/terminate-person",
  completionKind: "save-verify",
  proofSchemaHash: "c".repeat(64),
  proof: {
    state: "described",
    fields: [
      { kind: "fixed", path: "kind", value: "ucpath-termination" },
      { kind: "text", path: "transactionId", pattern: "^T\\d{6,}$", serverOnlyRules: false },
    ],
  },
};

function seed(
  w: DashboardWorld,
  input?: Readonly<{ lifecycle?: unknown; intent?: WriteIntentRecord | null; version?: number }>,
): void {
  queuedEventOf(w, {
    seed: 1,
    enqueuedAt: NOW,
    version: input?.version ?? 4,
    lifecycle: input?.lifecycle ?? PARKED_LIFECYCLE,
  });
  const intent = input?.intent === undefined ? parkedIntentOf() : input.intent;
  if (intent !== null) w.authority.putWriteIntent(intent);
}

function parkedSection(w: DashboardWorld, writeContracts?: RunDetailWriteContractView[]) {
  const response = buildRunSection(depsOf(w, writeContracts), RUN_ID, "parked-write");
  if (response.section !== "parked-write") throw new Error("wrong section");
  return response.payload;
}

describe("the parked-write run-detail section (ref write-safety §4.1)", () => {
  it("serves the exact recorded parked event identity and leaves absent native evidence absent", async () => {
    const w = await world();
    const run = runRecordOf({ seed: 1 });
    const proof = { ...SUBJECT_PROOF, runId: RUN_ID, afterPrepareSpanPath: `${run.envelope.traceId}/termination/prepare` };
    seed(w, { intent: parkedIntentOf({ proof }) });
    assert.equal(parkedSection(w).native, undefined);
    const appended = w.timeline.append({ schemaVersion: 1, eventId: uuidOf(9801), workflow: "person-lookup",
      scope: { kind: "run", runId: RUN_ID }, occurredAt: NOW, recordedAt: NOW, retentionDate: "2026-07-31",
      source: { kind: "native" }, payload: { kind: "write-parked", workflow: "person-lookup", runId: RUN_ID,
        attempt: 1, traceId: run.envelope.traceId, nodeId: "termination", writeIntentId: INTENT_ID, generation: 1 } });
    if (appended.state === "queued") throw new Error("expected evidence");
    assert.deepEqual(parkedSection(w).native, { eventId: appended.record.eventId, order: appended.record.cursor,
      runId: RUN_ID, attempt: 1, traceId: run.envelope.traceId, nodeId: "termination" });
  });

  it("refuses a repeated read-back park event on a different node", async () => {
    const w = await world();
    const run = runRecordOf({ seed: 1 });
    const proof = { ...SUBJECT_PROOF, runId: RUN_ID, afterPrepareSpanPath: `${run.envelope.traceId}/termination/prepare` };
    seed(w, { intent: parkedIntentOf({ proof, readBack: true }) });
    for (const [index, nodeId] of ["termination", "different-write"].entries()) {
      w.timeline.append({ schemaVersion: 1, eventId: uuidOf(9801 + index), workflow: "person-lookup",
        scope: { kind: "run", runId: RUN_ID }, occurredAt: NOW, recordedAt: NOW, retentionDate: "2026-07-31",
        source: { kind: "native" }, payload: { kind: "write-parked", workflow: "person-lookup", runId: RUN_ID,
          attempt: 1, traceId: run.envelope.traceId, nodeId, writeIntentId: INTENT_ID, generation: 1 } });
    }
    assert.throws(() => parkedSection(w), /RUN_LOG_WRITE_NATIVE_IDENTITY_DUPLICATE/u);
  });

  it("advertises and serves the section with the durable intent's exact facts", async () => {
    const w = await world();
    seed(w);

    const detail = buildRunDetail(depsOf(w), RUN_ID);
    assert.ok(detail.availableSections.includes("parked-write"));
    assert.equal(detail.header.status, "blocked");

    const payload = parkedSection(w);
    assert.equal(payload.runId, RUN_ID);
    assert.equal(payload.writeIntentId, INTENT_ID);
    assert.equal(payload.generation, 1);
    assert.equal(payload.runAttempt, 1);
    assert.equal(payload.system, "ucpath");
    assert.equal(payload.taskId, "ucpath/terminate-person");
    assert.equal(payload.acceptsTransactionId, false, "missing canonical contract cannot accept a typed ID");
    assert.equal(payload.idempotencyKeyDigest, IDEMPOTENCY_KEY_DIGEST);
    assert.equal(payload.fencedAt, NOW);
    assert.equal(payload.parkedAt, NOW);
    assert.equal(payload.parkedCode, "unknown");
    assert.equal(payload.decision?.type, "write-unknown");
    assert.doesNotMatch(JSON.stringify(payload.decision), /retry/iu);
    assert.deepEqual(payload.decision?.options.map(({ id, send, recommended, input }) => [id, send, recommended, input]), [
      ["saved", { via: "action", actionKey: "confirm-write-saved" }, undefined, undefined],
      ["not-saved", { via: "action", actionKey: "resolve-write-absent" }, undefined, undefined],
      ["mark-as-failed", { via: "action", actionKey: "fail-read-back" }, undefined, undefined],
    ]);
    assert.equal(payload.parkedMessage.includes(IDEMPOTENCY_KEY), false);
    assert.equal(payload.parkedMessage.includes("10101010"), false);
    assert.ok(payload.parkedMessage.includes(IDEMPOTENCY_KEY_DIGEST.slice(0, 12)));
  });

  it("serves the subject as the durable binding evidence, both proof kinds", async () => {
    const w = await world();
    seed(w);
    const subject = parkedSection(w).subject;
    assert.equal(subject.state, "subject-match");
    if (subject.state !== "subject-match") throw new Error("unreachable");
    for (const displaySuffix of ["1", "1".repeat(33), "12/34"]) {
      assert.equal(ParkedWriteDetailWireSchema.safeParse({
        ...parkedSection(w), subject: { ...subject, evidence: { ...subject.evidence, displaySuffix } },
      }).success, false);
    }
    assert.equal(subject.proofId, SUBJECT_PROOF.proofId);
    assert.equal(subject.observedAt, NOW);
    assert.deepEqual(subject.evidence, {
      kind: "person",
      identifierKind: "eid",
      bindingDigest: "a".repeat(64),
      displaySuffix: "1234",
    });

    const unscoped = await world();
    seed(unscoped, { intent: parkedIntentOf({ proof: UNSCOPED_PROOF }) });
    const other = parkedSection(unscoped).subject;
    assert.equal(other.state, "unscoped");
    if (other.state !== "unscoped") throw new Error("unreachable");
    assert.equal(other.reviewedReasonId, "document-without-person-scope");
    assert.ok(!("evidence" in other));
  });

  it("leaks no direct identifier or permanent key into the served bytes", async () => {
    const w = await world();
    seed(w);
    const serialized = JSON.stringify(parkedSection(w));

    assert.ok(!serialized.includes(IDEMPOTENCY_KEY));
    assert.ok(serialized.includes(IDEMPOTENCY_KEY_DIGEST));
    assert.ok(!serialized.includes("10101010"));
    assert.ok(serialized.includes('"displaySuffix":"1234"'));
    assert.ok(!serialized.includes("ucpathPassword"));
  });

  describe("the served proof contract", () => {
    it("serves the composition root's derived hash and field list verbatim", async () => {
      const w = await world();
      seed(w);
      const contract = parkedSection(w, [DESCRIBED_TERMINATION_PROOF]).proofContract;
      assert.equal(contract.state, "served");
      if (contract.state !== "served") throw new Error("unreachable");
      assert.equal(contract.commitTaskId, "ucpath/terminate-person");
      assert.equal(contract.completionKind, "save-verify");

      assert.equal(contract.schemaHash, "c".repeat(64));
      assert.deepEqual(contract.fields.map((field) => field.path), ["kind", "transactionId"]);
    });

    it("serves retained parked evidence without execution choices when the descriptor is missing", async () => {
      const w = await world();
      const { traceId } = runRecordOf({ seed: 1 }).envelope;
      const proof = { ...SUBJECT_PROOF, runId: RUN_ID, afterPrepareSpanPath: `${traceId}/termination/prepare` };
      seed(w, { intent: parkedIntentOf({ proof }) });
      w.timeline.append({ schemaVersion: 1, eventId: uuidOf(9801), workflow: "person-lookup",
        scope: { kind: "run", runId: RUN_ID }, occurredAt: NOW, recordedAt: NOW, retentionDate: "2026-07-31",
        source: { kind: "native" }, payload: { kind: "write-parked", workflow: "person-lookup", runId: RUN_ID,
          attempt: 1, traceId, nodeId: "termination", writeIntentId: INTENT_ID, generation: 1 } });
      const panel = await readRunPanel(depsOf(w, null), RUN_ID, new AbortController().signal);
      assert.equal(panel.detail.header.workflowUnavailable, true);
      const parked = panel.sections.find(section => section.section === "parked-write");
      assert.ok(parked?.section === "parked-write");
      const contract = parked.payload.proofContract;
      assert.equal(contract.state, "unavailable");
      if (contract.state !== "unavailable") throw new Error("unreachable");
      assert.match(contract.reason, /no registered descriptor/);
      assert.equal(parked.payload.workflowUnavailable, true);
      assert.deepEqual(parked.payload.actions, []);
      assert.deepEqual(parked.payload.decision?.options, []);
      assert.equal(parked.payload.check?.state, "unavailable");
      assert.equal(parked.payload.writeIntentId, INTENT_ID);
      assert.deepEqual(parked.payload.subject, { state: "unavailable" });
      assert.equal(parked.payload.lastCheck, undefined);
      assert.equal(panel.detail.header.workflowId, "unavailable-workflow");
      assert.doesNotMatch(JSON.stringify([panel.detail.header, parked.payload]), new RegExp(`person-lookup|displaySuffix|${SUBJECT_PROOF.proofId}`, "u"));
      assert.equal(ParkedWriteDetailWireSchema.safeParse({ ...parked.payload, workflowUnavailable: undefined }).success, false);
      const projection = projectRunLogs(snapshotOfPanel(panel), { artifactUrl: () => assert.fail("no artifacts were recorded") });
      const entry = projection.steps.find(step => step.id === INTENT_ID)?.entries[0];
      assert.ok(entry?.kind === "decision");
      assert.equal(entry.decision.served, undefined);
    });

    it("names the missing transaction node when no contract commits this task", async () => {
      const w = await world();
      seed(w);
      const contract = parkedSection(w, [{
        ...DESCRIBED_TERMINATION_PROOF,
        commitTaskId: "ucpath/some-other-commit",
      }]).proofContract;
      assert.equal(contract.state, "unavailable");
      if (contract.state !== "unavailable") throw new Error("unreachable");
      assert.match(contract.reason, /ucpath\/terminate-person/);
      assert.match(contract.reason, /transaction-node/);
    });

    it("passes an undescribable proof's own reason through instead of guessing a shape", async () => {
      const w = await world();
      seed(w);
      const contract = parkedSection(w, [{
        ...DESCRIBED_TERMINATION_PROOF,
        proof: { state: "undescribable", reason: 'proof field "rows" is a zod "array"' },
      }]).proofContract;
      assert.equal(contract.state, "unavailable");
      if (contract.state !== "unavailable") throw new Error("unreachable");
      assert.match(contract.reason, /is a zod "array"/);
      assert.match(contract.reason, /will guess at a shape/);
    });
  });

  it("serves both typed resolutions, targeted at this exact intent generation", async () => {
    const w = await world();
    seed(w);
    const { actions } = parkedSection(w);

    assert.deepEqual(
      actions.map((action) => (action.kind === "command" ? action.command : action.kind)),
      ["recheck-write", "recheck-write", "resolve-write-absent", "fail-read-back"],
    );
    for (const action of actions) {
      assert.equal(action.kind, "command");
      if (action.kind !== "command") throw new Error("unreachable");
      assert.equal(action.expectedVersion, 4);
      assert.equal(action.confirmsSaved, action.key === "confirm-write-saved" ? true : undefined);
      assert.deepEqual(action.writeTarget, { writeIntentId: INTENT_ID, intentGeneration: 1,
        writeAttemptId: ATTEMPT_ID, occurrenceKeyDigest: publicWriteTarget({ writeIntentId: INTENT_ID, intentGeneration: 1, writeAttemptId: ATTEMPT_ID, occurrenceKeyDigest: IDEMPOTENCY_KEY_DIGEST }).occurrenceKeyDigest,
        bindingProofDigest: parkedIntentOf().bindingProofDigest });
      assert.ok(action.confirm !== undefined);
      assert.equal(action.confirm.tone, action.command === "recheck-write" ? "neutral" : "destructive");
    }
  });

  it("derives Saved only from the current served occurrence and preserves exact replay", async () => {
    const w = await world();
    seed(w);
    const action = parkedSection(w).actions.find(candidate => candidate.key === "confirm-write-saved");
    assert.ok(action?.kind === "command" && action.writeTarget !== undefined);
    const { occurrenceKeyDigest, ...target } = action.writeTarget;
    const answer = SavedWriteAnswerRequestSchema.parse({ commandId: uuidOf(31), requestedAt: NOW, requestedBy: "local-operator",
      source: "dashboard", family: "run", type: "answer-parked-write", target: { ...target, runId: RUN_ID, expectedVersion: 4 },
      payload: { choice: "saved", occurrenceKeyDigest } });
    const accepted = resolveSavedWriteAnswer(depsOf(w), answer, undefined);
    assert.ok(accepted.state === "accepted" && accepted.request.type === "recheck-write");
    assert.equal(accepted.request.payload.operatorConfirmedSaved, true);
    assert.deepEqual(resolveSavedWriteAnswer(depsOf(w), answer, accepted.request), accepted);
    assert.equal(resolveSavedWriteAnswer(depsOf(w), {
      ...answer, target: { ...answer.target, expectedVersion: PositiveIntSchema.parse(3) },
    }, undefined).state, "refused");
    assert.equal(resolveSavedWriteAnswer(depsOf(w), {
      ...answer, target: { ...answer.target, intentGeneration: PositiveIntSchema.parse(2) },
    }, undefined).state, "refused");
    assert.equal(resolveSavedWriteAnswer(depsOf(w), { ...answer, payload: { ...answer.payload, transactionId: "T123456" } }, undefined).state, "refused");
  });

  it("emits every binding the kernel's own command schema requires", async () => {
    const w = await world();
    seed(w);
    const action = parkedSection(w).actions[0];
    assert.ok(action !== undefined && action.kind === "command");
    if (action.kind !== "command" || action.writeTarget === undefined) throw new Error("unreachable");
    const { occurrenceKeyDigest, ...writeTarget } = action.writeTarget;

    const command = CommandRequestSchema.parse({
      commandId: uuidOf(31),
      requestedAt: NOW,
      requestedBy: "local-operator",
      source: "dashboard",
      family: "run",
      type: action.command,
      target: {
        runId: RUN_ID,
        expectedVersion: action.expectedVersion,
        ...writeTarget,
      },
      payload: { occurrenceKeyDigest },
    });
    assert.equal(command.family, "run");
    if (command.family !== "run" || command.type !== "recheck-write") throw new Error("unreachable");
    assert.equal(command.target.writeIntentId, INTENT_ID);
    assert.equal(command.target.intentGeneration, 1);
    assert.equal(command.target.expectedVersion, 4);
    assert.equal(command.target.writeAttemptId, ATTEMPT_ID);
    assert.equal(command.target.bindingProofDigest, parkedIntentOf().bindingProofDigest);
    assert.notEqual(command.payload.occurrenceKeyDigest, IDEMPOTENCY_KEY_DIGEST);
    const native = resolveWriteCommandTarget(command, { commands: { get: () => undefined }, writeIntents: { get: () => parkedIntentOf() } });
    assert.ok(native.family === "run" && native.type === "recheck-write");
    assert.equal(native.payload.occurrenceKeyDigest, IDEMPOTENCY_KEY_DIGEST);
  });

  it("does not advertise or serve the section for a run that is not parked", async () => {
    for (const lifecycle of [
      { state: "queued" },
      { state: "parked-gate", parkedAt: NOW, gateId: "identity-approval", resumeAt: "probe" },
      { state: "terminal", outcome: "done", endedAt: NOW },
    ]) {
      const w = await world();
      seed(w, { lifecycle, intent: null });
      const record = w.authority.getRun(RUN_ID);
      assert.ok(record);
      const row = w.projection.runFold(RUN_ID);
      assert.ok(row);
      assert.ok(!availableSections(true, record).includes("parked-write"));
      assert.throws(
        () => buildRunSection(depsOf(w), RUN_ID, "parked-write"),
        /is not available for run/,
      );
    }
  });

  it("refuses loudly when the park names an intent authority does not hold", async () => {
    const w = await world();
    seed(w, { intent: null });
    assert.throws(() => buildRunSection(depsOf(w), RUN_ID, "parked-write"), /authority does not hold/u);
    assert.throws(
      () => parkedSection(w),
      new RegExp(`run ${RUN_ID} is parked on write intent ${INTENT_ID}, which authority does not hold`),
    );
  });

  it("refuses loudly when the run park and the intent disagree", async () => {
    const advanced = await world();
    seed(advanced, { intent: parkedIntentOf({ generation: 2 }) });
    assert.throws(() => parkedSection(advanced), /is at generation 2/);

    const settled = await world();
    seed(settled, { intent: parkedIntentOf({ status: "attempting" }) });
    assert.throws(() => parkedSection(settled), /which is attempting/);
  });

  it("refuses loudly when the intent belongs to a different run", async () => {
    const w = await world();
    const foreign = WriteIntentRecordSchema.parse({
      ...parkedIntentOf(),
      runId: uuidOf(2),
      bindingProof: { ...SUBJECT_PROOF, runId: uuidOf(2) },
      bindingProofDigest: deriveWriteBindingProofDigest({ ...SUBJECT_PROOF, runId: uuidOf(2) }),
    });
    seed(w, { intent: foreign });
    assert.throws(() => parkedSection(w), /but that intent belongs to run/);
  });

  it("pins the mock fixture's safe message and resolution descriptors to this query", async () => {
    const w = await world();
    seed(w);
    const served = parkedSection(w);

    const normalize = (payload: typeof served | typeof FIXTURE_PARKED_WRITE, intent: WriteIntentRecord): unknown => {
      if (intent.status !== "parked") throw new Error("fixture intent is not parked");
      for (const action of payload.actions) {
        assert.equal(action.kind, "command");
        if (action.kind !== "command") throw new Error("unreachable");
        assert.deepEqual(action.writeTarget, publicWriteTarget({ writeIntentId: intent.writeIntentId,
          intentGeneration: intent.generation, writeAttemptId: intent.currentAttemptId,
          occurrenceKeyDigest: intent.idempotencyKeyDigest, bindingProofDigest: intent.bindingProofDigest }));
      }
      return (
      JSON.parse(
        JSON.stringify(payload.actions)
          .replaceAll(payload.writeIntentId, "<intent>")
          .replaceAll(intent.currentAttemptId, "<attempt>")
          .replaceAll(publicWriteTarget({ writeIntentId: intent.writeIntentId, intentGeneration: intent.generation, writeAttemptId: intent.currentAttemptId, occurrenceKeyDigest: intent.idempotencyKeyDigest }).occurrenceKeyDigest, "<occurrence>")
          .replaceAll(intent.bindingProofDigest, "<binding>")
          .replaceAll(/"expectedVersion":\d+/gu, '"expectedVersion":0'),
      ) as unknown);
    };

    const normalizeMessage = (payload: {
      writeIntentId: string;
      idempotencyKeyDigest: string;
      parkedMessage: string;
    }): string => payload.parkedMessage
      .replace(payload.writeIntentId, "<intent>")
      .replace(payload.idempotencyKeyDigest.slice(0, 12), "<digest>");

    assert.equal(normalizeMessage(FIXTURE_PARKED_WRITE), normalizeMessage(served));
    assert.deepEqual(normalize(FIXTURE_PARKED_WRITE, FIXTURE_PARKED_WRITE_INTENT), normalize(served, parkedIntentOf()));
  });

  it("re-reads the intent per request rather than folding it into the projection", async () => {
    const w = await world();
    seed(w);
    assert.equal(parkedSection(w).generation, 1);

    w.authority.putWriteIntent(parkedIntentOf({ generation: 2 }));
    assert.throws(() => parkedSection(w), /is at generation 2/);

    w.authority.put(runRecordOf({
      seed: 1,
      version: 5,
      lifecycle: { ...PARKED_LIFECYCLE, intentGeneration: 2 },
    }));
    const payload = parkedSection(w);
    assert.equal(payload.generation, 2);
    assert.ok(payload.actions.every((action) => action.kind === "command" && action.expectedVersion === 5));
  });

  it("serves a repeat occurrence in the general wording and never names its occurrence key", async () => {
    const w = await world();
    const occurrence = RepeatOccurrenceSchema.parse({ nodeId: "termination", taskId: "ucpath/create-termination", system: "ucpath",
      businessKeyDigest: "b".repeat(64), writeIntentId: uuidOf(21), evidenceDigest: "c".repeat(64),
      confirmationCommandId: uuidOf(22), sourceRunId: uuidOf(23), sourceVersion: 3, warningDigest: "d".repeat(64),
      baselineEvidence: [{ writeIntentId: uuidOf(21), evidenceDigest: "c".repeat(64) }] });
    const idempotencyKey = repeatOccurrenceKey(occurrence.businessKeyDigest, occurrence.confirmationCommandId, occurrence.nodeId);
    seed(w, { intent: parkedIntentOf({ taskId: "ucpath/create-termination", idempotencyKey, occurrence }) });
    const payload = parkedSection(w);
    assert.deepEqual(payload.decision?.options.map(({ id, send }) => [id, send]), [
      ["saved", { via: "action", actionKey: "confirm-write-saved" }],
      ["not-saved", { via: "action", actionKey: "resolve-write-absent" }],
      ["mark-as-failed", { via: "action", actionKey: "fail-read-back" }],
    ]);
    assert.equal(payload.decision?.context, "Submit did not confirm. Check Smart HR Transactions in UCPath.");
    const serialized = JSON.stringify(payload);
    assert.ok(!serialized.includes(idempotencyKey));
    assert.ok(!serialized.includes("hrauto-repeat"));
  });

  describe("a Kuali finalization park names its document only for unprotected input", () => {
    const KEY = "kuali:3170001|finalization|T00012345";
    const kualiIntent = () => parkedIntentOf({ taskId: "kuali/save-separation-finalization", system: "kuali", idempotencyKey: KEY, readBack: true });

    it("names the document in the context", async () => {
      const w = await world();
      seed(w, { intent: kualiIntent() });
      assert.equal(parkedSection(w).decision?.context, "Kuali accepted the save; status unreadable. Check document 3170001 in Kuali.");
    });

    it("withholds the document number, key and digest from the whole payload when the run input is protected", async () => {
      const w = await world();
      seed(w, { intent: kualiIntent() });
      const run = w.authority.getRun(RUN_ID);
      const value = run?.input.parsed.value;
      assert.ok(run && value !== null && typeof value === "object" && !Array.isArray(value));
      w.authority.put(RunRecordSchema.parse({ ...run, input: { ...run.input, parsed: { ...run.input.parsed,
        value: { ...value, documentNumber: "3170001" }, protectedBindings: [{ kind: "test-data-local", inputPath: "documentNumber",
          name: "separationsKualiFinalizationCanaryDocumentNumber", sourceId: uuidOf(24) }] } } }));
      const payload = parkedSection(w);
      const digest = deriveIdempotencyKeyDigest("kuali", KEY);
      const served = JSON.stringify(payload);
      for (const secret of ["3170001", KEY, digest, digest.slice(0, 12)]) assert.ok(!served.includes(secret), secret);
      assert.equal(payload.idempotencyKeyDigest, "withheld-protected-input");
      assert.equal(payload.decision?.context, "Kuali accepted the save; status unreadable. Check the separation document in Kuali.");
    });
  });
});

it.each([
  ["ucpath/save-sct-draft", ["selection"]],
  ["ucpath/create-sct-redistribution", ["draft", "groups"]],
  ["ucpath/save-sct-validation", ["run", "choices"]],
  ["ucpath/submit-sct", ["validation"]],
] as const)("serves only read-only structured paths on the parked %s wire", async (taskId, paths) => {
  const descriptor = DESCRIPTORS.find(item => item.id === "salary-cost-transfer");
  assert.ok(descriptor);
  const w = await world();
  const node = descriptorRuntimeNodes(descriptor).find(candidate => candidate.kind === "transaction" && candidate.commit.uses.id === taskId);
  assert.ok(node?.kind === "transaction");
  const task = node.commit.uses;
  const completion = task.writeSafety.completion;
  queuedEventOf(w, { seed: 1, enqueuedAt: NOW, version: 4, lifecycle: PARKED_LIFECYCLE, workflow: descriptor.id, descriptor });
  w.authority.putWriteIntent(WriteIntentRecordSchema.parse({ ...parkedIntentOf({ taskId }), workflowId: descriptor.id }));
  const section = ParkedWriteDetailWireSchema.parse(parkedSection(w, [...writeContractViewsOf(descriptor)]));
  assert.equal(section.acceptsTransactionId, false);
  const contract = section.proofContract;
  assert.ok(contract.state === "served");
  assert.equal(contract.commitTaskId, taskId);
  assert.equal(contract.completionKind, "save-verify");
  assert.equal(contract.schemaHash, deriveSchemaHash(completion.proofSchema, "output"));
  const proof = completion.proofSchema.parse(Reflect.apply(completion.proofFromOutput, undefined, [task.output.parse(task.example)]));
  assert.ok(proof && typeof proof === "object");
  assert.deepEqual(contract.fields.map(field => field.path), Object.keys(proof));
  assert.deepEqual(contract.fields.filter(field => field.kind === "structured"), paths.map(path => ({ kind: "structured", path })));
  assert.doesNotMatch(JSON.stringify(contract), /Lee, Jordan|SCT900001|10000001|00012345|09\/26\/2026|rowIds|payEndDate|selectionDigest/u);
});
