import assert from "node:assert/strict";
import { afterEach, describe, it } from "vitest";
import { createCurrentStepWorld, type CurrentStepRun } from "../../../support/helpers/backend/current-step-world.js";

const { serve, cleanup } = createCurrentStepWorld();
afterEach(cleanup);

type Case = Readonly<{ name: string; run: CurrentStepRun; stages: Readonly<Record<string, string>>; active: readonly string[] }>;

const APPROVED = ["approval", "done"] as const;
const FILING = { visits: [APPROVED, ["file-termination"]], currentNodeId: "file-termination" } as const;

const CASES: readonly Case[] = [
  { name: "a replayed review beside the filing step", run: FILING,
    stages: { "ucpath-transaction": "active" }, active: ["file-termination"] },
  { name: "the same run while it is stopping", run: { ...FILING, cancelRequested: true },
    stages: { "ucpath-transaction": "active" }, active: ["file-termination"] },
  { name: "a dry run whose receipt never started", run: { visits: [["file-termination", "done"], ["finalize-kuali"]], currentNodeId: "finalize-kuali" },
    stages: { "kuali-finalization": "active" }, active: ["finalize-kuali"] },
  { name: "a next step that has not logged its start", run: { visits: [APPROVED], currentNodeId: "file-termination" },
    stages: { "ucpath-transaction": "active" }, active: [] },
  { name: "a lost end in an earlier stage", run: { visits: [["approval"], ["file-termination"]], currentNodeId: "file-termination" },
    stages: { "ucpath-transaction": "active" }, active: ["file-termination"] },
  { name: "a lost end in the same stage", run: { visits: [["pending-set"], ["clear-pending"]], currentNodeId: "clear-pending" },
    stages: { "pending-termination": "active" }, active: ["clear-pending"] },
  { name: "a lost end while an earlier stage waits for its child", run: { visits: [["pending-set"]], wait: { nodeId: "comparison", state: "running" } },
    stages: { "identity-review": "active" }, active: [] },
  { name: "a repeated visit that moves the run back", run: { visits: [APPROVED, ["pending-set", "done"], ["comparison"]], currentNodeId: "comparison" },
    stages: { "identity-review": "active" }, active: ["comparison"] },
  { name: "finished stages before the current one", run: { visits: [["pending-set", "done"], ["clear-pending", "done"], ["file-termination"]], currentNodeId: "file-termination" },
    stages: { "pending-termination": "done", "ucpath-transaction": "active" }, active: ["file-termination"] },
  { name: "a run without a recorded position", run: { visits: FILING.visits },
    stages: { "ucpath-transaction": "active" }, active: ["file-termination"] },
  { name: "a lost end in a run without a recorded position", run: { visits: [["approval"], ["file-termination"]] },
    stages: { "ucpath-transaction": "active" }, active: ["file-termination"] },
  { name: "an answered review whose answer event was lost", run: { visits: [["approval", "review-answer-event-lost"], ["file-termination"]], currentNodeId: "file-termination" },
    stages: { "ucpath-transaction": "active" }, active: ["file-termination"] },
  { name: "a review left open by the first attempt", run: { firstAttempt: [["approval", "review-open"], ["pending-set", "failed"]], visits: [["file-termination"]], currentNodeId: "file-termination" },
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
    const { detail } = await serve({ visits: [["approval", "review-answer-event-lost"], ["file-termination"]], currentNodeId: "file-termination" });
    const review = detail.timeline.steps?.find(step => step.key === "identity-review");
    assert.equal(review?.members.find(member => member.nodeId === "approval")?.state, "done");
  });

  it("marks the last recorded step of a cancelled run, not an earlier lost end", async () => {
    const { detail } = await serve({ visits: [["approval"], ["file-termination"]], currentNodeId: "file-termination", cancelled: true });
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
