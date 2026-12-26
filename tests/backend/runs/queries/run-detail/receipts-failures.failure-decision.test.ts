import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { FailureDetailWireSchema } from "../../../../../src/models/dashboard/run-detail.js";
import { failureDecision } from "../../../../../src/backend/runs/queries/run-detail/receipts-failures.js";
import { LocalDateSchema, RunIdSchema } from "../../../../../src/rules/identity/ids.js";
import { failureDetailWireFixture } from "../../../../support/helpers/trust/trust-wire-fixtures.js";

const RUN = "00000000-0000-4000-8000-000000000001", FAILURE = "00000000-0000-4000-8000-000000000004";
const base = failureDetailWireFixture({ runId: RUN, failureId: FAILURE, traceId: "sep-101500-0001", workflowId: "separations" });
const capable = { resolution: { capture: { failureId: FAILURE, runId: RUN, resolution: { status: "unresolved" as const, version: 1 } } } };

function corrected(prefill?: string) {
  return FailureDetailWireSchema.parse({ ...base, nodeId: "job-summary", code: "EMPLOYEE_NOT_FOUND",
    causeChain: [{ code: "EMPLOYEE_NOT_FOUND", summary: base.summary, role: "primary", transient: false }], recovery: {
      correction: { nodeId: "job-summary", code: "employee-not-found", inputField: "operatorEmployeeId", label: "Employee ID", actionLabel: "Enter EID", pattern: "^10\\d{6}$",
        ...(prefill === undefined ? {} : { displaySafe: true }) },
      ...(prefill === undefined ? {} : { prefill }),
      expectedVersion: 3, retry: { kind: "command", command: "retry", key: "check-again", label: "Check again", intent: "neutral", placement: ["banner"], expectedVersion: 3,
        confirm: { title: "Check again", confirmLabel: "Check again", tone: "neutral" } },
      confirm: { title: "Enter EID", confirmLabel: "Enter EID", tone: "neutral" },
      request: { workflowId: "separations", dryRun: true, browserMode: "headless", captureBrowserScreenshots: false, submissions: [{}], selectedStepKeys: ["identity-check"],
        rerunSource: { runId: RUN, expectedVersion: 3, intent: "rerun", selectedStepKeys: ["identity-check"], failureCorrection: { failureId: FAILURE, inputField: "operatorEmployeeId" } } },
    } });
}

const earlierRun = { runId: RunIdSchema.parse("00000000-0000-4000-8000-000000000009"), day: LocalDateSchema.parse("2026-11-07") };
const waiting = { sentence: "An earlier run may already have saved this record.", state: "waiting" as const, run: earlierRun };
const EARLIER = { waiting, ended: { ...waiting, state: "ended" as const, next: "Check and finish it in UCPath. Relay cannot save this record again." } };

describe("failureDecision", () => {
  it.each([
    ["committed", "waiting", "Answer the save in that run. Another change was already saved."],
    ["committed", "ended", "Check and finish it in UCPath. Relay cannot save this record again. Another change was already saved."],
    ["verified", "waiting", "Answer the save in that run. Another change was already saved."],
    ["verified", "ended", "Check and finish it in UCPath. Relay cannot save this record again. Another change was already saved."],
  ] as const)("keeps the earlier run apart from the run's own %s save when the earlier run is %s", (writeState, state, next) => {
    const decision = failureDecision(FailureDetailWireSchema.parse({ ...base, ...capable, writeState }), EARLIER[state]);
    assert.equal(decision.type, "failed-after-write");
    assert.equal(decision.context, `${waiting.sentence} ${next}`);
    assert.deepEqual(decision.earlierRun, earlierRun);
    assert.deepEqual(decision.options.map(({ id }) => id), ["mark-as-failed"]);
  });

  it("asks the operator to wait while the earlier submission is in progress", () => {
    const decision = failureDecision(base, { ...waiting, state: "attempting" });
    assert.equal(decision.context, `${waiting.sentence} Wait for that run to finish saving.`);
    assert.deepEqual(decision.options, []);
  });

  it("asks for the answer without a retry when no Retry step is served", () => {
    const decision = failureDecision(base, waiting);
    assert.equal(decision.context, `${waiting.sentence} Answer the save in that run.`);
    assert.deepEqual(decision.options, []);
  });

  it("serves a correction as D10: the start plan with the declared field, then the plain retry", () => {
    const decision = failureDecision(corrected());
    assert.equal(decision.type, "correct-value");
    assert.deepEqual(decision.options.map(({ id, label, send, recommended }) => [id, label, send, recommended]), [
      ["retry-with-value", "Enter EID", { via: "start-plan" }, true],
      ["check-again", "Check again", { via: "action", actionKey: "check-again" }, undefined],
    ]);
    assert.deepEqual(decision.options[0]?.input, { kind: "text", label: "Employee ID", pattern: "^10\\d{6}$" }, "no prefill: the run's typed input never crosses this wire");
    assert.deepEqual(decision.options.map(({ confirm }) => confirm?.title), ["Enter EID", "Check again"]);
  });

  it("prefills the correction input with the rejected value only for a display-safe field", () => {
    assert.deepEqual(failureDecision(corrected("1003187")).options[0]?.input, { kind: "text", label: "Employee ID", pattern: "^10\\d{6}$", prefill: "1003187" });
  });

  it("serves a failure after a committed or verified write as D8: Mark as failed, closing the failure and filing nothing", () => {
    const annotate = { via: "command", family: "failure-resolution", type: "annotate-failure" };
    for (const writeState of ["committed", "verified"] as const) {
      const decision = failureDecision(FailureDetailWireSchema.parse({ ...base, ...capable, writeState }));
      assert.equal(decision.type, "failed-after-write");
      assert.equal(decision.choiceLabel, "Next step");
      assert.deepEqual(decision.options.map(({ id, label, send, recommended }) => [id, label, send, recommended]), [
        ["mark-as-failed", "Mark as failed", annotate, true],
      ]);
      assert.equal(decision.options[0]?.hint, "Files nothing.");
      assert.equal(decision.options[0]?.input, undefined);
      assert.equal(decision.options.length, 1, "the approved failure card has no Add note action");
      assert.ok(decision.options.every(({ id }) => id !== "retry" && id !== "check-again"), "nothing after a committed write runs again from this card");
    }
    assert.deepEqual(failureDecision(FailureDetailWireSchema.parse({ ...base, writeState: "committed" })).options, [], "no option without a served resolution");
  });

  it("serves no action when neither a correction nor an ordinary retry descriptor is served", () => {
    const decision = failureDecision(FailureDetailWireSchema.parse({ ...base, ...capable }));
    assert.equal(decision.type, "failed-retryable");
    assert.deepEqual(decision.options, [], "a resolution capability does not add a Note control");
    assert.deepEqual(failureDecision(base).options, []);
  });

  it("serves no annotate option once the capture is resolved, because a second resolve is refused", () => {
    const resolved = { resolution: { ...capable.resolution, capture: { ...capable.resolution.capture,
      resolution: { status: "resolved" as const, version: 3, by: "local-operator", at: "2026-08-03T12:00:00.000Z", note: "Checked" } } } };
    for (const writeState of ["committed", "verified"] as const) {
      const decision = failureDecision(FailureDetailWireSchema.parse({ ...base, ...resolved, writeState }));
      assert.equal(decision.type, "failed-after-write");
      assert.deepEqual(decision.options, []);
    }
    const retryable = failureDecision(FailureDetailWireSchema.parse({ ...base, ...resolved, writeState: "not-attempted" }));
    assert.equal(retryable.type, "failed-retryable");
    assert.deepEqual(retryable.options, []);
  });
});
