import assert from "node:assert/strict";
import { join } from "node:path";
import { it } from "vitest";
import { createTimelineEmitter } from "../../../../src/backend/storage/events/timeline-emitter.js";
import { doctorAuthorityStorage } from "../../../../src/backend/storage/sqlite/storage-doctor.js";
import { NOW } from "../../../support/fixtures/phase1c-contract-fixtures.js";
import { bindFixtureLogFiles } from "../../../support/helpers/storage/captured-logs.js";
import { AFTER_NOW, CLOCK, admissionFor, backupDirectory,
  emitQueuedSpan, fixtureFor, openDatabase, seedTerminalAuthority, testRoot } from "./storage-recovery-fixtures.js";

it.each([
  { name: "the matching failed task end", variant: "historical", expected: "reconciled" },
  { name: "a successful task end", variant: "success", expected: "degraded" },
  { name: "a task end without its start", variant: "missing-start", expected: "degraded" },
  { name: "a failed task from another claim", variant: "wrong-claim", expected: "degraded" },
  { name: "a failed task from another process", variant: "wrong-pid", expected: "degraded" },
  { name: "a failed task that predates its start", variant: "early-timestamp", expected: "degraded" },
  { name: "a nested task path", variant: "nested-path", expected: "degraded" },
  { name: "a task path with an invalid node ID", variant: "invalid-node", expected: "degraded" },
] as const)("checks a historical failed run end followed by $name", async ({ variant, expected }) => {
  const root = await testRoot();
  const authorityPath = join(root, "state.db");
  const database = openDatabase(authorityPath);
  const { failure, result, failureAuthorization } = seedTerminalAuthority(database);
  const failed = database.authority.runs.get(failure.runId);
  const done = database.authority.runs.get(result.runId);
  assert.ok(failed && done);
  emitQueuedSpan(root, failed);
  emitQueuedSpan(root, done);
  using _logs = bindFixtureLogFiles(database, fixtureFor(root));

  const { runId, attempt, traceId, workflow } = failed.envelope;
  const identity = { workflow, runId, attempt, traceId };
  const writer = (pid: number) => createTimelineEmitter({ repository: database.authority.timelineEvents, clock: CLOCK, pid });
  const node = variant === "nested-path" ? "outer/inner" : variant === "invalid-node" ? "not_a_node" : "crm-dates";
  const taskPath = `${traceId}/${node}#${variant === "wrong-claim" ? "2" : "1"}.1`;
  const taskStartedAt = variant === "early-timestamp" ? AFTER_NOW : NOW;
  writer(4242).emit({ ...identity, t: "span.started", kind: "task", ts: taskStartedAt, spanPath: taskPath,
    parentSpanPath: traceId, name: "CRM dates" });
  writer(4242).emit({ ...identity, t: "span.ended", kind: "run", ts: AFTER_NOW, spanPath: traceId,
    ...failureAuthorization.claim, outcome: "failed", failureId: failure.failureId });
  const outcome = variant === "success" ? "done" : "failed";
  writer(variant === "wrong-pid" ? 4343 : 4242).emit({ ...identity, t: "span.ended", kind: "task", ts: NOW, outcome,
    spanPath: variant === "missing-start" ? `${traceId}/other-task#1.1` : taskPath, parentSpanPath: traceId,
    ...(outcome === "failed" ? { diagnosticSafetyVersion: 1,
      errorSummary: "task crm/read-onboarding-dates failed; inspect its structured failure record" } : {}),
  });
  const options = {
    stateRootTrustAnchor: root, stateRoot: root, authorityPath, backupDirectory: backupDirectory(root), busyTimeoutMs: 100,
  };
  const report = await doctorAuthorityStorage(admissionFor(root), options, CLOCK);
  assert.equal(report.spanAuthority.state, expected, JSON.stringify(report.spanAuthority));
  if (report.spanAuthority.state === "degraded") {
    const problem = report.spanAuthority.problems.find(problem => problem.state === "malformed" && problem.runId === runId);
    assert.ok(problem?.state === "malformed");
    assert.match(problem.summary, /appears after its terminal run span/u);
  }
  if (variant === "missing-start") {
    const readiness = await doctorAuthorityStorage(admissionFor(root), options, CLOCK, undefined, undefined, true);
    assert.equal(readiness.spanAuthority.state, "reconciled");
  }
});
