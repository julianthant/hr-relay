import { describe, it } from "vitest";
import assert from "node:assert/strict";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { taskSpanPath } from "../../../../src/backend/logs/span-emitter.js";
import { executeClaimedRun } from "../../../../src/backend/runtime/execution/run-executor.js";
import { RunAbandonedError, type RunExecutionOutcome } from "../../../../src/backend/runtime/execution/run-execution-outcome.js";
import { runStatePresentation } from "../../../../src/backend/runs/projections/run-state-presentation.js";
import { lastRunOf } from "../../../../src/backend/runs/projections/worker-cards.js";
import { createArtifactSinkProjector } from "../../../../src/backend/storage/artifacts/artifact-sink-projector.js";
import { createContentAddressedArtifactWriter } from "../../../../src/backend/storage/artifacts/content-addressed-artifact-writer.js";
import { createXlsxRetentionSink } from "../../../../src/backend/storage/artifacts/xlsx-retention-sink.js";
import type { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import type { RunRecord } from "../../../../src/models/run/record.js";
import { RUN_ID } from "../../../support/fixtures/phase1f-run-fixtures.js";
import { NodeIdSchema } from "../../../../src/rules/identity/ids.js";
import { testRunService } from "../../../support/fixtures/run-lifecycle-fixtures.js";
import { claim, createRunExecutorFixture, fixtureContract, queuedRunFor } from "../../../support/helpers/backend/run-executor-fixture.js";

const { harnessFor, invocations, projectingDescriptor } = createRunExecutorFixture();
const SIGNAL = new AbortController().signal;

type SettlementObservation = { inside: readonly string[]; visibleFromReader: boolean };

function assertReplaySettlement({
  replay, outcome, settled, settlementObservations, database, rejection,
}: {
  replay: "done" | "failed" | "paused";
  outcome: RunExecutionOutcome;
  settled: RunRecord;
  settlementObservations: readonly SettlementObservation[];
  database: AuthorityDatabase;
  rejection: string;
}) {
  if (replay === "done") {
    assert.deepEqual(outcome, { state: "done", runId: RUN_ID });
    assert.deepEqual(settlementObservations, []);
  } else if (replay === "failed") {
    assert.equal(outcome.state, "failed");
    assert.ok(settled.lifecycle.state === "terminal" && settled.lifecycle.outcome === "failed");
    assert.equal(database.authority.failures.get(outcome.failureId)?.summary, rejection);
    assert.deepEqual(settlementObservations, [{ inside: ["failed"], visibleFromReader: false }]);
  } else {
    assert.deepEqual(outcome, { state: "abandoned", runId: RUN_ID, reason: "paused" });
    assert.equal(settled.pause?.state, "paused");
    assert.deepEqual(settlementObservations, [{ inside: ["cancelled"], visibleFromReader: false }]);
  }
}

describe("executor step omission", () => {
  it.each([
    { point: "before", replay: "done" },
    { point: "after", replay: "done" },
    { point: "before", replay: "failed" },
    { point: "before", replay: "paused" },
  ] as const)("settles artifact replay as $replay after worker loss $point the final acknowledgement", async ({ point, replay }) => {
    invocations.length = 0;
    const harness = await harnessFor(projectingDescriptor);
    const { database, clock, path, profile, stateRoot } = harness.authority;
    const artifacts = createContentAddressedArtifactWriter({ admission: profile.admission });
    await artifacts.ready;
    const sink = createXlsxRetentionSink({ workbookPath: join(stateRoot, "retention.xlsx"), artifacts });
    const rejection = "injected artifact sink rejection";
    const projector = createArtifactSinkProjector({ authority: database.authority, clock,
      withAuthorityTransaction: work => database.withAuthorityTransaction(work), lockDir: join(stateRoot, "sink-locks"),
      sinks: { "xlsx-retention": replay === "done" ? sink : { ...sink, async project() {
        if (replay === "paused") {
          const current = database.authority.runs.get(RUN_ID); assert.ok(current);
          assert.equal(testRunService(database, clock).pause({
            commandId: "eeeeeeee-0000-4000-8000-000000000000", runId: RUN_ID, expectedVersion: current.version,
          }).state, "applied");
        }
        throw new Error(rejection);
      } } } });
    database.authority.runs.enqueue(queuedRunFor(projectingDescriptor));
    const first = claim(database, projectingDescriptor);
    const deps = { ...harness.deps, artifactProjector: projector };
    const lost = await executeClaimedRun({ ...deps, artifactProjector: { async projectOutbox(...args) {
      if (point === "after") await projector.projectOutbox(...args);
      throw new RunAbandonedError("worker lost during blocking artifact projection");
    } } }, { ...first, signal: SIGNAL });
    assert.equal(lost.state, "abandoned");
    const outbox = () => database.authority.generatedArtifacts.get("sink:xlsx-retention")?.updates.map(({ record }) => record.state);
    assert.deepEqual(outbox(), [point === "after" ? "projected" : "pending"]);
    const held = database.authority.runs.get(RUN_ID); assert.ok(held);
    const workerStep = (run: RunRecord) => {
      const { steps } = runStatePresentation(run, database.authority.runStateFacts);
      const last = lastRunOf({ claim: { runId: RUN_ID, attempt: run.envelope.attempt }, run, steps, taskIdOf: () => fixtureContract.id });
      assert.ok(last.state === "present");
      return last.step;
    };
    assert.equal(workerStep(held)?.nodeId, "read");
    assert.equal(workerStep(held)?.state, point === "after" ? "done" : "open");
    assert.equal(deps.lifecycle.requeue({ commandId: "dddddddd-0000-4000-8000-000000000000", runId: RUN_ID,
      expectedVersion: held.version, claim: first.claim, cause: "recovery" }).state, "applied");
    const reclaimed = claim(database, projectingDescriptor);
    assert.ok(reclaimed.claim.claimGeneration > first.claim.claimGeneration);
    const execution = taskSpanPath(first.run.envelope.traceId, NodeIdSchema.parse("read"), 1, first.claim.claimGeneration);
    const finishes = () => database.authority.runStateFacts.list(RUN_ID).flatMap(({ fact }) =>
      fact.kind === "step-finished" && fact.execution === execution ? [fact.outcome] : []);
    const settlementObservations: SettlementObservation[] = [];
    const observeSettlement = () => {
      const reader = new DatabaseSync(path, { readOnly: true });
      try {
        const visible = reader.prepare(`SELECT 1 FROM run_state_facts WHERE run_id = ? AND kind = 'step-finished'
          AND json_extract(payload_json, '$.execution') = ?`).get(RUN_ID, execution);
        settlementObservations.push({ inside: finishes(), visibleFromReader: visible !== undefined });
      } finally { reader.close(); }
    };
    const outcome = await executeClaimedRun({ ...deps, lifecycle: {
      ...deps.lifecycle,
      terminalize(...args) {
        const settled = deps.lifecycle.terminalize(...args);
        if (replay === "failed") observeSettlement();
        return settled;
      },
      acknowledgePause(...args) {
        const settled = deps.lifecycle.acknowledgePause(...args);
        observeSettlement();
        return settled;
      },
    } }, { ...reclaimed, signal: SIGNAL });
    const settled = database.authority.runs.get(RUN_ID); assert.ok(settled);
    assertReplaySettlement({ replay, outcome, settled, settlementObservations, database, rejection });
    assert.deepEqual(finishes(), [replay === "paused" ? "cancelled" : replay]);
    assert.equal(workerStep(settled)?.state, replay === "done" ? "done" : "failed");
    assert.deepEqual(outbox(), [replay === "done" ? "projected" : "pending"]);
    assert.deepEqual(invocations, replay === "done" ? ["observed", "observed!"] : ["observed"]);
  });
});
