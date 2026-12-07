// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act } from "react";
import { describe, it } from "vitest";
import { type DashboardClient } from "../../../src/dashboard/client/index.js";
import { serveRunPanel } from "../../support/helpers/dashboard/serve-run-panel.js";
import { failureDecision } from "../../../src/backend/runs/queries/run-detail/receipts-failures.js";
import { readRunLogs } from "../../../src/dashboard/state/run-log-adapter.js";
import { projectRunLogs } from "../../../src/dashboard/state/run-wiring-adapter.js";
import type { PendingCommand } from "../../../src/dashboard/surfaces/shared/actions/actions.js";
import type { LogSelection } from "../../../src/dashboard/surfaces/run-detail/logs/log-selection-model.js";
import { FailureDetailWireSchema, RunDetailSectionResponseSchema } from "../../../src/models/dashboard/run-detail.js";
import { StartPlanRequestSchema, StartPlanWireSchema } from "../../../src/models/dashboard/start-plan.js";
import { DashboardCommandRequestSchema, CommandResultSchema, type DashboardCommandRequest } from "../../../src/rules/commands/commands.js";
import { separationsDescriptor } from "../../support/helpers/registered-workflows.js";
import { authorityHarness } from "../../support/helpers/dashboard/run-wiring-harness.js";
import { RUN, AT, selectionAt, detailAt, native, logs } from "../../support/fixtures/dashboard/run-wiring-authority-fixtures.js";

const harness = authorityHarness(RUN, AT);

function withFailureDecision(failure: ReturnType<typeof FailureDetailWireSchema.parse>) {
  return FailureDetailWireSchema.parse({ ...failure, decision: failureDecision(failure) });
}
const failureOption = (failure: ReturnType<typeof FailureDetailWireSchema.parse>, id: string) => {
  const option = failure.decision?.options.find(candidate => candidate.id === id); assert.ok(option, id); return option;
};
const FAILURE = "00000000-0000-4000-8000-000000000004";
function failedAt(selected: LogSelection) {
  return withFailureDecision(FailureDetailWireSchema.parse({ runId: RUN, traceId: selected.row.traceId, attempt: 1, workflowId: "separations",
    failureId: FAILURE, nodeId: "job-summary", taskId: "ucpath/read-job-summary", fingerprint: "a".repeat(64), code: "EMPLOYEE_NOT_FOUND",
    summary: "Employee absent", transient: false, writeState: "not-attempted", subject: { state: "absent", reason: "No subject" },
    causeChain: [{ code: "EMPLOYEE_NOT_FOUND", summary: "Employee absent", role: "primary", transient: false }],
    remediation: [{ kind: "operator-action", message: "Enter an EID" }], sameFingerprintSeen: 1,
    diagnosticBundle: { state: "absent", reason: "None" }, occurredAt: AT, native: native(5, "job-summary"), recovery: {
      correction: { nodeId: "job-summary", code: "employee-not-found", inputField: "operatorEmployeeId", label: "Employee ID", actionLabel: "Enter EID", pattern: "^10\\d{6}$" },
      expectedVersion: 3, retry: { kind: "command", command: "retry", key: "check-again", label: "Check again", intent: "neutral", placement: ["banner"], expectedVersion: 3,
        confirm: { title: "Check again", confirmLabel: "Check again", tone: "neutral" } },
      confirm: { title: "Enter EID", confirmLabel: "Enter EID", tone: "neutral" },
      request: { workflowId: "separations", dryRun: true, browserMode: "headless", captureBrowserScreenshots: false, submissions: [{}], selectedStepKeys: ["identity-check"],
        rerunSource: { runId: RUN, expectedVersion: 3, intent: "rerun", selectedStepKeys: ["identity-check"], failureCorrection: { failureId: FAILURE, inputField: "operatorEmployeeId" } } },
    } }));
}
function failureClient(selected: LogSelection, sent: DashboardCommandRequest[], planned: unknown[], { execute, failed = failedAt(selected) }: { execute: (command: DashboardCommandRequest) => Promise<unknown>; failed?: ReturnType<typeof failedAt> }) {
  const client = { artifactUrl: (id: string) => `/artifacts/${id}`,
    runDetail: async () => {
      const detail = detailAt(selected, selected.row.rowRevision, { availableSections: ["logs", "failure"] });
      assert.ok(detail.timeline.steps);
      return { ...detail, timeline: { ...detail.timeline, steps: [...detail.timeline.steps,
        { key: failed.nodeId, label: "Failed step", state: "failed" as const, members: [{ nodeId: failed.nodeId, categoryKey: failed.nodeId, label: "Failed step", state: "failed" as const }] }] } };
    },
    runSection: async (_run: string, section: string) => section === "logs" ? logs()
      : RunDetailSectionResponseSchema.parse({ section: "failure", payload: { state: "available", value: failed } }),
    submitStartPlan: async (input: unknown) => {
      const request = StartPlanRequestSchema.parse(input); planned.push(request);
      return StartPlanWireSchema.parse({ wireVersion: 1, startPlanId: FAILURE, workflowId: "separations", expectedVersion: 1,
        expiresAt: "2026-08-03T13:00:00.000Z", dryRun: request.dryRun, browserMode: request.browserMode, captureBrowserScreenshots: request.captureBrowserScreenshots,
        priority: "interactive", plannedBy: "local-operator", configSnapshotId: FAILURE, rerun: { source: request.rerunSource, warnings: [], warningDigest: "a".repeat(64) },
        fingerprints: Object.fromEntries(["descriptorFingerprint", "configFingerprint", "ingressSchemaHash", "canonicalInputSchemaHash", "inputFingerprint"].map(key => [key, "a".repeat(64)])),
        planned: [{ logicalKey: RUN, title: "Separation 4502", matchKey: "4502" }], refused: [] });
    },
    executeCommand: async (input: unknown) => { const request = DashboardCommandRequestSchema.parse(input); sent.push(request); return execute(request); },
  } as unknown as DashboardClient;
  return { failed, client };
}

describe("served not-found failure actions", () => {
  it("projects and submits the declared document-number correction through Logs", async () => {
    const selected = selectionAt(3), sent: DashboardCommandRequest[] = [], planned: unknown[] = [], callbacks: (() => void)[] = [];
    const original = failedAt(selected);
    assert.ok(original.recovery);
    const correction = separationsDescriptor.failureCorrections?.find(entry => entry.inputField === "documentNumber");
    assert.ok(correction);
    const failed = withFailureDecision(FailureDetailWireSchema.parse({ ...original, nodeId: correction.nodeId, taskId: "kuali/search-separation-action",
      code: "DOCUMENT_NOT_IN_ACTION_LIST", native: native(5, correction.nodeId), recovery: { ...original.recovery, correction,
        confirm: { title: correction.actionLabel, confirmLabel: correction.actionLabel, tone: "neutral" },
        request: { ...original.recovery.request, rerunSource: { ...original.recovery.request.rerunSource,
          failureCorrection: { failureId: FAILURE, inputField: correction.inputField } } } } }));
    const fixture = failureClient(selected, sent, planned, { execute: async () => { throw new Error("unused"); }, failed });
    const snapshot = await readRunLogs(fixture.client, selected, new AbortController().signal);
    const decision = projectRunLogs(snapshot, fixture.client).steps.flatMap(step => step.entries).find(entry => entry.kind === "decision");
    assert.ok(decision?.kind === "decision");
    assert.deepEqual(decision.decision.served?.options.map(option => option.label), ["Enter document number", "Check again"]);
    const action = failureOption(failed, "retry-with-value");
    assert.equal(action.input?.kind, "text");
    const h = await harness(fixture.client, (_pending, send) => callbacks.push(send)); await h.render(selected);
    await act(async () => { h.state?.onDecision?.(FAILURE, action, { text: "4502" }); await new Promise(resolve => setTimeout(resolve, 0)); });
    assert.equal(sent.length, 0);
    assert.equal(callbacks.length, 1);
    const request = StartPlanRequestSchema.parse(planned[0]);
    assert.deepEqual(request.submissions, [{ documentNumber: "4502" }]);
    assert.deepEqual(request.rerunSource?.failureCorrection, { failureId: FAILURE, inputField: "documentNumber" });
  });

  it("projects only served actions and rejects a contradictory failure join", async () => {
    const selected = selectionAt(3), sent: DashboardCommandRequest[] = [], planned: unknown[] = [];
    const fixture = failureClient(selected, sent, planned, { execute: async () => { throw new Error("unused"); } });
    const snapshot = await readRunLogs(fixture.client, selected, new AbortController().signal);
    const decision = projectRunLogs(snapshot, fixture.client).steps.flatMap(step => step.entries).find(entry => entry.kind === "decision");
    assert.ok(decision?.kind === "decision");
    assert.deepEqual(decision.decision.served?.options.map(option => option.label), ["Enter EID", "Check again"]);
    assert.equal(decision.decision.footer, "No changes were made.");
    assert.equal(failureDecision(FailureDetailWireSchema.parse({ ...fixture.failed, recovery: undefined, decision: undefined })).type, "failed-retryable");
    assert.equal(FailureDetailWireSchema.safeParse({ ...fixture.failed, code: "another-failure" }).success, false);
    assert.equal(FailureDetailWireSchema.safeParse({ ...fixture.failed, recovery: { ...fixture.failed.recovery, expectedVersion: 4 } }).success, false);
  });

  for (const actionIndex of [0, 1]) it(`confirms, targets and refuses failure action ${actionIndex} through the existing command executor`, async () => {
    const selected = selectionAt(3), sent: DashboardCommandRequest[] = [], planned: unknown[] = [], confirms: PendingCommand[] = [], callbacks: (() => void)[] = [];
    let release: ((value: unknown) => void) | undefined;
    const fixture = failureClient(selected, sent, planned, { execute: () => new Promise(resolve => { release = resolve; }) });
    const h = await harness(fixture.client, (pending, send) => { confirms.push(pending); callbacks.push(send); }); await h.render(selected);
    const action = failureOption(fixture.failed, actionIndex === 0 ? "check-again" : "retry-with-value");
    await act(async () => { h.state?.onDecision?.(FAILURE, action, { text: "10800001" }); await new Promise(resolve => setTimeout(resolve, 0)); });
    assert.equal(sent.length, 0); assert.equal(confirms.length, 1);
    assert.deepEqual(confirms[0].target, { runId: RUN, expectedVersion: 3 });
    assert.equal(confirms[0].action.confirm?.confirmLabel, action.label);
    if (actionIndex === 1) assert.deepEqual(StartPlanRequestSchema.parse(planned[0]).submissions, [{ operatorEmployeeId: "10800001" }]);
    else assert.deepEqual(planned, []);
    await act(async () => callbacks[0]());
    assert.equal(sent.length, 1); assert.equal(h.state?.command?.state, "pending"); assert.equal(h.state?.onDecision, undefined);
    assert.equal(sent[0].type, actionIndex === 0 ? "retry" : "start-run");
    await act(async () => release?.(CommandResultSchema.parse({ state: "rejected", commandId: sent[0].commandId, code: "invalid-state", message: "Source changed" })));
    assert.equal(h.state?.command?.state, "refused"); assert.ok(h.state?.onDecision); assert.ok(h.state?.command?.feedback);
  });

  it("refuses invalid EIDs and stale confirmation before dispatch", async () => {
    const selected = selectionAt(3), sent: DashboardCommandRequest[] = [], planned: unknown[] = [], callbacks: (() => void)[] = [];
    const fixture = failureClient(selected, sent, planned, { execute: async () => { throw new Error("unused"); } });
    const h = await harness(fixture.client, (_pending, send) => callbacks.push(send)); await h.render(selected);
    const action = failureOption(fixture.failed, "retry-with-value");
    await act(async () => h.state?.onDecision?.(FAILURE, action, { text: "bad" }));
    assert.equal(planned.length, 0); assert.equal(callbacks.length, 0);
    await act(async () => { h.state?.onDecision?.(FAILURE, action, { text: "10800001" }); await new Promise(resolve => setTimeout(resolve, 0)); });
    assert.equal(callbacks.length, 1);
    await h.render(selectionAt(4));
    await act(async () => callbacks[0]());
    assert.deepEqual(sent, []); assert.equal(h.outcomes.at(-1)?.kind, "refused");
  });

  for (const actionIndex of [0, 1]) it(`sends nothing from a confirmation of failure action ${actionIndex} once the panel is ahead of the queue row with the failure unchanged`, async () => {
    const selected = selectionAt(3), sent: DashboardCommandRequest[] = [], planned: unknown[] = [], callbacks: (() => void)[] = [];
    const fixture = failureClient(selected, sent, planned, { execute: async () => { throw new Error("unused"); } });
    const h = await harness(fixture.client, (_pending, send) => callbacks.push(send)); await h.render(selected);
    const action = failureOption(fixture.failed, actionIndex === 0 ? "check-again" : "retry-with-value");
    await act(async () => { h.state?.onDecision?.(FAILURE, action, { text: "10800001" }); await new Promise(resolve => setTimeout(resolve, 0)); });
    assert.equal(callbacks.length, 1);

    const recovery = fixture.failed.recovery; assert.ok(recovery); assert.ok(recovery.request.rerunSource);
    const ahead = failureClient(selectionAt(4), [], [], { execute: async () => { throw new Error("unused"); }, failed: FailureDetailWireSchema.parse({ ...fixture.failed,
      recovery: { ...recovery, expectedVersion: 4, retry: { ...recovery.retry, expectedVersion: 4 },
        request: { ...recovery.request, rerunSource: { ...recovery.request.rerunSource, expectedVersion: 4 } } } }) });
    assert.equal(ahead.failed.failureId, fixture.failed.failureId);
    await act(async () => serveRunPanel(h.rows, ahead.client, RUN));
    assert.equal(h.state?.state, "loaded"); assert.equal(h.state?.snapshot?.detail.rowRevision, 4);
    assert.equal(h.state?.onDecision, undefined);
    await act(async () => { callbacks[0](); await new Promise(resolve => setTimeout(resolve, 0)); });
    assert.deepEqual(sent, []); assert.equal(h.outcomes.at(-1)?.kind, "refused");
    assert.equal(h.state?.command, undefined);
  });

  it("retains an uncertain correction across remount and replays the identical start command", async () => {
    const selected = selectionAt(3), sent: DashboardCommandRequest[] = [], planned: unknown[] = [], callbacks: (() => void)[] = [];
    const fixture = failureClient(selected, sent, planned, { execute: async () => { throw new Error("reply lost"); } });
    const h = await harness(fixture.client, (_pending, send) => callbacks.push(send)); await h.render(selected);
    await act(async () => { h.state?.onDecision?.(FAILURE, failureOption(fixture.failed, "retry-with-value"), { text: "10800001" }); await new Promise(resolve => setTimeout(resolve, 0)); });
    await act(async () => callbacks[0]());
    assert.equal(h.state?.command?.state, "uncertain"); assert.equal(h.state?.onDecision, undefined);
    await h.render(selectionAt(3), 1);
    assert.equal(h.state?.command?.state, "uncertain"); assert.ok(h.state?.replay);
    await act(async () => h.state?.replay?.());
    assert.equal(sent.length, 2); assert.deepEqual(sent[1], sent[0]); assert.equal(planned.length, 1);
  });
});

describe("failure resolution from the decision card", () => {
  function committedAt(selected: LogSelection) {
    const { recovery: _recovery, decision: _decision, ...failed } = failedAt(selected);
    return withFailureDecision(FailureDetailWireSchema.parse({ ...failed, writeState: "committed",
      resolution: { capture: { failureId: FAILURE, runId: RUN, resolution: { status: "unresolved", version: 2 } } } }));
  }
  const applied = async (request: DashboardCommandRequest) => CommandResultSchema.parse({ state: "applied", commandId: request.commandId,
    affectedTargets: [{ family: "failure-resolution", runId: RUN, failureId: FAILURE }] });

  for (const [choice, answer, payload] of [
    ["mark-as-failed", {}, { action: "resolve" }],
  ] as const) it(`closes the failure with ${choice} and nothing else`, async () => {
    const selected = selectionAt(3), sent: DashboardCommandRequest[] = [];
    const fixture = failureClient(selected, sent, [], { execute: applied, failed: committedAt(selected) });
    const h = await harness(fixture.client); await h.render(selected);
    await act(async () => h.state?.onDecision?.(FAILURE, failureOption(fixture.failed, choice), answer));
    assert.equal(sent.length, 1);
    const request = sent[0];
    assert.ok(request.family === "failure-resolution" && request.type === "annotate-failure");
    assert.deepEqual(request.target, { runId: RUN, failureId: FAILURE, expectedVersion: 2 });
    assert.deepEqual(request.payload, payload);
    assert.equal(request.source, "run-detail");
  });

  it("sends nothing for a failure option the server no longer serves", async () => {
    const selected = selectionAt(3), sent: DashboardCommandRequest[] = [];
    const fixture = failureClient(selected, sent, [], { execute: applied, failed: committedAt(selected) });
    const h = await harness(fixture.client); await h.render(selected);
    await act(async () => h.state?.onDecision?.(FAILURE, { ...failureOption(fixture.failed, "mark-as-failed"), id: "retry" }, {}));
    assert.equal(sent.length, 0);
  });

  it("serves nothing after the failure is resolved, and a stale Mark as failed sends no second resolve", async () => {
    const selected = selectionAt(3), sent: DashboardCommandRequest[] = [];
    const unresolved = failureClient(selected, sent, [], { execute: applied, failed: committedAt(selected) });
    const first = await harness(unresolved.client); await first.render(selected);
    const stale = failureOption(unresolved.failed, "mark-as-failed");
    await act(async () => first.state?.onDecision?.(FAILURE, stale, {}));
    assert.equal(sent.length, 1);
    const { decision: _decision, ...open } = committedAt(selected);
    const resolved = withFailureDecision(FailureDetailWireSchema.parse({ ...open, resolution: {
      capture: { failureId: FAILURE, runId: RUN, resolution: { status: "resolved", version: 3, by: "local-operator", at: "2026-08-03T12:00:00.000Z" } } } }));
    assert.deepEqual(resolved.decision?.options, []);
    const refreshed = failureClient(selected, sent, [], { execute: applied, failed: resolved });
    const second = await harness(refreshed.client); await second.render(selected);
    await act(async () => second.state?.onDecision?.(FAILURE, stale, {}));
    assert.equal(sent.length, 1);
  });
});
