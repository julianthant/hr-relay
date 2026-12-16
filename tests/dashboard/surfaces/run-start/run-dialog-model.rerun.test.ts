import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { shownRepeatWarning } from "../../../../src/dashboard/surfaces/run-start/run-dialog-state.js";
import type { RunDialogState } from "../../../../src/dashboard/surfaces/run-start/run-dialog-model.js";
import { RerunValuesSnapshotSchema } from "../../../../src/models/dashboard/rerun-values.js";
import {
  FP, OLD, HASH, DIGEST, WORKFLOW, RERUN, PLAN_A, plan, REQUEST, command, SNAPSHOT, NO_WARNING,
  WARNING, gates, at, rerunReady, startEvent, submitting, moved, refusal,
} from "../../../support/fixtures/dashboard/run-dialog-machine-fixtures.js";

describe("rerun warnings", () => {
  it("rerun Steps continue goes straight to the editable Start, with no warning read before the steps can be changed", () => {
    const result = moved(at({ stage: "Steps", nextRequest: 4, problem: "p", source: rerunReady({ acknowledgment: HASH }) }), { type: "continue", gates: gates({ next: "Start" }) });
    assert.equal(result.next.stage, "Start");
    assert.deepEqual(result.next.activity, { kind: "idle" });
    assert.deepEqual(result.effects, []);
  });

  it("Start on a rerun reads the warnings first, read-only, with the acknowledgment at dispatch", () => {
    const result = moved(at({ stage: "Start", nextRequest: 4, problem: "p", source: rerunReady({ acknowledgment: HASH }) }), startEvent());
    assert.deepEqual(result.next.activity, { kind: "checking-warnings", request: 4, for: FP, acknowledgmentAtDispatch: HASH });
    assert.equal(result.next.problem, undefined);
    assert.equal(result.next.stage, "Start");
    assert.deepEqual(result.effects, [{ kind: "check-warnings", request: 4 }]);
  });

  it("warnings that differ from the acknowledgment at dispatch show on Start, which waits for the press", () => {
    const state = at({ stage: "Start", source: rerunReady({ acknowledgment: DIGEST }), activity: { kind: "checking-warnings", request: 4, for: FP, acknowledgmentAtDispatch: HASH } });
    const result = moved(state, { type: "warnings-settled", request: 4, warning: WARNING });
    assert.equal(result.next.stage, "Start");
    assert.deepEqual(result.next.source, rerunReady({ acknowledgment: DIGEST, warning: WARNING, warningFor: FP }));
    assert.deepEqual(result.effects, []);
    assert.deepEqual(result.next.activity, { kind: "idle" });
    assert.equal(result.next.warningsFor, undefined);
    assert.equal(refusal(state, { type: "warnings-settled", request: 5, warning: WARNING }), "superseded");
  });

  it("no warnings, or an acknowledged digest, records the read and starts the plan", () => {
    const state = at({ stage: "Start", source: rerunReady(), activity: { kind: "checking-warnings", request: 4, for: FP } });
    const result = moved(state, { type: "warnings-settled", request: 4, warning: NO_WARNING });
    assert.equal(result.next.stage, "Start");
    assert.equal(result.next.warningsFor, FP);
    assert.deepEqual(result.next.source, rerunReady({ warning: NO_WARNING, warningFor: FP, acknowledgment: DIGEST }));
    assert.deepEqual(result.effects, [{ kind: "auto-start" }]);
    const acknowledged = at({ stage: "Start", source: rerunReady(), activity: { kind: "checking-warnings", request: 4, for: FP, acknowledgmentAtDispatch: DIGEST } });
    assert.equal(moved(acknowledged, { type: "warnings-settled", request: 4, warning: WARNING }).next.warningsFor, FP);
  });

  it("a read warning set is not read again for the same fingerprint", () => {
    const result = moved(at({ stage: "Start", source: rerunReady(), warningsFor: FP }), startEvent());
    assert.deepEqual(result.next.activity, { kind: "planning", request: 1, for: FP });
  });

  it("warnings-failed sets the problem", () => {
    const result = moved(at({ stage: "Start", source: rerunReady(), activity: { kind: "checking-warnings", request: 4, for: FP } }), { type: "warnings-failed", request: 4, message: "down" });
    assert.equal(result.next.problem, "down");
    assert.deepEqual(result.next.activity, { kind: "idle" });
  });

  const warned = (patch: Partial<RunDialogState> = {}) => at({ stage: "Start", source: rerunReady({ warning: WARNING, warningFor: FP }), ...patch });

  it("shows a warning only for the request it was read for and until it is consented to", () => {
    assert.equal(shownRepeatWarning(warned(), FP), WARNING);
    assert.equal(shownRepeatWarning(warned(), OLD), undefined);
    assert.equal(shownRepeatWarning(warned({ source: rerunReady({ warning: WARNING, warningFor: FP, acknowledgment: DIGEST }) }), FP), undefined);
    assert.equal(shownRepeatWarning(warned({ source: rerunReady({ warning: NO_WARNING, warningFor: FP }) }), FP), undefined);
    assert.equal(shownRepeatWarning(at({}), FP), undefined);
  });

  it("Start under a shown warning is the consent: it plans with the digest and reads no warning again", () => {
    const result = moved(warned({ nextRequest: 4, problem: "p" }), startEvent());
    assert.deepEqual(result.next.source, rerunReady({ warning: WARNING, warningFor: FP, acknowledgment: DIGEST }));
    assert.equal(result.next.warningsFor, FP);
    assert.deepEqual(result.next.activity, { kind: "planning", request: 4, for: FP });
    assert.deepEqual(result.effects, [{ kind: "request-plan", request: 4, planRequest: { ...REQUEST, warningAcknowledgment: DIGEST } }]);
    assert.equal(refusal(warned(), { type: "attend" }), "not-here");
  });

  it("Start reads the warning again when the request changed under a shown one", () => {
    assert.deepEqual(moved(warned({ nextRequest: 4 }), startEvent(), OLD).effects, [{ kind: "check-warnings", request: 4 }]);
  });

  it("consents only when idle, without a saved submission and with every gate open", () => {
    assert.equal(refusal(warned({ activity: submitting() }), startEvent()), "busy");
    assert.equal(refusal(warned({ detached: [submitting()] }), startEvent()), "busy");
    assert.equal(refusal(warned({ recovery: { state: "retained", command: command(PLAN_A) } }), startEvent()), "blocked");
    assert.equal(refusal(warned(), startEvent({ checksBlocked: true })), "blocked");
    assert.equal(refusal(warned(), startEvent({ rerunInputBlocked: true })), "blocked");
  });
});

describe("a one-click rerun", () => {
  const opened = moved(at({ nextRequest: 5 }), { type: "open", recovery: { state: "none" }, rerun: RERUN, unattended: true }).next;
  const loaded = moved(opened, { type: "source-loaded", request: 5, snapshot: SNAPSHOT }).next;
  const reading = moved(loaded, startEvent()).next;

  it("waits on Start, then goes through the warning read, the plan and the submit without being drawn", () => {
    assert.deepEqual([opened.stage, opened.unattended], ["Start", "waiting"]);
    assert.deepEqual([loaded.stage, loaded.unattended], ["Start", "waiting"]);
    assert.deepEqual([reading.unattended, reading.activity.kind], ["started", "checking-warnings"]);
    const read = moved(reading, { type: "warnings-settled", request: 6, warning: NO_WARNING });
    assert.deepEqual([read.next.unattended, read.effects], ["started", [{ kind: "auto-start" }]]);
    const planned = moved(moved(read.next, startEvent()).next, { type: "plan-settled", request: 7, plan: plan(PLAN_A), planRequest: REQUEST });
    assert.deepEqual([planned.next.unattended, planned.effects], ["started", [{ kind: "auto-start" }]]);
    const submitted = moved(planned.next, startEvent()).next;
    assert.deepEqual([submitted.unattended, submitted.activity.kind], ["started", "submitting"]);
    assert.equal(refusal(submitted, { type: "attend" }), "busy");
  });

  it("is drawn on Start, idle and not consented, when a warning, a failed read or a refused plan stops it", () => {
    const warned = moved(reading, { type: "warnings-settled", request: 6, warning: WARNING });
    assert.deepEqual([warned.next.stage, warned.next.unattended, warned.next.activity, warned.effects], ["Start", undefined, { kind: "idle" }, []]);
    assert.equal(shownRepeatWarning(warned.next, FP)?.rerun.warningDigest, DIGEST);
    assert.equal(moved(reading, { type: "warnings-failed", request: 6, message: "down" }).next.unattended, undefined);
    const planning = { ...reading, warningsFor: FP, activity: { kind: "planning", request: 6, for: FP } } as const;
    const refused = plan(PLAN_A, { refused: [{ entry: 2, code: "input-invalid", message: "Bad row." }] });
    const stopped = moved(planning, { type: "plan-settled", request: 6, plan: refused, planRequest: REQUEST });
    assert.deepEqual([stopped.next.unattended, stopped.next.shown?.plan, stopped.effects], [undefined, refused, []]);
    assert.equal(moved(loaded, { type: "attend" }).next.unattended, undefined, "a press that did nothing draws the dialog");
  });

  it("opens the Steps page when the source did not finish cleanly, changed or could not be read", () => {
    const failed = RerunValuesSnapshotSchema.parse({ ...SNAPSHOT, source: { ...SNAPSHOT.source, outcome: "failed" } });
    const failedMember = RerunValuesSnapshotSchema.parse({ ...SNAPSHOT, children: [{ workflow: WORKFLOW, steps: [{ key: "save", state: "failed", nodes: [{ nodeId: "save-row", state: "failed", reason: "failure" }] }] }] });
    const changed = RerunValuesSnapshotSchema.parse({ ...SNAPSHOT, source: { ...SNAPSHOT.source, version: RERUN.expectedVersion + 1 } });
    for (const snapshot of [failed, failedMember, changed]) {
      const result = moved(opened, { type: "source-loaded", request: 5, snapshot }).next;
      assert.deepEqual([result.stage, result.unattended], ["Steps", undefined]);
    }
    const unread = moved(opened, { type: "source-failed", request: 5, message: "down", retryable: true }).next;
    assert.deepEqual([unread.stage, unread.unattended], ["Steps", undefined]);
  });

  it("closing forgets it", () => {
    assert.equal(moved(reading, { type: "close" }).next.unattended, undefined);
  });
});
