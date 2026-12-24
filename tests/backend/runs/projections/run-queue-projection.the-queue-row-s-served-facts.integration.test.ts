import { createRunQueueProjectionTestWorld } from "../../../support/helpers/backend/run-queue-projection-world.js";
import { IsoInstantSchema } from "../../../../src/rules/identity/ids.js";
import { ErrorCatalogCodeSchema } from "../../../../src/models/failures/error-catalog.js";
import { operatorFailureLabel } from "../../../../src/models/failures/failure-labels.js";
import { QueueSurfaceWireSchema } from "../../../../src/models/dashboard/projection.js";
import { READABLE_WORKFLOW_MODULES } from "../../../../src/backend/app/registries/workflow-bindings.js";
import { descriptorRuntimeNodes } from "../../../../src/workflow-kit/workflow.js";
import assert from "node:assert/strict";
import { afterEach, describe, it } from "vitest";
import { claimEventOf, DAY, failureRecordOf, instantOffsetOf, receiptWithWarningsOf, taskEventsOf, traceOf, uuidOf, type DashboardWorld } from "../../../support/helpers/backend/dashboard-harness.js";
import { CONFIG_SNAPSHOT } from "../../../support/fixtures/phase1c-contract-fixtures.js";
import { personLookupDescriptor, registeredDescriptors } from "../../../support/helpers/registered-workflows.js";

const {world, runRecordOf, queuedEventOf, seedWorld, cleanup } = createRunQueueProjectionTestWorld();


afterEach(cleanup);


describe("the queue row's served facts", () => {
  function seedFailed(w: DashboardWorld, seed = 4): void {
    queuedEventOf(w, { seed });
    claimEventOf(w, seed);
    taskEventsOf(w, seed, "searching", "failed");
    w.writer.emit({
      t: "span.ended", kind: "run", ts: w.clock.now().toISOString(), workflow: "person-lookup",
      runId: uuidOf(seed), attempt: 1, traceId: traceOf(seed), spanPath: traceOf(seed),
      outcome: "failed", failureId: uuidOf(seed + 9000),
    });
    w.authority.put(runRecordOf({
      seed,
      lifecycle: {
        state: "terminal", outcome: "failed",
        endedAt: "2026-08-03T17:12:00.000Z", failureId: uuidOf(seed + 9000),
      },
      version: 3,
    }));
  }

  function rowOf(w: DashboardWorld, seed: number) {
    const surface = w.projection.buildDashboardDayWire(DAY).queueSurfaces
      .find((row) => row.runId === uuidOf(seed));
    assert.ok(surface);
    return surface;
  }

  it("a failed row shows the unregistered-code sentence, not its raw summary", async () => {
    const w = await world();
    seedFailed(w);
    const failure = failureRecordOf({ seed: 4, code: "CRM_UNAVAILABLE" });
    w.authority.failures.set(String(failure.failureId), failure);

    assert.deepEqual(rowOf(w, 4).liveMessage, {
      state: "present",
      value: "Relay did not recognize this failure. Open the run in Logs.",
    });
    assert.notEqual(rowOf(w, 4).liveMessage, { state: "present", value: failure.summary });
  });

  it("a failed row carries the failure's short title or points to Logs", async () => {
    const w = await world();
    seedFailed(w, 4);
    seedFailed(w, 5);
    const named = failureRecordOf({ seed: 4, code: "EMPLOYEE_NOT_FOUND" });
    const unnamed = failureRecordOf({ seed: 5, code: "CRM_UNAVAILABLE" });
    w.authority.failures.set(String(named.failureId), named);
    w.authority.failures.set(String(unnamed.failureId), unnamed);
    assert.equal(rowOf(w, 4).cardLine, "Employee not found");
    assert.equal(rowOf(w, 4).liveMessage.state, "present");
    assert.equal(rowOf(w, 5).cardLine, "Open Logs for the cause");
  });

  it("a waiting row names what to do by the kind of question", async () => {
    const w = await world();
    const parkedAt = "2026-08-03T17:05:00.000Z";
    const gate = (gateId: string) => ({ state: "parked-gate", gateId, parkedAt, resumeAt: "cross-verify" });
    const waits = [
      { lifecycle: gate("approve-records"), line: "Check the record" },
      { lifecycle: gate("hire-review"), line: "Check the record" },
      { lifecycle: gate("identity-approval"), line: "Pick a person" },
      { lifecycle: gate("roster-choice"), line: "Pick a person" },
      { lifecycle: { state: "parked-write", writeIntentId: uuidOf(700), intentGeneration: 1, parkedAt, code: "unknown", message: "The save did not confirm." }, line: "Confirm the save" },
      { lifecycle: gate("worksheet-row-choice"), line: "Pick the rows" },
      { lifecycle: gate("document-row-choice"), line: "Pick the rows" },
      { lifecycle: gate("reference-field-review-document"), line: "Check the record" },
      { lifecycle: gate("some-other-question"), line: "Answer in Logs" },
      { lifecycle: { state: "queued" }, line: undefined },
    ];
    for (const [index, { lifecycle }] of waits.entries()) {
      queuedEventOf(w, { seed: index + 1 });
      w.authority.put(runRecordOf({ seed: index + 1, lifecycle, version: 2 }));
    }
    assert.deepEqual(waits.map((_wait, index) => rowOf(w, index + 1).cardLine), waits.map(({ line }) => line));
  });

  it("every failure and every registered question serves one short line", async () => {
    const w = await world();
    seedFailed(w);
    queuedEventOf(w, { seed: 1 });
    const served = (seed: number) => {
      const row = w.projection.queueSurface(uuidOf(seed));
      assert.ok(row);
      return QueueSurfaceWireSchema.parse(row).cardLine;
    };
    for (const code of ErrorCatalogCodeSchema.options) {
      const failure = failureRecordOf({ seed: 4, code });
      w.authority.failures.set(String(failure.failureId), failure);
      assert.equal(served(4), operatorFailureLabel(code) ?? "Open Logs for the cause", code);
    }
    const gates = READABLE_WORKFLOW_MODULES.flatMap(({ descriptor }) => descriptorRuntimeNodes(descriptor))
      .flatMap(node => node.kind === "gate" ? [String(node.id)] : []);
    assert.ok(gates.length > 0);
    for (const gateId of new Set(gates)) {
      w.authority.put(runRecordOf({ seed: 1, lifecycle: { state: "parked-gate", gateId, parkedAt: "2026-08-03T17:05:00.000Z", resumeAt: "cross-verify" }, version: 2 }));
      assert.match(served(1) ?? "", /^(Check the record|Pick a person|Pick the rows)$/u, gateId);
    }
  });

  it("a failure record authority does not hold is NAMED, never replaced by a guess", async () => {
    const w = await world();
    seedFailed(w);
    const { liveMessage } = rowOf(w, 4);
    assert.equal(liveMessage.state, "absent");
    assert.match(
      liveMessage.state === "absent" ? liveMessage.reason : "",
      new RegExp(`failure ${uuidOf(9004)}, which authority does not hold`),
    );
  });

  it("every non-failed row states WHY it carries no sentence rather than carrying one", async () => {
    const w = await world();
    seedWorld(w);
    const running = rowOf(w, 2);
    const done = rowOf(w, 3);
    assert.equal(running.liveMessage.state, "absent");
    assert.match(
      running.liveMessage.state === "absent" ? running.liveMessage.reason : "",
      /run is running/,
    );
    assert.equal(done.liveMessage.state, "absent");
    assert.match(
      done.liveMessage.state === "absent" ? done.liveMessage.reason : "",
      /only a failed run carries an error sentence/,
    );
  });

  it("`dryRun` comes off the run envelope and is served on every row", async () => {
    const w = await world();
    queuedEventOf(w, { seed: 1, dryRun: true });
    queuedEventOf(w, { seed: 2 });
    assert.equal(rowOf(w, 1).dryRun, true);
    assert.equal(rowOf(w, 2).dryRun, false);
  });

  it("only an awaiting row dates its gate, and the instant is the GATE's own", async () => {
    const w = await world();
    seedWorld(w);
    const record = w.authority.getRun(uuidOf(9));
    assert.ok(record);
    w.authority.put({ ...record, updatedAt: IsoInstantSchema.parse(instantOffsetOf(0, 1000)) });
    const gated = rowOf(w, 9);
    assert.equal(gated.status, "awaiting-approval");
    const openedAt = w.projection.runFold(uuidOf(9))?.openGates.at(-1)?.openedAt;
    assert.deepEqual(gated.gateOpenedAt, { state: "present", value: openedAt });
    assert.notEqual(gated.gateOpenedAt.state === "present" ? gated.gateOpenedAt.value : "", gated.updatedAt);
    for (const seed of [1, 2, 3, 4]) {
      assert.equal(rowOf(w, seed).gateOpenedAt.state, "absent");
    }
  });

  it("a parked-gate run whose gate span is missing falls back to authority's park instant", async () => {
    const w = await world();
    queuedEventOf(w, { seed: 1 });
    w.authority.put(runRecordOf({
      seed: 1,
      lifecycle: {
        state: "parked-gate", gateId: "approval",
        parkedAt: "2026-08-03T17:05:00.000Z", resumeAt: "cross-verify",
      },
      version: 2,
    }));
    assert.deepEqual(rowOf(w, 1).gateOpenedAt, { state: "present", value: "2026-08-03T17:05:00.000Z" });
  });

  it("the △ chip's count is the receipt's real warning set, titled by the first", async () => {
    const w = await world({ descriptors: registeredDescriptors });
    seedWorld(w);
    w.authority.put(runRecordOf({
      seed: 3, descriptor: personLookupDescriptor,
      lifecycle: { state: "terminal", outcome: "done", endedAt: "2026-08-03T17:10:00.000Z" }, version: 4,
    }));
    w.authority.receipts.set(uuidOf(3), receiptWithWarningsOf({
      seed: 3, descriptorFingerprint: personLookupDescriptor.contractFingerprint, configFingerprint: CONFIG_SNAPSHOT.fingerprint,
      summaries: ["CRM dates were replayed past their freshness limit", "the second warning"],
    }));
    assert.deepEqual(rowOf(w, 3).warnings, {
      state: "present",
      count: 2,
      first: "CRM dates were replayed past their freshness limit",
    });
  });
});
