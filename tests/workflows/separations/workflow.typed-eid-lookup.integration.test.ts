import { bindFixtureLogFiles } from "../../support/helpers/storage/captured-logs.js";
import assert from "node:assert/strict";
import { dirname } from "node:path";
import { afterEach, it } from "vitest";
import { composeQueueSummaries } from "../../../src/backend/app/composition/dashboard/queue-summaries.js";
import { createOperatorProjection } from "../../../src/backend/app/composition/dashboard/queue.js";
import { createOperatorRunDetail } from "../../../src/backend/app/composition/dashboard/run-detail.js";
import { createTrustReadDependencies } from "../../../src/backend/app/composition/dashboard/trust.js";
import { buildTerminalAuthorization } from "../../../src/backend/runs/lifecycle/terminal-authorization.js";
import { buildRunDetail, buildRunSection } from "../../../src/backend/runs/queries/run-detail.js";
import { buildNodeFailureRecord } from "../../../src/backend/runtime/execution/run-failure.js";
import { createServerVerifiedArtifactReader } from "../../../src/backend/storage/artifacts/server-verified-artifact-reader.js";
import { createTransactionHistory } from "../../../src/backend/storage/sqlite/transaction-history.js";
import { jobRowFromCells } from "../../support/helpers/ucpath-job-rows.js";
import { readJobSummaryTask } from "../../../src/backend/systems/ucpath/tasks/read-job-summary.js";
import { verifyIdentityApprovalTask } from "../../../src/workflows/separations/tasks/verify-identity-approval.js";
import type { RunRecord } from "../../../src/models/run/record.js";
import { FingerprintSchema, NodeIdSchema } from "../../../src/rules/identity/ids.js";
import { failureCodeFromTaskCode } from "../../../src/models/failures/error-catalog.js";
import {
  buildIdentityEvidencePacket,
  deriveIdentityEvidenceDigest,
  noSeparationWritePlan,
} from "../../../src/rules/separations/index.js";
import { APPROVAL_NODE, JOB_SUMMARY_NODE } from "../../../src/workflows/separations/steps/identity-check/step.js";
import { taskFailer } from "../../../src/workflow-kit/task.js";
import { sourceBoundHarness } from "../../support/fixtures/integration/source-bound-fixtures.js";
import { protectedSecretSource } from "../../support/helpers/protected-secret-source.js";
import { separationsDescriptor } from "../../support/helpers/registered-workflows.js";

const CHECKED = "10833507";
const NAME_SEARCH = "10800001";
const TYPED = "10873698";

const disposers: (() => Promise<void>)[] = [];
afterEach(async () => { for (const dispose of disposers.splice(0).reverse()) await dispose(); });

type Harness = Awaited<ReturnType<typeof sourceBoundHarness>>;

function packetFor(observedAt: string) {
  const rows = [jobRowFromCells(["0", "07/01/2025", "Active", "SDCMP", "40012345", "000414",
    "Housing Dining Hospitality", "004920", "STDT 3", "", "0.500000", "Student"], 0)];
  return buildIdentityEvidencePacket({
    documentNumber: "4510", documentName: "Exampleperson, Identity Middle", documentEidText: "the separation document carried no EID",
    emplIdSource: "operator-entered", documentEidConflicts: false,
    jobSummary: { pageStateId: "ucpath.workforce-job-summary.detail-ready", emplId: TYPED as never,
      displayedName: "Okafor, Adaeze",
      jobRows: rows, rowCount: rows.length, renderContext: { entry: "auto-detail", searchResultRows: 0, employmentInstances: "already-complete" },
      observedAt: observedAt as never },
    nameSelection: { status: "resolved",
      selected: { emplId: NAME_SEARCH as never, name: "Exampleperson, Identity", department: "Housing Dining Hospitality", jobTitle: "STDT 3",
        employeeStatus: "active", hrStatus: "Active", startDate: "", effectiveDate: "", terminationDate: "", terminationReason: "", hdh: true },
      candidateEids: [NAME_SEARCH as never] },
    plan: noSeparationWritePlan("this test composes no separation write plan"),
  });
}

function claimRunning(h: Harness, run: RunRecord, nodeId: string) {
  const now = h.clock.now().toISOString();
  const workerId = h.database.authority.workerSlots.list(run.envelope.workflow).find(slot => slot.retiredAt === null)?.workerId;
  assert.ok(workerId);
  const claimed = h.database.authority.runs.claimNext({ workflow: run.envelope.workflow, workerId, now });
  assert.ok(claimed.state === "claimed" && claimed.run.envelope.runId === run.envelope.runId);
  const claim = { workerId, claimGeneration: claimed.run.claimGeneration };
  const fields = { workerId, claimedAt: now, heartbeatAt: now };
  const validating = h.database.authority.runs.transition({ runId: run.envelope.runId, expectedVersion: claimed.run.version, claim,
    lifecycle: { state: "validating", ...fields }, now });
  assert.ok(validating.state === "applied");
  const running = h.database.authority.runs.transition({ runId: run.envelope.runId, expectedVersion: validating.run.version, claim,
    lifecycle: { state: "running", ...fields, currentNodeId: nodeId }, now });
  assert.ok(running.state === "applied");
  return { run: running.run, claim };
}

type Outcome = "unknown-id" | "other-person-opened" | "rejected";

async function failRun(h: Harness, queued: RunRecord, eid: string, outcome: Outcome) {
  const nodeId = outcome === "rejected" ? APPROVAL_NODE : JOB_SUMMARY_NODE;
  const { run } = claimRunning(h, queued, nodeId);
  const now = h.clock.now().toISOString();
  const packet = packetFor(now);
  const task = outcome === "rejected" ? verifyIdentityApprovalTask : readJobSummaryTask;
  const input = outcome === "rejected"
    ? { packet, evidenceDigest: deriveIdentityEvidenceDigest(packet),
      approval: { decision: "rejected", reason: "the operator rejected this person", evidenceDigest: deriveIdentityEvidenceDigest(packet) } }
    : { emplId: eid };
  const ctx = { signal: new AbortController().signal, log: { debug() {}, info() {}, warn() {} }, recordData() {},
    captureScreenshot: async () => {}, fail: taskFailer(task.contract as never),
    driver: { system: "ucpath", readJobSummary: async ({ emplId }: { emplId: string }) => outcome === "unknown-id"
      ? { state: "employee-not-found", emplId, observedMarker: "No matching values were found." }
      : { state: "subject-mismatch", observedEid: CHECKED, expectedEid: emplId } } };
  const error = await (task.impl as { run: (input: unknown) => Promise<unknown> }).run({ input, ctx }).then(() => undefined, (thrown: unknown) => thrown);
  assert.ok(error instanceof Error && error.message.includes(`••••${eid.slice(-4)}`) && !error.message.includes(eid), String(error));
  assert.doesNotMatch(error.message, /\b10\d{6}\b/u);
  if (outcome === "other-person-opened") assert.match(error.message, /EID ••••3507 while the run asked for/u);
  const failure = buildNodeFailureRecord({ run, failureId: h.ids.uuid(), nodeId: NodeIdSchema.parse(nodeId), taskId: task.contract.id,
    error, occurredAt: now, writes: [] });
  const terminal = h.lifecycle.terminalize({ kind: "failure", commandId: h.ids.uuid(),
    terminal: { failure, authorization: buildTerminalAuthorization({ run, authorizedAt: now, consequence: { kind: "failed", failure } }) },
  }, separationsDescriptor);
  assert.equal(terminal.state, "applied");
  return { failure, message: error.message };
}

function servedRun(deps: ReturnType<typeof createOperatorRunDetail>, runId: string) {
  const detail = buildRunDetail(deps, runId);
  return { detail, sections: Object.fromEntries(detail.availableSections.map(section => [section, buildRunSection(deps, runId, section)])) };
}

function typedPaths(value: unknown, path = ""): string[] {
  if (typeof value === "string") return value.includes(TYPED) ? [path] : [];
  if (value === null || typeof value !== "object") return [];
  return Object.entries(value).flatMap(([key, entry]) => typedPaths(entry, Array.isArray(value) ? `${path}[${key}]` : `${path}.${key}`));
}

it.each<Readonly<{ outcome: Outcome; code: string; prefilled: boolean }>>([
  { outcome: "unknown-id", code: "employee-not-found", prefilled: true },
  { outcome: "other-person-opened", code: "subject-mismatch", prefilled: false },
  { outcome: "rejected", code: "identity-approval-rejected", prefilled: false },
])("a typed Employee ID lookup ending $outcome serves the full ID only in its own Run data and the rejected-value correction", async ({ outcome, code, prefilled }) => {
  const h = await sourceBoundHarness(separationsDescriptor, undefined, undefined, { protectedSecrets: protectedSecretSource({ profileName: "Synthetic Timekeeper" }) });
  disposers.push(h.dispose);
  const artifactReader = createServerVerifiedArtifactReader({ admission: h.profile.admission });
  await artifactReader.ready;
  const steps = separationsDescriptor.timeline.map(step => step.key);
  const source = h.start(h.planner.plan({ workflowId: separationsDescriptor.id, submissions: [{ documentNumber: "4510" }], dryRun: true, selectedStepKeys: steps }));
  await failRun(h, source, CHECKED, "unknown-id");

  const reader = { read: h.lifecycle.read.bind(h.lifecycle), list: h.lifecycle.list.bind(h.lifecycle), withRunTreeSnapshot: h.lifecycle.withRunTreeSnapshot.bind(h.lifecycle),
    summaries: { ...composeQueueSummaries(h.database), activity: () => { throw new Error("unrequested activity"); } } };
  const descriptors = { resolve: (id: string) => id === separationsDescriptor.id ? separationsDescriptor : undefined };
  using files = bindFixtureLogFiles(h.database, h.profile, true);
  const timeline = { ...h.database.authority.timelineEvents, ...files.reader };
  const projection = createOperatorProjection({ timeline, database: h.database, reader, stateRoot: dirname(h.authorityPath), clock: h.clock,
    appVersion: "0.1.0", descriptorSetHash: FingerprintSchema.parse("a".repeat(64)), ledger: createTransactionHistory(h.database.authority), descriptors });
  const trustReads = createTrustReadDependencies({ database: h.database, artifactReader, reader: h.lifecycle });
  const deps = createOperatorRunDetail({ stateRoot: dirname(h.authorityPath), projection, timeline, database: h.database, runReader: h.lifecycle,
    canonical: { reader: h.lifecycle, database: h.database, descriptors }, trust: trustReads.trust, captures: trustReads.captures });
  const served = () => { projection.rebuildFromTimeline(); return deps; };

  const notFound = buildRunSection(served(), source.envelope.runId, "failure");
  assert.ok(notFound.section === "failure" && notFound.payload.state === "available");
  const correction = notFound.payload.value.recovery;
  assert.ok(correction);

  const plan = h.planner.plan({ ...correction.request, submissions: [{ operatorEmployeeId: TYPED }] });
  assert.deepEqual(plan.refused, []);
  assert.equal(h.kernel.execute(h.command(plan)).state, "applied");
  const replacement = h.database.authority.runs.listByWorkflow(separationsDescriptor.id).find(run => run.envelope.runId !== source.envelope.runId);
  assert.ok(replacement);
  assert.equal((replacement.input.parsed.value as Record<string, unknown>).operatorEmployeeId, TYPED);
  const { failure, message } = await failRun(h, replacement, TYPED, outcome);
  if (outcome === "unknown-id") assert.match(message, /no record for EID ••••3698 /u);
  assert.match(failure.summary, /••••3698/u);
  assert.doesNotMatch(failure.summary, /\b10\d{6}\b/u);
  if (outcome === "other-person-opened") assert.match(failure.summary, /EID ••••3507 while the run asked for/u);

  const sourceServed = servedRun(served(), source.envelope.runId);
  const replacementServed = servedRun(served(), replacement.envelope.runId);
  const failed = replacementServed.sections.failure;
  assert.ok(failed?.section === "failure" && failed.payload.state === "available");
  assert.equal(failed.payload.value.failureId, failure.failureId);
  assert.equal(failed.payload.value.code, failureCodeFromTaskCode(code));
  assert.equal(failed.payload.value.recovery?.prefill, prefilled ? TYPED : undefined);
  if (prefilled) assert.equal(failed.payload.value.decision?.type, "correct-value");

  const day = projection.buildDashboardDayWire(h.clock.now().toISOString().slice(0, 10));
  assert.ok(JSON.stringify(day).includes(replacement.envelope.runId), "the day wire lists the replacement");
  assert.deepEqual(typedPaths({ source: sourceServed, replacement: replacementServed, day }).sort(), [
    ...(prefilled ? [".replacement.sections.failure.payload.value.decision.options[0].input.prefill",
      ".replacement.sections.failure.payload.value.recovery.prefill"] : []),
    ".replacement.sections.receipt.payload.value.input[1].value.value",
  ]);
});
