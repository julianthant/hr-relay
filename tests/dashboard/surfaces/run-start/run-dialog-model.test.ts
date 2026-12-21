// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement, useState } from "react";
import { createRoot } from "react-dom/client";
import { describe, it } from "vitest";
import type { CommandOutcome } from "../../../../src/dashboard/app/commands/command-executor.js";
import { useRunDialogMachine } from "../../../../src/dashboard/surfaces/run-start/run-dialog-machine.js";
import { heldFingerprint, REFERENCES_UNAVAILABLE, visibleRunDialog } from "../../../../src/dashboard/surfaces/run-start/run-dialog-state.js";
import { runDialogTransition } from "../../../../src/dashboard/surfaces/run-start/run-dialog-transition.js";
import { runDialogControls } from "../../../../src/dashboard/surfaces/run-start/run-dialog-view.js";
import type { LaunchGates, RunDialogEffects, RunDialogEvent, RunDialogState, RunDialogStep, RunStartStage } from "../../../../src/dashboard/surfaces/run-start/run-dialog-model.js";
import { RerunValuesSnapshotSchema } from "../../../../src/models/dashboard/rerun-values.js";
import { createErrorCatalogFailure, formatErrorCatalogFailure } from "../../../../src/models/failures/error-catalog.js";
import {
  FP, OLD, DIGEST, WORKFLOW, RERUN, PLAN_A, PLAN_B, plan, REQUEST, command, SNAPSHOT, WARNING,
  ANSWER, applied, LAST, gates, at, rerunReady, shownA, startEvent, submitting, moved, refusal,
  kinds,
} from "../../../support/fixtures/dashboard/run-dialog-machine-fixtures.js";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

describe("run dialog stages", () => {
  it("has no Confirm stage", () => {
    const hasConfirm: "Confirm" extends RunStartStage ? true : false = false;
    assert.equal(hasConfirm, false);
  });
});

describe("open, close, source and draft", () => {
  it("open (start) lands on Input, idle, with the recovery read", () => {
    const recovery = { state: "retained", command: command(PLAN_A) } as const;
    const result = moved(at({ stage: "Start", activity: { kind: "planning", request: 3, for: FP }, detached: [{ kind: "planning", request: 2, for: OLD }] }),
      { type: "open", recovery });
    assert.equal(result.next.stage, "Input");
    assert.deepEqual(result.next.activity, { kind: "idle" });
    assert.deepEqual(result.next.detached, []);
    assert.equal(result.next.recovery, recovery);
    assert.deepEqual(result.effects, []);
  });

  it("open (rerun) lands on Steps and loads the source", () => {
    const result = moved(at({ nextRequest: 5 }), { type: "open", recovery: { state: "none" }, rerun: RERUN });
    assert.equal(result.next.stage, "Steps");
    assert.equal(result.next.unattended, undefined);
    assert.deepEqual(result.next.source, { kind: "rerun", request: RERUN, load: { state: "loading", request: 5 } });
    assert.deepEqual(result.effects, [{ kind: "load-source", request: 5 }]);
  });

  it("source-loaded with the requested identity makes the source ready; another number is superseded", () => {
    const loading = at({ stage: "Input", source: { kind: "rerun", request: RERUN, load: { state: "loading", request: 4 } } });
    assert.deepEqual(moved(loading, { type: "source-loaded", request: 4, snapshot: SNAPSHOT }).next.source, rerunReady());
    assert.equal(refusal(loading, { type: "source-loaded", request: 3, snapshot: SNAPSHOT }), "superseded");
    assert.equal(refusal(loading, { type: "source-failed", request: 3, message: "x", retryable: true }), "superseded");
  });

  it("a snapshot for another run or version, and source-failed, fail the source", () => {
    const loading = at({ stage: "Input", source: { kind: "rerun", request: RERUN, load: { state: "loading", request: 4 } } });
    const other = RerunValuesSnapshotSchema.parse({ ...SNAPSHOT, source: { ...SNAPSHOT.source, version: 9 } });
    const failed = moved(loading, { type: "source-loaded", request: 4, snapshot: other }).next.source;
    assert.ok(failed.kind === "rerun" && failed.load.state === "failed");
    assert.equal(failed.load.message, formatErrorCatalogFailure(createErrorCatalogFailure("BOUNDARY_VALIDATION_FAILED", { source: "http-response" })).text);
    assert.deepEqual(moved(loading, { type: "source-failed", request: 4, message: "Rerun unavailable: gone", retryable: true }).next.source,
      { kind: "rerun", request: RERUN, load: { state: "failed", message: "Rerun unavailable: gone", retryable: true } });
  });

  it("pick-workflow returns to Input and clears the plan, problem and answer but keeps prepared; refused while a submit exists", () => {
    const prepared = command(PLAN_A);
    const state = at({ stage: "Start", shown: shownA, problem: "p", prepared, activity: { kind: "planning", request: 2, for: FP },
      recovery: { state: "retained", command: prepared, answer: { reply: ANSWER, for: FP } } });
    const result = moved(state, { type: "pick-workflow" });
    assert.equal(result.next.stage, "Input");
    assert.equal(result.next.shown, undefined);
    assert.equal(result.next.problem, undefined);
    assert.equal(result.next.prepared, prepared);
    assert.deepEqual(result.next.recovery, { state: "retained", command: prepared });
    assert.deepEqual(result.next.activity, { kind: "idle" });
    assert.equal(refusal(at({ activity: submitting() }), { type: "pick-workflow" }), "busy");
    assert.equal(refusal(at({ detached: [{ kind: "replanning", request: 3, for: FP, planRequest: REQUEST }] }), { type: "pick-workflow" }), "busy");
  });

  it("draft-changed clears the plan, problem and answer; the stage and requests stay", () => {
    const prepared = command(PLAN_A);
    const activity = { kind: "planning", request: 2, for: OLD } as const;
    const result = moved(at({ stage: "Start", shown: shownA, problem: "p", activity, recovery: { state: "retained", command: prepared, answer: { reply: ANSWER, for: OLD } } }),
      { type: "draft-changed" });
    assert.equal(result.next.stage, "Start");
    assert.equal(result.next.shown, undefined);
    assert.equal(result.next.problem, undefined);
    assert.deepEqual(result.next.recovery, { state: "retained", command: prepared });
    assert.equal(result.next.activity, activity);
  });

  it("close drops an answered submission; otherwise it keeps the saved submission and prepared", () => {
    const prepared = command(PLAN_A);
    const answered = moved(at({ stage: "Start", shown: shownA, problem: "p", prepared, activity: submitting(),
      recovery: { state: "retained", command: prepared, answer: { reply: ANSWER, for: FP } } }), { type: "close" });
    assert.equal(answered.next.stage, "Input");
    assert.deepEqual(answered.next.recovery, { state: "none" });
    assert.equal(answered.next.prepared, undefined);
    assert.equal(answered.next.shown, undefined);
    assert.deepEqual(answered.next.activity, { kind: "idle" });
    assert.deepEqual(answered.effects, [{ kind: "dismiss-recovery", command: prepared }]);
    const plain = moved(at({ stage: "Start", shown: shownA, prepared, recovery: { state: "retained", command: prepared } }), { type: "close" });
    assert.deepEqual(plain.next.recovery, { state: "retained", command: prepared });
    assert.equal(plain.next.prepared, prepared);
    assert.deepEqual(plain.effects, []);
  });
});

describe("moving between stages", () => {
  it("goes nowhere while a command is out or its expired plan is being rebuilt", () => {
    const replanning = { kind: "replanning", request: 7, for: FP, planRequest: REQUEST } as const;
    for (const held of [{ activity: submitting() }, { activity: replanning }, { detached: [submitting()] }, { detached: [replanning] }]) {
      assert.equal(refusal(at({ stage: "Start", ...held }), { type: "go-to", stage: "Input" }), "busy");
    }
  });

  it("the stage bar goes back to an earlier stage of the path, even while a read is out or a start is saved", () => {
    assert.equal(moved(at({ stage: "Start", activity: { kind: "planning", request: 1, for: FP } }), { type: "go-to", stage: "Input" }).next.stage, "Input");
    assert.equal(moved(at({ stage: "Start", recovery: { state: "retained", command: command(PLAN_A) } }), { type: "go-to", stage: "Input" }).next.stage, "Input");
    assert.equal(moved(at({ stage: "Start", source: rerunReady() }), { type: "go-to", stage: "Steps" }).next.stage, "Steps");
    assert.equal(refusal(at({ stage: "Start", source: rerunReady() }), { type: "go-to", stage: "Input" }), "not-here", "a rerun has no Input page");
    assert.equal(refusal(at({ stage: "Input" }), { type: "go-to", stage: "Start" }), "not-here");
    assert.equal(refusal(at({ stage: "Input" }), { type: "go-to", stage: "Input" }), "not-here");
    const path = ["Input", "Start", "Steps"] as const;
    for (const stage of ["Input", "Start"] as const) assert.equal(moved(at({ stage: "Steps" }), { type: "go-to", stage, path }).next.stage, stage);
  });

  it("continue is busy while a request runs", () => {
    assert.equal(refusal(at({ activity: { kind: "planning", request: 1, for: FP } }), { type: "continue", gates: gates({ next: "Start" }) }), "busy");
  });

  it("continue is blocked by a saved or unreadable submission, and for a rerun until the source is ready", () => {
    assert.equal(refusal(at({ recovery: { state: "unreadable", message: "bad" } }), { type: "continue", gates: gates({ next: "Start" }) }), "blocked");
    assert.equal(refusal(at({ recovery: { state: "retained", command: command(PLAN_A) } }), { type: "continue", gates: gates({ next: "Start" }) }), "blocked");
    assert.equal(refusal(at({ stage: "Steps", source: { kind: "rerun", request: RERUN, load: { state: "loading", request: 1 } } }), { type: "continue", gates: gates({ next: "Start" }) }), "blocked");
  });

  it("Input continues to Start unless the input is blocked", () => {
    assert.equal(moved(at({ stage: "Input" }), { type: "continue", gates: gates({ next: "Start" }) }).next.stage, "Start");
    assert.equal(refusal(at({ stage: "Input" }), { type: "continue", gates: gates({ next: "Start", inputBlocked: true }) }), "blocked");
  });

  it("a rerun's Steps is blocked by its own input gate and the steps gate, not the start input gate", () => {
    const rerun = at({ stage: "Steps", source: rerunReady({ acknowledgment: DIGEST }) });
    assert.equal(refusal(rerun, { type: "continue", gates: gates({ next: "Start", rerunInputBlocked: true }) }), "blocked");
    assert.equal(refusal(rerun, { type: "continue", gates: gates({ next: "Start", stepsBlocked: true }) }), "blocked");
    assert.equal(refusal(rerun, { type: "continue", gates: gates({ next: "Start", inputBlocked: true }) }), undefined);
  });

  it("continue on the last stage is not a move", () => {
    assert.equal(refusal(at({ stage: "Start" }), { type: "continue", gates: LAST }), "not-here", "Start is the last stage");
    const onward = (patch: Partial<LaunchGates>) => refusal(at({ stage: "Start" }), { type: "continue", gates: gates({ next: "Steps", ...patch }) });
    assert.equal(onward({}), undefined);
    assert.equal(onward({ optionsBlocked: true }), "blocked");
    assert.equal(onward({ checksBlocked: true }), "blocked");
  });

  it("start's common admission: busy, unreadable, a saved submission for another plan, and only on the last stage", () => {
    const prepared: string[] = [];
    assert.equal(refusal(at({ stage: "Start", activity: { kind: "planning", request: 1, for: FP } }), startEvent({}, "ok", prepared)), "busy");
    assert.equal(refusal(at({ stage: "Start", detached: [submitting()] }), startEvent({}, "ok", prepared)), "busy");
    assert.equal(refusal(at({ stage: "Start", recovery: { state: "unreadable", message: "bad" } }), startEvent({}, "ok", prepared)), "blocked");
    assert.equal(refusal(at({ stage: "Start", recovery: { state: "retained", command: command(PLAN_B) }, shown: shownA }), startEvent({}, "ok", prepared)), "blocked");
    assert.equal(refusal(at({ stage: "Start", recovery: { state: "retained", command: command(PLAN_A) } }), startEvent({}, "ok", prepared)), "blocked");
    assert.equal(refusal(at({ stage: "Input" }), startEvent({ next: "Start" }, "ok", prepared)), "not-here");
    assert.deepEqual(prepared, []);
    const named = moved(at({ stage: "Start", recovery: { state: "retained", command: command(PLAN_A) }, shown: shownA }), startEvent());
    assert.deepEqual(kinds(named), ["retain-and-submit"]);
  });

  it("start without a current plan requests one", () => {
    const result = moved(at({ stage: "Start", nextRequest: 9, problem: "old", shown: { ...shownA, for: OLD } }), startEvent());
    assert.deepEqual(result.next.activity, { kind: "planning", request: 9, for: FP });
    assert.equal(result.next.nextRequest, 10);
    assert.equal(result.next.problem, undefined);
    assert.deepEqual(result.effects, [{ kind: "request-plan", request: 9, planRequest: REQUEST }]);
  });

  it("start without a plan is blocked by step facts and by the input; missing references set the problem", () => {
    assert.equal(refusal(at({ stage: "Start" }), startEvent({ stepsBlocked: true })), "blocked");
    assert.equal(refusal(at({ stage: "Start" }), startEvent({ inputBlocked: true })), "blocked");
    assert.equal(refusal(at({ stage: "Start" }), startEvent({ checksBlocked: true })), "blocked", "a failed or unread check keeps Start off");
    assert.equal(refusal(at({ stage: "Start", shown: shownA }), startEvent({ checksBlocked: true })), "blocked", "a plan on screen does not bypass the checks");
    assert.deepEqual(kinds(moved(at({ stage: "Start" }), startEvent({ checksBlocked: false }))), ["request-plan"]);
    assert.equal(refusal(at({ stage: "Start", source: rerunReady() }), startEvent({ rerunInputBlocked: true })), "blocked");
    for (const blocked of ["inputBlocked", "stepsBlocked", "optionsBlocked"] as const)
      assert.equal(refusal(at({ stage: "Start", shown: shownA }), startEvent({ [blocked]: true })), "blocked", `a plan on screen does not bypass ${blocked}`);
    assert.equal(refusal(at({ stage: "Start", source: rerunReady(), shown: shownA }), startEvent({ rerunInputBlocked: true })), "blocked");
    const references = moved(at({ stage: "Start" }), startEvent({ referencesUnavailable: true }));
    assert.equal(references.next.problem, REFERENCES_UNAVAILABLE);
    assert.deepEqual(references.next.activity, { kind: "idle" });
    assert.deepEqual(references.effects, []);
  });
});

describe("heldFingerprint", () => {
  it("is the held command's own fingerprint until it settles; reads hold nothing", () => {
    const replanning = { kind: "replanning", request: 7, for: OLD, planRequest: REQUEST } as const;
    for (const held of [{ activity: submitting({ for: OLD }) }, { activity: replanning }, { detached: [submitting({ for: OLD })] }, { detached: [replanning] }]) assert.equal(heldFingerprint(at(held), FP), OLD);
    for (const free of [{}, { activity: { kind: "planning", request: 1, for: OLD } as const }, { activity: { kind: "checking-warnings", request: 1, for: OLD } as const }]) assert.equal(heldFingerprint(at(free), FP), FP);
  });
});

describe("visibleRunDialog", () => {
  it("drops a plan and an answer made for another fingerprint", () => {
    const sent = command(PLAN_A);
    const state = at({ shown: { ...shownA, for: OLD }, recovery: { state: "retained", command: sent, answer: { reply: ANSWER, for: OLD } } });
    const view = visibleRunDialog(state, FP);
    assert.equal(view.shown, undefined);
    assert.deepEqual(view.recovery, { state: "retained", command: sent });
    const current = at({ shown: shownA });
    assert.equal(visibleRunDialog(current, FP), current);
  });
});

describe("runDialogControls", () => {
  it("labels the primary button by stage and plan", () => {
    assert.equal(runDialogControls(at({ stage: "Input" }), gates({ next: "Start" }), FP).primary.label, "Next");
    assert.equal(runDialogControls(at({ stage: "Start" }), LAST, FP).primary.label, "Start run");
    assert.equal(runDialogControls(at({ stage: "Start" }), gates({ dryRun: true }), FP).primary.label, "Start dry run");
    assert.equal(runDialogControls(at({ stage: "Start" }), gates({ dryRun: false }), FP).primary.label, "Start live run");
    const two = { ...shownA, plan: plan(PLAN_A, { planned: [plan(PLAN_A).planned[0], { logicalKey: "entry:2", title: "Grace Hopper", matchKey: "eid:E2" }] }) };
    assert.equal(runDialogControls(at({ stage: "Start", shown: two }), LAST, FP).primary.label, "Start run");
    assert.equal(runDialogControls(at({ stage: "Start", shown: shownA, source: rerunReady() }), LAST, FP).primary.label, "Start run");
    const warned = at({ stage: "Start", source: rerunReady({ warning: WARNING, warningFor: FP }) });
    assert.equal(runDialogControls(warned, LAST, FP).primary.label, "Start run again");
    assert.equal(runDialogControls(warned, gates({ dryRun: false }), FP).primary.label, "Start live run again");
  });

  it("offers the primary exactly when its transition is admitted, whatever the gates and the state", () => {
    const every = {
      next: [null, "Start"], inputBlocked: [true], stepsBlocked: [true], optionsBlocked: [true], rerunInputBlocked: [true], checksBlocked: [true],
      modeBlocked: [false, true], referencesUnavailable: [true], omissionMismatch: [true], plannedCount: [0, 2], path: [["Input", "Start"]], dryRun: [true, false],
    } satisfies { [K in keyof Required<LaunchGates>]: readonly LaunchGates[K][] };
    const variants = Object.entries(every).flatMap(([key, values]) => values.map((value): LaunchGates => ({ ...LAST, [key]: value })));
    const shown = (extra: Record<string, unknown>) => ({ ...shownA, plan: plan(PLAN_A, extra) });
    const refusedEntry = shown({ refused: [{ entry: 2, code: "input-invalid", message: "Bad row." }] });
    const replanning = { kind: "replanning", request: 7, for: FP, planRequest: REQUEST } as const;
    const states: readonly Partial<RunDialogState>[] = [{}, { shown: shownA }, { shown: refusedEntry }, { shown: shown({ planned: [] }) },
      { activity: { kind: "planning", request: 1, for: FP } }, { activity: { kind: "checking-warnings", request: 1, for: FP } }, { activity: submitting() }, { activity: replanning },
      { detached: [submitting()] }, { detached: [replanning] }, { recovery: { state: "unreadable", message: "m" } }, { recovery: { state: "retained", command: command(PLAN_A) } },
      { recovery: { state: "retained", command: command(PLAN_B) }, shown: shownA }, { source: rerunReady() }, { source: rerunReady({ warning: WARNING }) }, { source: rerunReady({ warning: WARNING, warningFor: FP }) },
      { source: { kind: "rerun", request: RERUN, load: { state: "loading", request: 1 } } }, { source: { kind: "rerun", request: RERUN, load: { state: "failed", message: "m", retryable: true } } }];
    let admitted = 0, refused = 0;
    const cases = variants.flatMap(gate => (["Input", "Steps", "Start"] as const).flatMap(stage => states.map(patch => ({ gate, stage, patch }))));
    for (const { gate, stage, patch } of cases) {
      const state = at({ stage, ...patch });
      const controls = runDialogControls(state, gate, FP);
      const step = runDialogTransition(state, controls.primary.event({ gates: gate, authority: { state: "ok" }, planRequest: () => REQUEST, prepare: () => command(PLAN_A) }), FP);
      assert.equal(controls.primary.enabled, !("refused" in step), JSON.stringify({ gate, stage, patch }));
      if (stage === "Start" && gate.next === null && gate.modeBlocked) assert.equal(controls.primary.enabled, false, "an unavailable mode stops Start");
      if (patch.shown === refusedEntry && gate.next === null) assert.equal(controls.primary.enabled, false, "a refused entry stops the start");
      if (controls.primary.enabled) admitted += 1; else refused += 1;
    }
    assert.ok(admitted > 50 && refused > 50, `both outcomes are covered: ${String(admitted)} and ${String(refused)}`);
  });

  it("shares the button with the transition's admission", () => {
    const busy = runDialogControls(at({ stage: "Start", activity: { kind: "planning", request: 1, for: FP } }), LAST, FP);
    assert.equal(busy.primary.enabled, false);
    assert.equal(busy.primary.loading, true);
    const ready = runDialogControls(at({ stage: "Start" }), LAST, FP);
    assert.equal(ready.primary.enabled, true);
    const input = { gates: LAST, authority: { state: "ok" }, planRequest: () => REQUEST, prepare: () => command(PLAN_A) } as const;
    assert.equal(ready.primary.event(input).type, "start");
    assert.equal(runDialogControls(at({ stage: "Input" }), gates({ next: "Start", inputBlocked: true }), FP).primary.enabled, false);
  });
});

describe("useRunDialogMachine", () => {
  it("Start plans, starts the clean plan after it renders, and closes when it lands", async () => {
    const calls: string[] = [];
    const sent = command(PLAN_A);
    const outcome: CommandOutcome = { kind: "confirmed", commandId: sent.commandId, readback: {},
      reply: applied(sent.commandId) };
    let send: ((event: RunDialogEvent) => RunDialogStep) | undefined;
    let seen: RunDialogState | undefined;
    function Probe() {
      const [stage, setStage] = useState<RunStartStage>("Start");
      const effects: RunDialogEffects = {
        loadSource: () => Promise.reject(new Error("unused")), restoreSource: () => {},
        requestPlan: request => { calls.push(`plan ${String(request.dryRun)}`); return Promise.resolve(plan(PLAN_A)); },
        checkWarnings: () => Promise.reject(new Error("unused")),
        checkStart: () => Promise.reject(new Error("unused")),
        recovered: () => { throw new Error("unexpected recovery"); },
        retain: retained => { calls.push(`retain ${retained.target.startPlanId}`); return undefined; },
        submit: () => { calls.push("submit"); return Promise.resolve(outcome); },
        dismissRecovery: () => calls.push("dismiss"), feedback: settled => calls.push(`feedback ${settled.kind}`),
        applied: (workflowId, count) => calls.push(`applied ${workflowId} ${String(count)}`),
        closeDialog: () => calls.push("close"), refusalToast: () => calls.push("toast"),
        autoStart: () => { const result = send?.(startEvent()); calls.push(`auto-start ${result !== undefined && "refused" in result ? result.refused : "sent"}`); },
      };
      const machine = useRunDialogMachine({ stage, setStage, fingerprint: FP, effects });
      send = machine.send;
      seen = machine.state;
      return null;
    }
    const host = document.createElement("div");
    const root = createRoot(host);
    try {
      await act(async () => { root.render(createElement(Probe)); });
      await act(async () => { send?.(startEvent()); });
      await act(async () => { await Promise.resolve(); });
      assert.deepEqual(calls, ["plan false", "retain " + PLAN_A, "submit", "auto-start sent", "dismiss", "feedback confirmed", `applied ${WORKFLOW} 1`, "close"]);
      assert.equal(seen?.stage, "Input");
      assert.deepEqual(seen?.recovery, { state: "none" });
    } finally {
      await act(async () => { root.unmount(); });
    }
  });
});
