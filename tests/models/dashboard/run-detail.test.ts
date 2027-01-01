import { createDashboardModelFixtures } from "../../support/helpers/dashboard-model-fixtures.js";
import assert from "node:assert/strict";
import { describe,it } from "vitest";
import { FrontendBootstrapWireSchema } from "../../../src/models/dashboard/bootstrap.js";
import { DashboardDayWireSchema,QueueSurfaceWireSchema } from "../../../src/models/dashboard/projection.js";
import {
  NativeRunEventWireSchema, GateDecisionWireSchema, CaptureListSchema, RunCaptureArtifactWireSchema,
  RunDetailSectionResponseSchema, RunDetailWireSchema, FailureDetailWireSchema, TimelineNotRunReasonSchema,
} from "../../../src/models/dashboard/run-detail.js";
import { TerminalNotRunReasonSchema } from "../../../src/models/run/lifecycle-vocabulary.js";
import { failureDetailWireFixture,receiptWireFixture } from "../../support/helpers/trust/trust-wire-fixtures.js";

const { BOOTSTRAP, RUN_1, RUN_2, NOTE_1, RECORD_1, HASH_A, HASH_B, NOW, QUEUE, DAY, DETAIL, NOTE_PAGE, REVIEW_PAGE, PEOPLE_PAGE, ARTIFACT } = createDashboardModelFixtures();

const FAILURE_1 = "99999999-9999-4999-8999-999999999999";

it("requires an exact local operator settlement on the cancelled run", () => {
  const cancelled = { ...DETAIL, header: { ...DETAIL.header, status: "cancelled" },
    outcome: { state: "terminal", result: "cancelled", completedAt: NOW },
    cancellation: { title: "Run cancelled", at: NOW, requestedBy: "operator", outcome: "You cancelled this run." } };
  const settlement = { runId: cancelled.runId, commandId: NOTE_1, requestedBy: "local-operator",
    writeAttemptId: RECORD_1, optionId: "saved" };
  assert.deepEqual(RunDetailWireSchema.parse({ ...cancelled, cancelledSaveSettlement: settlement }).cancelledSaveSettlement, settlement);
  assert.equal(RunDetailWireSchema.safeParse({ ...DETAIL, cancelledSaveSettlement: settlement }).success, false);
  for (const change of [
    { runId: RUN_2 }, { requestedBy: "other-operator" }, { commandId: undefined }, { writeAttemptId: undefined },
    { optionId: "pending" }, { extra: true },
  ]) {
    assert.equal(RunDetailWireSchema.safeParse({ ...cancelled, cancelledSaveSettlement: { ...settlement, ...change } }).success, false);
  }
});

it("binds a cancellation ending to the cancelled run, recorded time and requester", () => {
  const cancellation = { title: "Run cancelled", at: NOW, requestedBy: "operator", outcome: "You cancelled this run." };
  const candidate = { ...DETAIL, header: { ...DETAIL.header, status: "cancelled" },
    outcome: { state: "terminal", result: "cancelled", completedAt: NOW }, cancellation };
  assert.equal(RunDetailWireSchema.safeParse(candidate).success, true);
  assert.equal(RunDetailWireSchema.safeParse(DETAIL).success, true, "existing snapshots may omit the new field");
  const parent = { ...candidate, header: { ...candidate.header, parentRunId: RUN_2 },
    cancellation: { ...cancellation, requestedBy: "parent", outcome: "This run was cancelled when its parent was stopped." } };
  assert.equal(RunDetailWireSchema.safeParse(parent).success, true);
  const unavailable = { ...candidate, cancellation: { ...cancellation, requestedBy: "unavailable", outcome: "This run was cancelled." } };
  assert.equal(RunDetailWireSchema.safeParse(unavailable).success, true);
  for (const changed of [
    { ...candidate, header: { ...candidate.header, status: "failed" } },
    { ...candidate, header: { ...candidate.header, status: "running" } },
    { ...candidate, outcome: { state: "absent", reason: "still running" } },
    { ...candidate, outcome: { ...candidate.outcome, result: "failed" } },
    { ...candidate, cancellation: { ...cancellation, at: "2026-07-31T17:00:01.000Z" } },
    { ...parent, header: candidate.header },
    { ...candidate, cancellation: { ...cancellation, outcome: parent.cancellation.outcome } },
    { ...unavailable, cancellation: { ...unavailable.cancellation, outcome: cancellation.outcome } },
    { ...unavailable, cancellation: { ...unavailable.cancellation, outcome: parent.cancellation.outcome } },
    { ...candidate, cancellation: { ...cancellation, outcome: unavailable.cancellation.outcome } },
    { ...parent, cancellation: { ...parent.cancellation, outcome: unavailable.cancellation.outcome } },
    { ...candidate, cancellation: { ...cancellation, title: "Internal task name" } },
    { ...candidate, cancellation: { ...cancellation, outcome: "Unreviewed reason" } },
    { ...candidate, cancellation: { ...cancellation, nodeId: "fabricated-node" } },
  ]) assert.equal(RunDetailWireSchema.safeParse(changed).success, false);
});

it("binds a failure decision to its closed unwritten retry descriptor", () => {
  const failure = failureDetailWireFixture({ runId: RUN_1, failureId: FAILURE_1, traceId: "on-120000-1111", workflowId: "onboarding" });
  const retry = { key: "retry-failed-step", label: "Retry step", kind: "command", command: "retry", expectedVersion: 3,
    intent: "neutral", icon: "retry", placement: ["banner"] };
  const candidate = { ...failure, writeState: "not-attempted", retry,
    decision: { type: "failed-retryable", title: "A step failed", options: [{ id: "retry", label: "Retry step", hint: "Nothing was written.",
      send: { via: "action", actionKey: retry.key } }] } };
  assert.equal(FailureDetailWireSchema.safeParse(candidate).success, true);
  for (const writeState of ["prepared", "attempting", "unknown", "committed", "verified"]) {
    assert.equal(FailureDetailWireSchema.safeParse({ ...candidate, writeState }).success, false);
  }
  for (const changed of [
    { ...candidate, retry: undefined },
    { ...candidate, retry: { ...retry, command: "restart" } },
    { ...candidate, retry: { ...retry, expectedVersion: 0 } },
    { ...candidate, retry: { ...retry, key: "another-action" } },
    { ...candidate, retry: { ...retry, label: "Unreviewed text" } },
  ]) assert.equal(FailureDetailWireSchema.safeParse(changed).success, false);
});

it("binds the child retry action to a failed child and its exact served revision", () => {
  const candidate = { ...DETAIL, header: { ...DETAIL.header, status: "failed", parentRunId: RUN_2 },
    childRetry: { key: "retry-child", kind: "command", command: "retry", expectedVersion: DETAIL.rowRevision,
      label: "Retry", intent: "neutral", icon: "retry", placement: ["banner"] } };
  assert.equal(RunDetailWireSchema.safeParse(candidate).success, true);
  for (const changed of [
    { ...candidate, header: { ...candidate.header, parentRunId: undefined } },
    { ...candidate, header: { ...candidate.header, status: "done" } },
    { ...candidate, childRetry: { ...candidate.childRetry, expectedVersion: DETAIL.rowRevision + 1 } },
    { ...candidate, childRetry: { ...candidate.childRetry, command: "restart" } },
    { ...candidate, childRetry: { ...candidate.childRetry, label: "Unreviewed text" } },
    { ...candidate, childRetry: { ...candidate.childRetry, detail: "Unreviewed text" } },
    { ...candidate, childRetry: { ...candidate.childRetry, confirm: { title: "Confirm", confirmLabel: "Retry", tone: "neutral" } } },
    { ...candidate, childRetry: { ...candidate.childRetry, navigate: { kind: "self", runId: RUN_2 } } },
  ]) assert.equal(RunDetailWireSchema.safeParse(changed).success, false);
});

it("lets a run-level decision send only the served child retry", () => {
  const childRetry = { key: "retry-child", kind: "command", command: "retry", expectedVersion: DETAIL.rowRevision,
    label: "Retry", intent: "neutral", icon: "retry", placement: ["banner"] };
  const memberFailed = (actionKey: string) => ({ type: "member-failed", title: "Member failed",
    options: [{ id: "retry", label: "Retry member", hint: "Run this member again.", send: { via: "action", actionKey } }] });
  const failed = { ...DETAIL, header: { ...DETAIL.header, status: "failed", parentRunId: RUN_2 } };
  assert.equal(RunDetailWireSchema.safeParse({ ...failed, childRetry, decision: memberFailed("retry-child") }).success, true);
  assert.equal(RunDetailWireSchema.safeParse({ ...failed, childRetry, decision: memberFailed("retry") }).success, false);
  assert.equal(RunDetailWireSchema.safeParse({ ...failed, decision: memberFailed("retry-child") }).success, false);
});






function isPlainObject(value: unknown): value is object {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function objectPaths(value: unknown, path: readonly (string | number)[] = []): readonly (readonly (string | number)[])[] {
  if (Array.isArray(value)) {
    return value.flatMap((item, index) => objectPaths(item, [...path, index]));
  }
  if (!isPlainObject(value)) return [];
  return [path, ...Object.entries(value).flatMap(([key, child]) => objectPaths(child, [...path, key]))];
}

function addUnknownAt(value: unknown, target: readonly (string | number)[], depth = 0): unknown {
  if (depth === target.length) {
    if (!isPlainObject(value)) throw new Error("unknown-key target must be an object");
    return { ...value, unexpectedBoundaryKey: true };
  }
  const segment = target[depth];
  if (typeof segment === "number") {
    if (!Array.isArray(value)) throw new Error("unknown-key path expected an array");
    return Array.from(value, (child: unknown, index) => (
      index === segment ? addUnknownAt(child, target, depth + 1) : child
    ));
  }
  if (!isPlainObject(value)) throw new Error("unknown-key path expected an object");
  return Object.fromEntries(Object.entries(value).map(([key, child]) => (
    key === segment ? [key, addUnknownAt(child, target, depth + 1)] : [key, child]
  )));
}

function assertRecursivelyStrict(schema: { safeParse(input: unknown): { success: boolean } }, fixture: unknown): void {
  assert.equal(schema.safeParse(fixture).success, true);
  for (const path of objectPaths(fixture)) {
    assert.equal(schema.safeParse(addUnknownAt(fixture, path)).success, false, `accepted unknown key at ${path.join(".") || "root"}`);
  }
}

describe("dashboard wire primitives", () => {
  it("keeps native occurrence strict with node or span ownership", () => {
    const native = { eventId: NOTE_1, order: 3, runId: RUN_1, attempt: 1, traceId: DETAIL.header.traceId, nodeId: "search" };
    assertRecursivelyStrict(NativeRunEventWireSchema, native);
    assert.equal(NativeRunEventWireSchema.safeParse({ ...native, nodeId: undefined, spanPath: "run/search#1" }).success, true);
    for (const changed of [{ nodeId: undefined }, { order: 0 }, { eventId: "label" }]) {
      assert.equal(NativeRunEventWireSchema.safeParse({ ...native, ...changed }).success, false);
    }
  });

  it("parses recursively strict bootstrap, day, and detail resources", () => {
    assertRecursivelyStrict(FrontendBootstrapWireSchema, BOOTSTRAP);
    assertRecursivelyStrict(DashboardDayWireSchema, DAY);
    assertRecursivelyStrict(RunDetailWireSchema, DETAIL);
  });

  it("keeps version, fingerprint, generation, revision, cursor, and identities distinct", () => {
    assert.equal(FrontendBootstrapWireSchema.safeParse({ ...BOOTSTRAP, wireVersion: 2 }).success, false);
    assert.equal(FrontendBootstrapWireSchema.safeParse({ ...BOOTSTRAP, projectionGeneration: 0 }).success, false);
    assert.equal(FrontendBootstrapWireSchema.safeParse({ ...BOOTSTRAP, descriptorHash: BOOTSTRAP.appVersion }).success, false);
    assert.equal(QueueSurfaceWireSchema.safeParse({ ...QUEUE, rowRevision: 1.5 }).success, false);
    for (const cursor of [1, "1", "pc:0", "pc:-1", "pc:1.5", "cursor:1"]) {
      assert.equal(DashboardDayWireSchema.safeParse({ ...DAY, snapshotCursor: cursor }).success, false, String(cursor));
    }
    assert.equal(RunDetailWireSchema.safeParse({ ...DETAIL, runId: RUN_2 }).success, false);
  });

  it("rejects incompatible panel sections, open terminal gates, and duplicate detail identities", () => {
    assert.equal(RunDetailWireSchema.safeParse({ ...DETAIL, availableSections: [...DETAIL.availableSections, "review"] }).success, false);
    assert.equal(RunDetailWireSchema.safeParse({ ...DETAIL, panelKind: "review", availableSections: ["review", "people"] }).success, false);
    assert.equal(RunDetailWireSchema.safeParse({ ...DETAIL, panelKind: "group", availableSections: ["people", "review"] }).success, false);
    assert.equal(RunDetailWireSchema.safeParse({
      ...DETAIL,
      gate: { state: "open", gateId: NOTE_1, label: "Approve", openedAt: NOW, revision: 1 },
      outcome: { state: "terminal", result: "verified-done", completedAt: NOW },
    }).success, false);
    assert.equal(RunDetailWireSchema.safeParse({
      ...DETAIL,
      timeline: { events: [...DETAIL.timeline.events, DETAIL.timeline.events[0]] },
    }).success, false);
  });

  it("a replayed step names the checkpoint it replayed, and measures nothing", () => {
    const stepped = (member: unknown) => ({
      ...DETAIL,
      timeline: { ...DETAIL.timeline, steps: [{ label: "Kronos timecard", state: "replayed", members: [member] }] },
    });
    assert.equal(RunDetailWireSchema.safeParse(
      stepped({ label: "Timecard", state: "replayed", replayedFrom: { attempt: 8, claimGeneration: 2 } }),
    ).success, true);

    assert.equal(RunDetailWireSchema.safeParse(
      stepped({ label: "Timecard", state: "replayed", replayedFrom: { attempt: 8 } }),
    ).success, true);
    for (const replayedFrom of [{ attempt: 8, claimGeneration: 2 }, { attempt: 8 }]) {
      const member = { label: "Timecard", state: "replayed", replayedFrom };
      assert.deepEqual(RunDetailWireSchema.parse(stepped(member)).timeline.steps?.[0]?.members[0], member);
    }
    assert.equal(RunDetailWireSchema.safeParse(stepped({ label: "Timecard", state: "replayed" })).success, false);
    assert.equal(RunDetailWireSchema.safeParse(
      stepped({ label: "Timecard", state: "done", replayedFrom: { attempt: 8 } }),
    ).success, false);
    assert.equal(RunDetailWireSchema.safeParse(
      stepped({ label: "Timecard", state: "replayed", durationSec: 0, replayedFrom: { attempt: 8 } }),
    ).success, false);
  });
});

describe("lazy detail and artifact resources", () => {
  it("correlates every lazy section with a closed payload", () => {
    const sections = [
      { section: "logs", payload: NOTE_PAGE },

      { section: "receipt", payload: { state: "available", value: receiptWireFixture() } },
      { section: "review", payload: REVIEW_PAGE },
      { section: "people", payload: PEOPLE_PAGE },
      {
        section: "context-data",
        payload: {
          runId: RUN_1,
          state: "available",
          entries: [
            {
              label: "EID",
              valueRedacted: "••••1234",
              coordinate: { nodeId: "crm-dates", fieldPath: "emplId" },
              checkpoint: {
                state: "present", runId: RUN_1, attempt: 1, claimGeneration: 1,
                descriptorVersion: 1, contractFingerprint: HASH_A, schemaHash: HASH_B, writtenAt: NOW,
              },
              valueState: "present",
            },
            {
              label: "Starts on",
              valueRedacted: "Not recorded for this run",
              coordinate: { nodeId: "crm-dates", fieldPath: "startsOn.value" },
              checkpoint: { state: "absent", reason: "no-checkpoint-for-run" },
              valueState: "absent",
            },
          ],
        },
      },
      { section: "context-evidence", payload: { runId: RUN_1, entries: [] } },
      { section: "context-attempts", payload: { runId: RUN_1, entries: [] } },
      { section: "failure", payload: { state: "available", value: failureDetailWireFixture({
        runId: RUN_1, failureId: FAILURE_1, traceId: "on-120000-1111", workflowId: "onboarding",
      }) } },
      { section: "captures", payload: { runId: RUN_1, artifacts: [{ artifact: ARTIFACT.value,
        origins: [{ bundleId: RECORD_1, originKind: "operator-request" }] }] } },
    ];
    for (const section of sections) assert.equal(RunDetailSectionResponseSchema.safeParse(section).success, true, section.section);
    assert.equal(RunDetailSectionResponseSchema.safeParse({ section: "logs", payload: REVIEW_PAGE }).success, false);
    assert.equal(RunDetailSectionResponseSchema.safeParse({ section: "review", payload: { ...REVIEW_PAGE, records: [...REVIEW_PAGE.records, REVIEW_PAGE.records[0]] } }).success, false);
    assert.equal(RunDetailSectionResponseSchema.safeParse({ section: "people", payload: { ...PEOPLE_PAGE, members: [...PEOPLE_PAGE.members, PEOPLE_PAGE.members[0]], total: 2 } }).success, false);
  });

  it("requires strict nonempty unique capture memberships and identical bundle kinds across tiles", () => {
    const capture = { artifact: ARTIFACT.value, origins: [{ bundleId: RECORD_1, originKind: "failure" }] };
    assertRecursivelyStrict(RunCaptureArtifactWireSchema, capture);
    assert.equal(RunCaptureArtifactWireSchema.safeParse({ ...capture, origins: [] }).success, false);
    assert.equal(RunCaptureArtifactWireSchema.safeParse({ artifact: ARTIFACT.value }).success, false);
    assert.equal(RunCaptureArtifactWireSchema.safeParse({ ...capture, origins: [...capture.origins, ...capture.origins] }).success, false);
    assert.equal(CaptureListSchema.safeParse({ runId: RUN_1, artifacts: [] }).success, false);
    assert.equal(CaptureListSchema.safeParse({ runId: RUN_1, artifacts: [capture, capture] }).success, false);
    const other = { artifact: { ...ARTIFACT.value, artifactId: RUN_2 }, origins: [{ bundleId: RECORD_1, originKind: "operator-request" }] };
    assert.equal(CaptureListSchema.safeParse({ runId: RUN_1, artifacts: [capture, other] }).success, false);
    assert.equal(CaptureListSchema.safeParse({ runId: RUN_1, artifacts: [capture, { ...other, origins: capture.origins }] }).success, true);
  });
});


it("admits exact gate nodes while frozen open and resolved fixtures may omit them", () => {
  for (const gate of [
    { state: "open", gateId: NOTE_1, label: "Approve", openedAt: NOW, revision: 1 },
    { state: "resolved", gateId: NOTE_1, label: "Approve", resolution: "approved", resolvedBy: "local-operator", resolvedAt: NOW, revision: 2 },
  ]) {
    assert.equal(GateDecisionWireSchema.safeParse(gate).success, true);
    const wire = GateDecisionWireSchema.parse({ ...gate, nodeId: "identity-approval" });
    assert.ok(wire.state === "open" || wire.state === "resolved");
    assert.equal(wire.nodeId, "identity-approval"); assert.equal(wire.gateId, NOTE_1);
    assert.equal(GateDecisionWireSchema.safeParse({ ...gate, nodeId: "invalid gate node" }).success, false);
  }
});

it("serves Retry on a stopped OnBase filing only while it is the current attempt in its ordered history", () => {
  const childRetry = { key: "retry-child", kind: "command", command: "retry", expectedVersion: DETAIL.rowRevision,
    label: "Retry", intent: "neutral", icon: "retry", placement: ["banner"] };
  const attempts = [{ runId: RUN_2, partitionDay: "2026-12-03", attempt: 1, version: 4 },
    { runId: DETAIL.runId, partitionDay: "2026-12-04", attempt: 2, version: DETAIL.rowRevision }];
  const stopped = { ...DETAIL, header: { ...DETAIL.header, workflowId: "onbase", status: "cancelled", parentRunId: RUN_2, attempt: 2 },
    outcome: { state: "terminal", result: "cancelled", completedAt: NOW },
    cancellation: { title: "Run cancelled", at: NOW, requestedBy: "operator", outcome: "You cancelled this run." },
    childRetry, filingAttempts: { currentRunId: DETAIL.runId, attempts, stopAllowed: false } };
  assert.equal(RunDetailWireSchema.safeParse(stopped).success, true);
  for (const changed of [
    { ...stopped, filingAttempts: undefined },
    { ...stopped, header: { ...stopped.header, workflowId: "onboarding" } },
    { ...stopped, filingAttempts: { ...stopped.filingAttempts, currentRunId: RUN_2, attempts: [attempts[1], { ...attempts[0], attempt: 3 }] } },
    { ...stopped, filingAttempts: { ...stopped.filingAttempts, attempts: [attempts[0], { ...attempts[1], attempt: 1 }] } },
    { ...stopped, filingAttempts: { ...stopped.filingAttempts, attempts: [attempts[1], attempts[1]] } },
    { ...stopped, filingAttempts: { ...stopped.filingAttempts, attempts: [] } },
  ]) assert.equal(RunDetailWireSchema.safeParse(changed).success, false);
});

it("accepts only one true child wait on a matching live timeline step", () => {
  const step = { key: "members", label: "Members", state: "active", childWait: true, members: [{ label: "Child", state: "pending" }] };
  const candidate = { ...DETAIL, timeline: { ...DETAIL.timeline, steps: [step] } };
  const blocked = { ...candidate, header: { ...DETAIL.header, status: "blocked" },
    timeline: { ...candidate.timeline, steps: [{ ...step, state: "blocked" }] } };
  assert.ok(RunDetailWireSchema.safeParse(candidate).success);
  assert.ok(RunDetailWireSchema.safeParse(blocked).success);
  assert.deepEqual(TimelineNotRunReasonSchema.options, TerminalNotRunReasonSchema.options);
  const recorded = {
    ...DETAIL.timeline.events[0], noteId: RUN_2, sequence: 1, label: "Optional lookup", state: "skipped",
    notRun: { state: "present", reason: "operator-asserted" }, durationMs: { state: "present", ms: 14 },
  };
  const member = { label: recorded.label, state: "skipped", notRunReason: "operator-asserted" };
  const events = [...DETAIL.timeline.events, recorded];
  const members = [...step.members, member];
  for (const childWait of [true, undefined]) {
    const timeline = RunDetailWireSchema.parse({ ...candidate, timeline: { events, steps: [{ ...step, childWait, members }] } }).timeline;
    assert.deepEqual(timeline.events[1], recorded);
    assert.deepEqual(timeline.steps?.[0]?.members[1], member);
    assert.equal(timeline.steps?.[0]?.childWait, childWait);
  }
  for (const invalid of [
    { events: [recorded], steps: [{ ...step, members: [{ ...member, notRunReason: "unrecorded-reason" }] }] },
    { events: [{ ...recorded, notRun: { ...recorded.notRun, reason: "unrecorded-reason" } }], steps: [{ ...step, members }] },
    { events: [{ ...recorded, state: "cancelled" }], steps: [{ ...step, members }] },
  ]) assert.equal(RunDetailWireSchema.safeParse({ ...candidate, timeline: invalid }).success, false);
  const header = { ...DETAIL.header, claimed: true };
  assert.ok(RunDetailWireSchema.safeParse({ ...DETAIL, header }).success);
  assert.ok(RunDetailWireSchema.safeParse({ ...DETAIL, header: { ...header, status: "cancelling" } }).success);
  assert.equal(RunDetailWireSchema.safeParse({ ...candidate, header }).success, false);
  assert.equal(RunDetailWireSchema.safeParse({ ...DETAIL, header: { ...header, claimed: false } }).success, false);
  assert.equal(RunDetailWireSchema.safeParse({ ...DETAIL, header: { ...header, status: "queued" } }).success, false);
  assert.equal(RunDetailWireSchema.safeParse({ ...DETAIL, header, outcome: { state: "terminal", result: "verified-done", completedAt: NOW } }).success, false);
  for (const steps of [
    [step, { ...step, key: "another" }], [{ ...step, childWait: false }], [{ ...step, state: "done" }],
    [{ ...step, state: "blocked" }], [{ ...step, childRunId: RUN_2 }],
  ]) assert.equal(RunDetailWireSchema.safeParse({ ...candidate, timeline: { ...candidate.timeline, steps } }).success, false);
  for (const status of ["blocked", "interrupted", "done", "cancelled", "failed", "queued", "awaiting-approval"]) {
    assert.equal(RunDetailWireSchema.safeParse({ ...candidate, header: { ...DETAIL.header, status } }).success, false);
  }
  assert.equal(RunDetailWireSchema.safeParse({ ...candidate, outcome: { state: "terminal", result: "verified-done", completedAt: NOW } }).success, false);
});
