import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { shownRepeatWarning } from "../../../../src/dashboard/surfaces/run-start/run-dialog-state.js";
import type { RunDialogEvent, RunDialogState } from "../../../../src/dashboard/surfaces/run-start/run-dialog-model.js";
import {
  FP, OLD, HASH, DIGEST, WORKFLOW, PLAN_A, PLAN_B, plan, REQUEST, EXPIRY_REQUEST, command, RERUN_PLAN_SOURCE,
  REPEAT, WARNING, ANSWER, applied, feedback, authorityText, at, rerunReady, shownA, startEvent, submitting, moved,
  refusal, settled,
} from "../../../support/fixtures/dashboard/run-dialog-machine-fixtures.js";

describe("planning", () => {
  const planning = (patch: Partial<RunDialogState> = {}) => at({ stage: "Start", activity: { kind: "planning", request: 3, for: FP }, ...patch });

  it("a plan whose rerun warnings are unacknowledged is dropped and its warning shows on Start", () => {
    const rerunPlan = plan(PLAN_A, { rerun: { source: RERUN_PLAN_SOURCE, warnings: [REPEAT], warningDigest: DIGEST } });
    const prepared = command(PLAN_A);
    const result = moved(planning({ source: rerunReady(), recovery: { state: "retained", command: prepared, answer: { reply: ANSWER, for: FP } } }),
      { type: "plan-settled", request: 3, plan: rerunPlan, planRequest: REQUEST });
    assert.equal(result.next.stage, "Start");
    assert.equal(result.next.shown, undefined);
    assert.deepEqual(result.next.recovery, { state: "retained", command: prepared });
    assert.deepEqual(result.next.source, rerunReady({ warning: { workflowId: rerunPlan.workflowId, rerun: rerunPlan.rerun! }, warningFor: FP }));
    assert.deepEqual(result.effects, []);
  });

  it("a clean plan stays on the last stage and starts itself; a stopped plan waits", () => {
    const clean = moved(planning(), { type: "plan-settled", request: 3, plan: plan(PLAN_A), planRequest: REQUEST });
    assert.equal(clean.next.stage, "Start");
    assert.deepEqual(clean.next.activity, { kind: "idle" });
    assert.deepEqual(clean.effects, [{ kind: "auto-start" }]);
    const refused = plan(PLAN_A, { refused: [{ entry: 2, code: "input-invalid", message: "Bad row." }] });
    assert.deepEqual(moved(planning(), { type: "plan-settled", request: 3, plan: refused, planRequest: REQUEST }).effects, []);
    assert.deepEqual(moved(planning(), { type: "plan-settled", request: 3, plan: plan(PLAN_A, { planned: [] }), planRequest: REQUEST }).effects, []);
    assert.deepEqual(moved(planning(), { type: "plan-settled", request: 3, plan: plan(PLAN_A, { omittedSteps: ["save"] }), planRequest: REQUEST }).effects, []);
  });

  it("plan-failed sets the problem", () => {
    const result = moved(planning({ shown: shownA }), { type: "plan-failed", request: 3, message: "no" });
    assert.equal(result.next.problem, "no");
    assert.equal(result.next.shown, shownA);
    assert.deepEqual(result.next.activity, { kind: "idle" });
  });
});

describe("start, replay and the outcome", () => {
  it("start with a replaced authority sets the problem and prepares nothing", () => {
    const prepared: string[] = [];
    const result = moved(at({ stage: "Start", shown: shownA }), startEvent({}, "replaced", prepared));
    assert.equal(result.next.problem, authorityText);
    assert.equal(result.next.prepared, undefined);
    assert.deepEqual(result.effects, []);
    assert.deepEqual(prepared, []);
  });

  it("start on a current plan prepares, captures the expiry request and count, and submits", () => {
    const prepared: string[] = [];
    const result = moved(at({ stage: "Start", shown: shownA, nextRequest: 7, problem: "p" }), startEvent({}, "ok", prepared));
    assert.deepEqual(prepared, [PLAN_A]);
    const sent = command(PLAN_A, "c2000000-0000-4000-8000-000000000002");
    assert.deepEqual(result.next.prepared, sent);
    assert.deepEqual(result.next.activity, { kind: "submitting", request: 7, for: FP, command: sent, plannedCount: 1, expiryRequest: REQUEST });
    assert.equal(result.next.problem, undefined);
    assert.deepEqual(result.effects, [{ kind: "retain-and-submit", request: 7, command: sent, plan: shownA.plan }]);
  });

  it("start reuses a prepared command for the same plan and then captures no expiry request", () => {
    const prepared: string[] = [];
    const earlier = command(PLAN_A);
    const result = moved(at({ stage: "Start", shown: shownA, prepared: earlier, nextRequest: 7 }), startEvent({}, "ok", prepared));
    assert.deepEqual(prepared, []);
    assert.deepEqual(result.next.activity, { kind: "submitting", request: 7, for: FP, command: earlier, plannedCount: 1 });
    const other = moved(at({ stage: "Start", shown: shownA, prepared: command(PLAN_B) }), startEvent({}, "ok", prepared));
    assert.deepEqual(prepared, [PLAN_A]);
    assert.ok(other.next.activity.kind === "submitting" && other.next.activity.expiryRequest === undefined);
  });

  it("start is blocked by an omission mismatch, nothing planned or a refused entry", () => {
    assert.equal(refusal(at({ stage: "Start", shown: shownA }), startEvent({ omissionMismatch: true })), "blocked");
    assert.equal(refusal(at({ stage: "Start", shown: shownA }), startEvent({ plannedCount: 0 })), "blocked");
    const refused = { ...shownA, plan: plan(PLAN_A, { refused: [{ entry: 2, code: "input-invalid", message: "Bad row." }] }) };
    assert.equal(refusal(at({ stage: "Start", shown: refused }), startEvent()), "blocked");
  });

  it("replay with a replaced authority sets the problem; the saved submission stays", () => {
    const recovery = { state: "retained", command: command(PLAN_A) } as const;
    const result = moved(at({ recovery }), { type: "replay", authority: { state: "replaced" } });
    assert.equal(result.next.problem, authorityText);
    assert.equal(result.next.recovery, recovery);
    assert.deepEqual(result.effects, []);
  });

  it("replay resends the saved command without an expiry request", () => {
    const saved = command(PLAN_A);
    const result = moved(at({ recovery: { state: "retained", command: saved }, nextRequest: 7 }), { type: "replay", authority: { state: "ok" } });
    assert.deepEqual(result.next.activity, { kind: "submitting", request: 7, for: FP, command: saved });
    assert.deepEqual(result.effects, [{ kind: "retain-and-submit", request: 7, command: saved }]);
    const withPlan = moved(at({ shown: shownA, recovery: { state: "retained", command: saved } }), { type: "replay", authority: { state: "ok" } });
    assert.ok(withPlan.next.activity.kind === "submitting" && withPlan.next.activity.plannedCount === 1);
    assert.equal(refusal(at({}), { type: "replay", authority: { state: "ok" } }), "not-here");
    assert.equal(refusal(at({ recovery: { state: "retained", command: saved, answer: { reply: ANSWER, for: FP } } }), { type: "replay", authority: { state: "ok" } }), "not-here");
    assert.equal(refusal(at({ recovery: { state: "retained", command: saved }, detached: [submitting()] }), { type: "replay", authority: { state: "ok" } }), "busy");
  });

  it("retained records the saved submission and keeps the request running; the answer stays for the same command", () => {
    const sent = command(PLAN_A);
    const result = moved(at({ activity: submitting(), recovery: { state: "retained", command: sent, answer: { reply: ANSWER, for: FP } } }), { type: "retained", request: 7 });
    assert.deepEqual(result.next.recovery, { state: "retained", command: sent, answer: { reply: ANSWER, for: FP } });
    assert.deepEqual(result.next.prepared, sent);
    assert.equal(result.next.activity.kind, "submitting");
    const fresh = moved(at({ activity: submitting(), recovery: { state: "retained", command: command(PLAN_B, "c3000000-0000-4000-8000-000000000003"), answer: { reply: ANSWER, for: FP } } }), { type: "retained", request: 7 });
    assert.deepEqual(fresh.next.recovery, { state: "retained", command: sent });
    assert.equal(refusal(at({ activity: submitting() }), { type: "retained", request: 8 }), "superseded");
  });

  it("submit-threw sets the problem; the saved submission and prepared stay", () => {
    const sent = command(PLAN_A);
    const result = moved(at({ activity: submitting(), prepared: sent, recovery: { state: "retained", command: sent } }), { type: "submit-threw", request: 7, message: "failed" });
    assert.equal(result.next.problem, "failed");
    assert.equal(result.next.prepared, sent);
    assert.deepEqual(result.next.recovery, { state: "retained", command: sent });
    assert.deepEqual(result.next.activity, { kind: "idle" });
  });

  it("landed closes the dialog and reports the captured count", () => {
    const sent = command(PLAN_A);
    const reply = applied(sent.commandId);
    const result = moved(at({ stage: "Start", shown: shownA, prepared: sent, activity: submitting({ plannedCount: 3 }), recovery: { state: "retained", command: sent } }),
      { type: "submit-settled", request: 7, view: { view: "landed", replayed: false }, reply });
    assert.equal(result.next.stage, "Input");
    assert.equal(result.next.shown, undefined);
    assert.equal(result.next.prepared, undefined);
    assert.deepEqual(result.next.recovery, { state: "none" });
    assert.deepEqual(result.next.activity, { kind: "idle" });
    assert.deepEqual(result.effects, [{ kind: "dismiss-recovery", command: sent }, { kind: "feedback" }, { kind: "applied", workflowId: WORKFLOW, count: 3 }, { kind: "close-dialog" }]);
  });

  it("an expired plan with a captured request re-plans", () => {
    const sent = command(PLAN_A);
    const result = moved(at({ stage: "Start", shown: shownA, prepared: sent, activity: submitting({ expiryRequest: EXPIRY_REQUEST }), recovery: { state: "retained", command: sent } }),
      settled({ view: "rejected", feedback, code: "RUN_START_PLAN_EXPIRED" }));
    assert.equal(result.next.shown, undefined);
    assert.equal(result.next.prepared, undefined);
    assert.deepEqual(result.next.recovery, { state: "none" });
    assert.deepEqual(result.next.activity, { kind: "replanning", request: 7, for: FP, planRequest: EXPIRY_REQUEST });
    assert.deepEqual(result.effects, [{ kind: "dismiss-recovery", command: sent }, { kind: "request-plan", request: 7, planRequest: EXPIRY_REQUEST }]);
  });

  it("another rejection, a conflict, or an expiry without a captured request closes the dialog", () => {
    const sent = command(PLAN_A);
    for (const view of [{ view: "rejected", feedback, code: "RUN_START_PLAN_EXPIRED" }, { view: "rejected", feedback, code: "invalid-state" }, { view: "conflict", feedback }] as const) {
      const result = moved(at({ stage: "Start", shown: shownA, prepared: sent, activity: submitting(), recovery: { state: "retained", command: sent } }), settled(view));
      assert.equal(result.next.stage, "Input");
      assert.deepEqual(result.next.recovery, { state: "none" });
      assert.equal(result.next.prepared, undefined);
      assert.deepEqual(result.effects, [{ kind: "dismiss-recovery", command: sent }, { kind: "feedback" }, { kind: "close-dialog" }]);
    }
  });

  it("confirmation-required sets the problem and records the answer", () => {
    const sent = command(PLAN_A);
    const result = moved(at({ stage: "Start", activity: submitting(), recovery: { state: "retained", command: sent } }),
      settled({ view: "confirmation-required", feedback, warningDigest: HASH }, ANSWER));
    assert.equal(result.next.problem, feedback.text);
    assert.deepEqual(result.next.recovery, { state: "retained", command: sent, answer: { reply: ANSWER, for: FP } });
    assert.deepEqual(result.next.activity, { kind: "idle" });
    assert.deepEqual(result.effects, [{ kind: "feedback" }]);
  });

  it("superseded, unknown, call-refused and not-sent set the problem only", () => {
    const sent = command(PLAN_A);
    for (const view of [{ view: "superseded", feedback }, { view: "unknown", feedback }, { view: "call-refused", feedback }, { view: "not-sent", feedback }] as const) {
      const result = moved(at({ stage: "Start", shown: shownA, prepared: sent, activity: submitting(), recovery: { state: "retained", command: sent } }), settled(view));
      assert.equal(result.next.problem, feedback.text);
      assert.deepEqual(result.next.recovery, { state: "retained", command: sent });
      assert.equal(result.next.shown, shownA);
      assert.deepEqual(result.effects, [{ kind: "feedback" }]);
    }
  });

  it("a re-plan shows the expired plan without starting it, or shows its warning on Start", () => {
    const replanning = { kind: "replanning", request: 7, for: FP, planRequest: EXPIRY_REQUEST } as const;
    const result = moved(at({ stage: "Start", activity: replanning }), { type: "plan-settled", request: 7, plan: plan(PLAN_B), planRequest: EXPIRY_REQUEST });
    assert.deepEqual(result.next.shown, { for: FP, plan: plan(PLAN_B), request: EXPIRY_REQUEST, expired: true });
    assert.equal(result.next.stage, "Start");
    assert.deepEqual(result.effects, []);
    const rerunPlan = plan(PLAN_B, { rerun: { source: RERUN_PLAN_SOURCE, warnings: [REPEAT], warningDigest: DIGEST } });
    const warned = moved(at({ stage: "Start", source: rerunReady(), activity: replanning }), { type: "plan-settled", request: 7, plan: rerunPlan, planRequest: EXPIRY_REQUEST });
    assert.deepEqual([warned.next.stage, warned.next.shown, warned.effects], ["Start", undefined, []]);
    assert.equal(shownRepeatWarning(warned.next, FP)?.rerun.warningDigest, DIGEST);
  });

  it("a failed re-plan closes with the refusal toast", () => {
    const result = moved(at({ stage: "Start", activity: { kind: "replanning", request: 7, for: FP, planRequest: EXPIRY_REQUEST } }), { type: "plan-failed", request: 7, message: "down" });
    assert.equal(result.next.stage, "Input");
    assert.deepEqual(result.next.activity, { kind: "idle" });
    assert.deepEqual(result.effects, [{ kind: "close-dialog" }, { kind: "refusal-toast" }]);
  });
});

describe("binding change", () => {
  it("moves reads into detached and drops every submit and re-plan", () => {
    const read = { kind: "planning", request: 3, for: FP } as const;
    const warnings = { kind: "checking-warnings", request: 4, for: FP } as const;
    const replanning = { kind: "replanning", request: 5, for: FP, planRequest: REQUEST } as const;
    assert.deepEqual(moved(at({ activity: read }), { type: "binding-changed" }).next, at({ activity: { kind: "idle" }, detached: [read] }));
    assert.deepEqual(moved(at({ activity: submitting(), detached: [warnings, replanning] }), { type: "binding-changed" }).next,
      at({ activity: { kind: "idle" }, detached: [warnings] }));
    assert.equal(refusal(at({ activity: { kind: "idle" } }), { type: "submit-settled", request: 7, view: { view: "landed", replayed: false } }), "superseded");
  });
});

describe("settlement", () => {
  const terminal: readonly RunDialogEvent[] = [
    { type: "plan-settled", request: 99, plan: plan(PLAN_A), planRequest: REQUEST },
    { type: "plan-failed", request: 99, message: "x" },
    { type: "warnings-settled", request: 99, warning: WARNING },
    { type: "warnings-failed", request: 99, message: "x" },
    { type: "submit-settled", request: 99, view: { view: "landed", replayed: false } },
    { type: "submit-threw", request: 99, message: "x" },
    { type: "retained", request: 99 },
  ];

  it("a settlement for a number nobody owns is superseded and changes nothing", () => {
    const state = at({ activity: { kind: "planning", request: 1, for: FP }, detached: [submitting({ request: 2 })] });
    for (const event of terminal) assert.equal(refusal(state, event), "superseded", event.type);
  });

  it("an owned settlement made for another fingerprint releases busy and drops its payload", () => {
    const planned = moved(at({ stage: "Start", shown: shownA, activity: { kind: "planning", request: 3, for: OLD } }), { type: "plan-settled", request: 3, plan: plan(PLAN_B), planRequest: REQUEST });
    assert.deepEqual(planned.next, at({ stage: "Start", shown: shownA }));
    assert.deepEqual(planned.effects, []);
    const sent = command(PLAN_A);
    const landed = moved(at({ stage: "Start", prepared: sent, activity: submitting({ for: OLD }), recovery: { state: "retained", command: sent } }),
      { type: "submit-settled", request: 7, view: { view: "landed", replayed: false } });
    assert.deepEqual(landed.next, at({ stage: "Start", prepared: sent, recovery: { state: "retained", command: sent } }));
    assert.deepEqual(landed.effects, []);
    const expired = moved(at({ activity: submitting({ for: OLD, expiryRequest: REQUEST }) }), settled({ view: "rejected", feedback, code: "RUN_START_PLAN_EXPIRED" }));
    assert.deepEqual(expired.next.activity, { kind: "idle" });
    assert.deepEqual(expired.effects, []);
  });

  it("a detached completion moves the running activity into detached and releases busy", () => {
    const pending = submitting();
    const result = moved(at({ stage: "Start", activity: pending, detached: [{ kind: "planning", request: 3, for: FP }] }), { type: "plan-settled", request: 3, plan: plan(PLAN_A), planRequest: REQUEST });
    assert.deepEqual(result.next.activity, { kind: "idle" });
    assert.deepEqual(result.next.detached, [pending]);
    assert.equal(result.next.shown?.plan.startPlanId, PLAN_A);
    assert.equal(refusal(result.next, startEvent()), "busy");
    assert.equal(moved(result.next, { type: "submit-settled", request: 7, view: { view: "landed", replayed: false } }).next.stage, "Input");
  });
});
