import assert from "node:assert/strict";
import { afterEach, describe, it } from "vitest";
import { createCurrentStepWorld, type CurrentStepRun } from "../../../support/helpers/backend/current-step-world.js";
import { traceOf, uuidOf } from "../../../support/helpers/backend/dashboard-harness.js";

const { serve, cleanup } = createCurrentStepWorld();
afterEach(cleanup);

type Case = Readonly<{ name: string; run: CurrentStepRun; stages: Readonly<Record<string, string>>; active: readonly string[] }>;

const APPROVED = ["approval", "done"] as const;
const REFERENCE_COMPARED = ["reference-fields-approval", "done"] as const;
const COMPARED = ["comparison", "done"] as const;
const ANSWER_EVENT_LOST = ["identity-approval", "review-answer-event-lost"] as const;
const REVIEW_OPEN = ["identity-approval", "review-open"] as const;
const FILING = { visits: [APPROVED, ["file-termination"]], currentNodeId: "file-termination" } as const;

const CASES: readonly Case[] = [
  { name: "a finished review beside the filing step", run: FILING,
    stages: { "ucpath-transaction": "active" }, active: ["file-termination"] },
  { name: "the same run while it is stopping", run: { ...FILING, cancelRequested: true },
    stages: { "ucpath-transaction": "active" }, active: ["file-termination"] },
  { name: "an earlier stage with only part of its record", run: { visits: [["file-termination", "done"], ["finalize-kuali"]], currentNodeId: "finalize-kuali" },
    stages: { "kuali-finalization": "active" }, active: ["finalize-kuali"] },
  { name: "a next step that has not logged its start", run: { visits: [APPROVED], currentNodeId: "file-termination" },
    stages: { "ucpath-transaction": "active" }, active: [] },
  { name: "a lost end in an earlier stage", run: { visits: [["approval"], ["file-termination"]], currentNodeId: "file-termination" },
    stages: { "ucpath-transaction": "active" }, active: ["file-termination"] },
  { name: "a lost end in the same stage", run: { visits: [["pending-set"], ["clear-pending"]], currentNodeId: "clear-pending" },
    stages: { "pending-termination": "active" }, active: ["clear-pending"] },
  { name: "a lost end while an earlier stage waits for its child", run: { visits: [["pending-set"]], wait: { nodeId: "comparison", state: "running" } },
    stages: { "identity-review": "active" }, active: [] },
  { name: "a step that moves the run back to an earlier stage", run: { visits: [APPROVED, ["pending-set", "done"], ["comparison"]], currentNodeId: "comparison" },
    stages: { "identity-review": "active" }, active: ["comparison"] },
  { name: "finished stages before the current one", run: { visits: [["pending-set", "done"], ["clear-pending", "done"], ["file-termination"]], currentNodeId: "file-termination" },
    stages: { "pending-termination": "done", "ucpath-transaction": "active" }, active: ["file-termination"] },
  { name: "a run without a recorded position", run: { visits: FILING.visits },
    stages: { "ucpath-transaction": "active" }, active: ["file-termination"] },
  { name: "a lost end in a run without a recorded position", run: { visits: [["approval"], ["file-termination"]] },
    stages: { "ucpath-transaction": "active" }, active: ["file-termination"] },
  { name: "a lost answer event before the current step", run: { visits: [ANSWER_EVENT_LOST, ["file-termination"]], currentNodeId: "file-termination" },
    stages: { "ucpath-transaction": "active" }, active: ["file-termination"] },
  { name: "a lost answer event on the latest record of a run without a recorded position", run: { visits: [COMPARED, ANSWER_EVENT_LOST] },
    stages: { "identity-review": "active" }, active: [] },
  { name: "a lost answer event in a finished run", run: { visits: [COMPARED, ANSWER_EVENT_LOST, APPROVED, REFERENCE_COMPARED], ended: "done" },
    stages: { "identity-review": "done" }, active: [] },
  { name: "a finished run whose reference comparison was not recorded", run: { visits: [COMPARED, ANSWER_EVENT_LOST, APPROVED], ended: "done" },
    stages: {}, active: [] },
  { name: "a review the run is parked at", run: { visits: [COMPARED, REVIEW_OPEN], parkedAt: "identity-approval" },
    stages: { "identity-review": "blocked" }, active: [] },
  { name: "a review the run is parked at again after an earlier answer", run: { visits: [COMPARED, ANSWER_EVENT_LOST, REVIEW_OPEN], parkedAt: "identity-approval" },
    stages: { "identity-review": "blocked" }, active: [] },
  { name: "the stored step of a second attempt after a first attempt with an open review and a later failure",
    run: { firstAttempt: [REVIEW_OPEN, ["pending-set", "failed"]], visits: [["file-termination"]], currentNodeId: "file-termination" },
    stages: { "ucpath-transaction": "active" }, active: ["file-termination"] },
];

describe("the current step in Queue and Run Detail", () => {
  it.each(CASES)("agrees for $name", async ({ run, stages, active }) => {
    const { detail, row } = await serve(run);
    const steps = detail.timeline.steps ?? [];
    const started = (all: readonly (readonly [string, string])[]) => Object.fromEntries(all.filter(([, state]) => state !== "pending"));
    assert.deepEqual(started(steps.map(step => [String(step.key), step.state])), stages);
    assert.deepEqual(started((row?.pipeline ?? []).map(step => [step.id, step.state])), stages);
    assert.deepEqual(steps.flatMap(step => step.members.filter(member => member.state === "active").map(member => member.nodeId)), active);
  });

  it("keeps the stored answer of a review whose answer event was lost", async () => {
    const { detail } = await serve({ visits: [ANSWER_EVENT_LOST, ["file-termination"]], currentNodeId: "file-termination" });
    const review = detail.timeline.steps?.find(step => step.key === "identity-review");
    assert.equal(review?.members.find(member => member.nodeId === "identity-approval")?.state, "done");
  });

  it("keeps a retry on a distinct run identity at its own attempt", async () => {
    const { detail, row } = await serve({ firstAttempt: [REVIEW_OPEN, ["pending-set", "failed"]],
      visits: [["file-termination"]], currentNodeId: "file-termination" });
    assert.equal(detail.header.attempt, 2);
    assert.equal(detail.header.retryOf, uuidOf(1));
    assert.equal(detail.header.runId, uuidOf(2));
    assert.equal(detail.header.traceId, traceOf(2));
    assert.equal(row?.runId, uuidOf(2));
    assert.deepEqual(detail.timeline.steps?.filter(step => step.state !== "pending").map(step => [step.key, step.state]),
      [["ucpath-transaction", "active"]]);
  });

  it("keeps a review waiting in Run Detail when it opened again after its stored answer", async () => {
    const { detail } = await serve({ visits: [COMPARED, ANSWER_EVENT_LOST, REVIEW_OPEN] });
    const review = detail.timeline.steps?.find(step => step.key === "identity-review");
    assert.equal(review?.state, "blocked");
    assert.deepEqual(review?.members.map(member => [member.nodeId, member.state]),
      [["comparison", "done"], ["identity-approval", "blocked"], ["approval", "pending"], ["reference-fields-approval", "pending"]]);
  });

  it("marks the last recorded step of a cancelled run, not an earlier lost end", async () => {
    const { detail } = await serve({ visits: [["approval"], ["file-termination"]], currentNodeId: "file-termination", ended: "cancelled" });
    assert.deepEqual(detail.timeline.steps?.filter(step => step.state === "cancelled").map(step => step.key), ["ucpath-transaction"]);
  });

  it("keeps the finished part of a stage the run has left", async () => {
    const { detail } = await serve(FILING);
    const review = detail.timeline.steps?.find(step => step.key === "identity-review");
    assert.equal(review?.state, "pending");
    assert.equal(review?.members.find(member => member.nodeId === "approval")?.state, "done");
    assert.equal(review?.members.find(member => member.nodeId === "comparison")?.state, "pending");
  });
});
