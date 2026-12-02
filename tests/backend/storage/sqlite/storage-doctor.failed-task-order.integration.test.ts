import assert from "node:assert/strict";
import { join } from "node:path";
import { it } from "vitest";
import { createTimelineEmitter } from "../../../../src/backend/storage/events/timeline-emitter.js";
import { doctorAuthorityStorage } from "../../../../src/backend/storage/sqlite/storage-doctor.js";
import { NOW } from "../../../support/fixtures/phase1c-contract-fixtures.js";
import { AFTER_NOW, CLOCK, admissionFor, backupDirectory,
  emitQueuedSpan, openDatabase, seedTerminalAuthority, testRoot } from "./storage-recovery-fixtures.js";

it.each([
  { name: "the matching failed task end", outcome: "failed", matching: true, expected: "reconciled" },
  { name: "a successful task end", outcome: "done", matching: true, expected: "degraded" },
  { name: "a task end without its start", outcome: "failed", matching: false, expected: "degraded" },
] as const)("checks a historical failed run end followed by $name", async ({ outcome, matching, expected }) => {
  const root = await testRoot();
  const authorityPath = join(root, "state.db");
  const database = openDatabase(authorityPath);
  const { failure, result, failureAuthorization } = seedTerminalAuthority(database);
  const failed = database.authority.runs.get(failure.runId);
  const done = database.authority.runs.get(result.runId);
  assert.ok(failed && done);
  emitQueuedSpan(root, failed);
  emitQueuedSpan(root, done);

  const { runId, attempt, traceId, workflow } = failed.envelope;
  const identity = { workflow, runId, attempt, traceId };
  const writer = createTimelineEmitter({ repository: database.authority.timelineEvents, clock: CLOCK, pid: 4242 });
  const taskPath = `${traceId}/crm-dates#1.1`;
  writer.emit({ ...identity, t: "span.started", kind: "task", ts: NOW, spanPath: taskPath,
    parentSpanPath: traceId, name: "CRM dates" });
  writer.emit({ ...identity, t: "span.ended", kind: "run", ts: AFTER_NOW, spanPath: traceId,
    ...failureAuthorization.claim, outcome: "failed", failureId: failure.failureId });
  writer.emit({ ...identity, t: "span.ended", kind: "task", ts: NOW, outcome,
    spanPath: matching ? taskPath : `${traceId}/other-task#1.1`, parentSpanPath: traceId,
    ...(outcome === "failed" ? { diagnosticSafetyVersion: 1,
      errorSummary: "task crm/read-onboarding-dates failed; inspect its structured failure record" } : {}),
  });
  const report = await doctorAuthorityStorage(admissionFor(root), {
    stateRootTrustAnchor: root, stateRoot: root, authorityPath, backupDirectory: backupDirectory(root), busyTimeoutMs: 100,
  }, CLOCK);
  assert.equal(report.spanAuthority.state, expected, JSON.stringify(report.spanAuthority));
  if (report.spanAuthority.state === "degraded") {
    const problem = report.spanAuthority.problems.find(problem => problem.state === "malformed" && problem.runId === runId);
    assert.ok(problem?.state === "malformed");
    assert.match(problem.summary, /appears after its terminal run span/u);
  }
});
