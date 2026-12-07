import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { afterAll, afterEach, beforeEach } from "vitest";
import { EmergencyContactResultSchema, EmergencyContactMemberResultSchema } from "../../../src/models/workflows/emergency-contact/result.js";
import { EmergencyContactMemberInputSchema } from "../../../src/models/workflows/emergency-contact-member/input.js";
import { canonicalJsonStringify } from "../../../src/rules/validation/canonical-json.js";
import { delegationEvidenceOutput, deriveRunResultDigest, deriveTerminalDependencyDigest } from "../../../src/models/run/result.js";
import { createEmergencyContactRetryWorld } from "../../support/helpers/backend/emergency-contact-retry-world.js";

type World = ReturnType<typeof createEmergencyContactRetryWorld>;
export type Fixture = Awaited<ReturnType<World["fixture"]>>;
type RetryOptions = Parameters<World["prepareTemplate"]>[0];

export function bindMemberRetryFixture() {
  const world = createEmergencyContactRetryWorld();
  let executionStarted: number | undefined;
  afterEach(async () => {
    if (executionStarted !== undefined) console.info("EC member Retry execution", Math.round(performance.now() - executionStarted));
    executionStarted = undefined;
    await world.cleanup();
  });
  afterAll(world.releaseTemplates);
  let fixture: Fixture;
  beforeEach<{ retryOptions?: RetryOptions }>(async ({ retryOptions }) => {
    const options = retryOptions ?? {};
    const started = performance.now();
    const template = await world.prepareTemplate(options);
    const reopenStarted = performance.now();
    fixture = await world.reopenTemplate(template, options);
    console.info("EC member Retry fixture", { captureMs: Math.round(reopenStarted - started), reopenMs: Math.round(performance.now() - reopenStarted) });
    executionStarted = performance.now();
  });
  return () => fixture;
}

export const signal = () => new AbortController().signal;

export function failed(f: Fixture) {
  const run = f.children().find(child => child.lifecycle.state === "terminal" && child.lifecycle.outcome === "failed"
    && !f.children().some(replacement => replacement.envelope.retryOf === child.envelope.runId));
  assert.ok(run); return run;
}

export function originalBytes(f: Fixture, runId = f.parentRun.envelope.runId) {
  const database = new DatabaseSync(f.path, { readOnly: true });
  try {
    return { results: database.prepare("SELECT id,payload_json,terminal_run_json FROM run_results WHERE run_id=? ORDER BY settlement_version").all(runId),
      receipts: database.prepare("SELECT id,settlement_version,payload_json FROM run_receipts WHERE run_id=? ORDER BY id").all(runId) };
  } finally { database.close(); }
}

function ocrBytes(f: Fixture) {
  const runs = [f.run, ...f.database.authority.runs.listChildren(f.run.envelope.runId)];
  return runs.map(run => canonicalJsonStringify(f.database.authority.runs.get(run.envelope.runId)));
}

export async function replaceAndResume(f: Fixture, resumeDelayMs = 0) {
  const ocrBefore = ocrBytes(f), readsBefore = f.pageReads.length;
  const replacement = await replaceAndResumeMember(f, resumeDelayMs);
  assert.equal(f.pageReads.length, readsBefore);
  assert.deepEqual(ocrBytes(f), ocrBefore);
  return replacement;
}

async function replaceAndResumeMember(f: Fixture, resumeDelayMs: number) {
  const previous = failed(f), command = f.runCommand("retry", previous);
  const previousHold = f.current().pause;
  const applied = f.canonical.kernel.execute(command); assert.equal(applied.state, "applied", JSON.stringify(applied));
  if (previousHold !== undefined) assert.deepEqual(f.current().pause, previousHold);
  assert.deepEqual(f.canonical.kernel.execute(command), { ...applied, state: "already-applied" });
  const replacement = f.children().find(child => child.envelope.retryOf === previous.envelope.runId); assert.ok(replacement);
  const completed = await f.canonical.step(f.parentRun, signal());
  assert.equal(completed.run.envelope.runId, replacement.envelope.runId);
  assert.ok(completed.outcome.state === "done" || completed.outcome.state === "failed");
  assert.equal(f.current().pause?.state, "paused");
  const envelope = canonicalJsonStringify(f.current().envelope);
  f.clock.advanceWall(resumeDelayMs);
  const resume = f.runCommand("resume", f.current());
  const resumed = f.canonical.kernel.execute(resume); assert.equal(resumed.state, "applied", JSON.stringify(resumed));
  assert.equal(canonicalJsonStringify(f.current().envelope), envelope);
  assert.deepEqual(f.canonical.kernel.execute(resume), { ...resumed, state: "already-applied" });
  assert.equal(f.database.authority.dependencies.readiness(f.parentRun.envelope.runId, "join").state, "ready");
  return replacement;
}

export function assertAccounting(f: Fixture, expectedIds: readonly string[], previousGeneration: number) {
  const parent = f.current(); assert.ok(parent.completion?.kind === "done");
  const result = f.database.authority.runResults.get(parent.envelope.runId); assert.ok(result);
  const accounting = f.database.authority.runCheckpoints.listByAttempt(parent.envelope.workflow, parent.envelope.itemId,
    "read-result", parent.envelope.attempt).filter(row => row.runId === parent.envelope.runId).at(-1); assert.ok(accounting);
  assert.equal(accounting.claimGeneration, parent.claimGeneration);
  assert.ok(accounting.claimGeneration > previousGeneration);
  const output = EmergencyContactResultSchema.parse(accounting.output.value);
  assert.deepEqual(output.members.map(member => member.runId), expectedIds);
  assert.deepEqual(EmergencyContactResultSchema.parse(result.result.value), output);
  const dependency = result.dependencies.find(entry => entry.state === "resolved" && entry.nodeId === "read-result");
  assert.ok(dependency?.state === "resolved");
  assert.equal(dependency.checkpoint.claimGeneration, accounting.claimGeneration);
  assert.equal(result.dependencyDigest, deriveTerminalDependencyDigest(result.dependencies));
  const firstChild = f.children()[0]; assert.ok(firstChild);
  const expected = { approval: EmergencyContactMemberInputSchema.parse(firstChild.input.parsed.value).approval,
    members: delegationEvidenceOutput(f.database.authority.dependencies.evidence(parent.envelope.runId, "members"), EmergencyContactMemberResultSchema) };
  assert.deepEqual(output, expected);
  assert.equal(result.resultDigest, deriveRunResultDigest({ schemaHash: result.result.schemaHash, value: expected }));
  return { result, accounting };
}
