import { expect, it } from "vitest";
import { waitingDecisions } from "../../../../src/dashboard/surfaces/run-detail/run-view-model.js";
import type { LogDecision } from "../../../../src/dashboard/surfaces/run-detail/logs/log-decision-model.js";
import { DecisionAnswerWireSchema } from "../../../../src/models/dashboard/run-decision.js";
import { RUN_DECISIONS } from "../../../support/fixtures/dashboard/run-panel-story-fixtures.js";

const answered = DecisionAnswerWireSchema.parse({ optionId: "approve-write", label: "File the termination",
  at: "2026-09-26T09:00:00.000Z", actor: { kind: "person", name: "Alex" } });
const review = RUN_DECISIONS["review-before-write"];

it.each<[string, LogDecision, boolean]>([
  ["a review with served answers", review, true],
  ["the same review after its answer", { ...review, answered }, false],
  ["a parked write whose answers are unavailable", { title: "Did it save?", state: "parked" }, true],
  ["an unresolved review", { title: "Review the row", state: "review" }, true],
  ["an unconfirmed answer", { title: "Did it save?", state: "unconfirmed" }, true],
  ["a recorded decision", { title: "Row saved", state: "recorded" }, false],
  ["a resolved decision", { title: "Row saved", state: "resolved" }, false],
  ["a failure with nothing to answer", { title: "Row refused", state: "failed" }, false],
  ["a pause the operator chose", RUN_DECISIONS.paused, false],
])("decides whether %s needs the Logs view", (_, decision, waits) => {
  const steps = [{ id: "step", title: "Save", time: "09:00", entries: [{ kind: "decision" as const, id: "entry", time: "09:00", decision }] }];
  expect(waitingDecisions(steps).map(({ stepId }) => stepId)).toEqual(waits ? ["step"] : []);
});
