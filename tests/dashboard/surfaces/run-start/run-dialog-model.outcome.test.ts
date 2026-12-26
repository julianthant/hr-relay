import { commandFeedback } from "../../../../src/dashboard/app/commands/command-reply.js";
import { ERROR_CATALOG } from "../../../../src/models/failures/error-catalog.js";
import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { shownRepeatWarning } from "../../../../src/dashboard/surfaces/run-start/run-dialog-state.js";
import type { RunDialogEvent, RunDialogState } from "../../../../src/dashboard/surfaces/run-start/run-dialog-model.js";
import { CommandResultSchema, StartCommandRequestSchema } from "../../../../src/rules/commands/commands.js";
import {
  FP, OLD, HASH, kinds, DIGEST, WORKFLOW, PLAN_A, PLAN_B, plan, REQUEST, EXPIRY_REQUEST, command, RERUN_PLAN_SOURCE,
  REPEAT, WARNING, ANSWER, applied, feedback, authorityText, at, rerunReady, shownA, startEvent, submitting, moved,
  refusal, settled,
} from "../../../support/fixtures/dashboard/run-dialog-machine-fixtures.js";

describe("planning", () => {
  const planning = (patch: Partial<RunDialogState> = {}) => at({ stage: "Start", activity: { kind: "planning", request: 3, for: FP }, ...patch });

  it("a plan whose rerun warnings are unacknowledged is dropped and its warning shows on Start", () => {
    const rerunPlan = plan(PLAN_A, { rerun: { source: RERUN_PLAN_SOURCE, warnings: [REPEAT], warningDigest: DIGEST } });
    const result = moved(planning({ source: rerunReady() }),
      { type: "plan-settled", request: 3, plan: rerunPlan, planRequest: REQUEST });
    assert.equal(result.next.stage, "Start");
    assert.equal(result.next.shown, undefined);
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

describe("start and the outcome", () => {
  it("keeps the blocking entry when confirmation loses a race and drops the consumed plan", () => {
    const activity = submitting({ plannedCount: 2 });
    const reply = CommandResultSchema.parse({ state: "rejected", code: "policy-refused", activeEntry: 2,
      commandId: activity.command.commandId, message: "Private.pdf" });
    const result = moved(at({ stage: "Start", shown: shownA, activity }), { type: "submit-settled", request: 7,
      view: { view: "rejected", feedback, code: "policy-refused" }, reply });
    assert.deepEqual(result.next.problem, { activeEntry: 2 });
    assert.equal(result.next.shown, undefined);
  });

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
    assert.deepEqual(result.effects, [{ kind: "submit", request: 7, command: sent, plan: shownA.plan }]);
  });

  it("start again on the same plan sends the same command, and another plan prepares a new one", () => {
    const prepared: string[] = [];
    const earlier = command(PLAN_A);
    const result = moved(at({ stage: "Start", shown: shownA, prepared: earlier, nextRequest: 7 }), startEvent({}, "ok", prepared));
    assert.deepEqual(prepared, []);
    assert.deepEqual(result.next.activity, { kind: "submitting", request: 7, for: FP, command: earlier, plannedCount: 1, expiryRequest: REQUEST });
    assert.deepEqual(result.effects, [{ kind: "submit", request: 7, command: earlier, plan: shownA.plan }]);
    const other = moved(at({ stage: "Start", shown: shownA, prepared: command(PLAN_B) }), startEvent({}, "ok", prepared));
    assert.deepEqual(prepared, [PLAN_A]);
    assert.ok(other.next.activity.kind === "submitting" && other.next.activity.command.target.startPlanId === PLAN_A);
  });

  it("start is blocked by an omission mismatch, nothing planned or a refused entry", () => {
    assert.equal(refusal(at({ stage: "Start", shown: shownA }), startEvent({ omissionMismatch: true })), "blocked");
    assert.equal(refusal(at({ stage: "Start", shown: shownA }), startEvent({ plannedCount: 0 })), "blocked");
    const refused = { ...shownA, plan: plan(PLAN_A, { refused: [{ entry: 2, code: "input-invalid", message: "Bad row." }] }) };
    assert.equal(refusal(at({ stage: "Start", shown: refused }), startEvent()), "blocked");
  });

  it("a new plan names the unanswered starts that share one of its items", () => {
    const first = command(PLAN_B);
    const otherWorkflow = StartCommandRequestSchema.parse({ ...first, commandId: "c4000000-0000-4000-8000-000000000004",
      target: { ...first.target, workflowId: "separations" } });
    const others = [
      { command: command(PLAN_B, "c3000000-0000-4000-8000-000000000003"), items: ["eid:E7654321"] },
      { command: otherWorkflow, items: ["eid:E1234567"] },
    ];
    const state = at({ stage: "Start", shown: shownA, prepared: first, sent: [{ command: first, items: ["eid:E7654321", "eid:E1234567"] }, ...others] });
    const result = moved(state, startEvent({}, "ok", []));
    const next = command(PLAN_A, "c2000000-0000-4000-8000-000000000002");
    assert.deepEqual(result.effects, [{ kind: "submit", request: 1, command: next, plan: shownA.plan, earlier: [first] }]);
    assert.deepEqual(result.next.sent?.map(entry => entry.command.commandId), [first.commandId, ...others.map(entry => entry.command.commandId), next.commandId]);
    assert.equal(moved(result.next, { type: "close" }).next.sent, undefined);
  });

  it("reports the earlier start that ran instead of the new plan with its own number of items", () => {
    const first = command(PLAN_B, "c3000000-0000-4000-8000-000000000003");
    const sent = [{ command: first, items: ["eid:E1234567"] }, { command: command(PLAN_A), items: ["eid:E1234567", "eid:E7654321"] }];
    const result = moved(at({ stage: "Start", shown: shownA, sent, activity: submitting({ plannedCount: 2 }) }),
      { type: "submit-settled", request: 7, view: { view: "landed", replayed: false }, reply: applied(first.commandId) });
    assert.deepEqual(result.effects, [{ kind: "feedback" }, { kind: "applied", workflowId: WORKFLOW, count: 1 }, { kind: "close-dialog" }]);
  });

  it("an answered start is no longer looked up", () => {
    const state = at({ stage: "Start", shown: shownA, sent: [{ command: command(PLAN_A), items: ["eid:E1234567"] }], activity: submitting() });
    for (const view of [{ view: "confirmation-required", feedback, warningDigest: HASH }, { view: "rejected", feedback, code: "RUN_START_PLAN_EXPIRED" }] as const) {
      assert.deepEqual(moved(state, settled(view)).next.sent, []);
    }
    assert.equal(moved(state, settled({ view: "unknown", feedback })).next.sent, state.sent);
  });

  it("submit-threw sets the problem; the prepared command stays", () => {
    const sent = command(PLAN_A);
    const result = moved(at({ activity: submitting(), prepared: sent }), { type: "submit-threw", request: 7, message: "failed" });
    assert.equal(result.next.problem, "failed");
    assert.equal(result.next.prepared, sent);
    assert.deepEqual(result.next.activity, { kind: "idle" });
  });

  it("landed closes the dialog and reports the captured count", () => {
    const sent = command(PLAN_A);
    const reply = applied(sent.commandId);
    const result = moved(at({ stage: "Start", shown: shownA, prepared: sent, activity: submitting({ plannedCount: 3 }) }),
      { type: "submit-settled", request: 7, view: { view: "landed", replayed: false }, reply });
    assert.equal(result.next.stage, "Input");
    assert.equal(result.next.shown, undefined);
    assert.equal(result.next.prepared, undefined);
    assert.deepEqual(result.next.activity, { kind: "idle" });
    assert.deepEqual(result.effects, [{ kind: "feedback" }, { kind: "applied", workflowId: WORKFLOW, count: 3 }, { kind: "close-dialog" }]);
  });

  it("an expired plan with a captured request re-plans", () => {
    const sent = command(PLAN_A);
    const result = moved(at({ stage: "Start", shown: shownA, prepared: sent, activity: submitting({ expiryRequest: EXPIRY_REQUEST }) }),
      settled({ view: "rejected", feedback, code: "RUN_START_PLAN_EXPIRED" }));
    assert.equal(result.next.shown, undefined);
    assert.equal(result.next.prepared, undefined);
    assert.deepEqual(result.next.activity, { kind: "replanning", request: 7, for: FP, planRequest: EXPIRY_REQUEST });
    assert.deepEqual(result.effects, [{ kind: "request-plan", request: 7, planRequest: EXPIRY_REQUEST }]);
  });

  it("another rejection or a conflict keeps the dialog open with its reason and drops the answered command", () => {
    const sent = command(PLAN_A);
    for (const view of [{ view: "rejected", feedback, code: "invalid-state" }, { view: "conflict", feedback }] as const) {
      const result = moved(at({ stage: "Start", shown: shownA, prepared: sent, activity: submitting() }), settled(view));
      assert.equal(result.next.stage, "Start");
      assert.equal(result.next.problem, feedback.text);
      assert.deepEqual(result.next.activity, { kind: "idle" });
      assert.equal(result.next.shown, undefined, "a new Start needs a new plan");
      assert.equal(result.next.prepared, undefined, "the refused command cannot be sent again");
      assert.deepEqual(result.effects, [{ kind: "feedback" }]);
    }
  });

  it("gives a generic conflict one recovery instruction and clears the answered plan", () => {
    const view = { view: "conflict", feedback: commandFeedback("COMMAND_CONFLICT") } as const;
    const result = moved(at({ stage: "Start", shown: shownA, prepared: command(PLAN_A), activity: submitting() }), settled(view));
    assert.equal(result.next.problem, "Refresh and review the newer change");
    assert.equal(result.next.shown, undefined);
    assert.equal(result.next.prepared, undefined);
    assert.deepEqual(result.effects, [{ kind: "feedback" }]);
  });

  it("confirmation-required sets the problem and drops the plan and its command", () => {
    const result = moved(at({ stage: "Start", shown: shownA, prepared: command(PLAN_A), activity: submitting() }), settled({ view: "confirmation-required", feedback, warningDigest: HASH }, ANSWER));
    assert.equal(result.next.problem, feedback.text);
    assert.equal(result.next.shown, undefined);
    assert.equal(result.next.prepared, undefined);
    assert.deepEqual(result.next.activity, { kind: "idle" });
    assert.deepEqual(result.effects, [{ kind: "feedback" }]);
  });

  it("superseded, call-refused and not-sent set the problem only", () => {
    const sent = command(PLAN_A);
    for (const view of [{ view: "superseded", feedback }, { view: "call-refused", feedback }, { view: "not-sent", feedback }] as const) {
      const result = moved(at({ stage: "Start", shown: shownA, prepared: sent, activity: submitting() }), settled(view));
      assert.equal(result.next.problem, feedback.text);
      assert.equal(result.next.prepared, sent);
      assert.equal(result.next.shown, shownA);
      assert.deepEqual(result.effects, [{ kind: "feedback" }]);
    }
  });

  it("an unknown answer says nothing, and the next Start sends the same command", () => {
    const sent = command(PLAN_A);
    const unlocked = moved(at({ stage: "Start", shown: shownA, prepared: sent, activity: submitting() }), settled({ view: "unknown", feedback }));
    assert.deepEqual(unlocked.next, at({ stage: "Start", shown: shownA, prepared: sent }));
    assert.deepEqual(unlocked.effects, []);
    const prepared: string[] = [];
    const again = moved(unlocked.next, startEvent({}, "ok", prepared));
    assert.deepEqual(again.effects, [{ kind: "submit", request: unlocked.next.nextRequest, command: sent, plan: shownA.plan }]);
    assert.deepEqual(prepared, [], "no second command is made");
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

  it("a failed re-plan keeps the dialog open with its reason", () => {
    const result = moved(at({ stage: "Start", activity: { kind: "replanning", request: 7, for: FP, planRequest: EXPIRY_REQUEST } }), { type: "plan-failed", request: 7, message: "down" });
    assert.equal(result.next.stage, "Start");
    assert.deepEqual(result.next.activity, { kind: "idle" });
    assert.equal(result.next.problem, ERROR_CATALOG.RUN_START_READINESS_UNAVAILABLE.text);
    assert.deepEqual(result.effects, []);
  });
});

describe("binding change", () => {
  const read = { kind: "planning", request: 3, for: FP } as const;
  const warnings = { kind: "checking-warnings", request: 4, for: FP } as const;
  const replanning = { kind: "replanning", request: 5, for: FP, planRequest: REQUEST } as const;
  const changed = (sameOperator: boolean) => ({ type: "binding-changed", sameOperator }) as const;

  it("moves reads into detached and drops a re-plan, whoever the operator is", () => {
    for (const same of [true, false]) {
      assert.deepEqual(moved(at({ activity: read }), changed(same)).next, at({ activity: { kind: "idle" }, detached: [read] }));
      assert.deepEqual(moved(at({ activity: replanning, detached: [warnings, replanning] }), changed(same)).next, at({ activity: { kind: "idle" }, detached: [warnings] }));
    }
  });

  it("a submit goes on for the same operator and lands", () => {
    const pending = submitting();
    const kept = moved(at({ stage: "Start", activity: pending, detached: [warnings, replanning] }), changed(true)).next;
    assert.deepEqual(kept, at({ stage: "Start", activity: pending, detached: [warnings] }));
    assert.equal(refusal(kept, startEvent()), "busy");
    assert.deepEqual(kinds(moved(kept, { type: "submit-settled", request: 7, view: { view: "landed", replayed: false } })), ["feedback", "applied", "close-dialog"]);
  });

  it("another operator drops every submit", () => {
    const dropped = moved(at({ activity: submitting(), detached: [warnings, submitting({ request: 8 })] }), changed(false)).next;
    assert.deepEqual(dropped, at({ activity: { kind: "idle" }, detached: [warnings] }));
    assert.equal(refusal(dropped, { type: "submit-settled", request: 7, view: { view: "landed", replayed: false } }), "superseded");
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
    const landed = moved(at({ stage: "Start", prepared: sent, activity: submitting({ for: OLD }) }),
      { type: "submit-settled", request: 7, view: { view: "landed", replayed: false } });
    assert.deepEqual(landed.next, at({ stage: "Start", prepared: sent }));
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
