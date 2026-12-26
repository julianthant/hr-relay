import assert from "node:assert/strict";
import { afterEach, it, vi } from "vitest";
import type { z } from "zod";
import { rebuildRuntimeIsolation } from "../../../../../src/backend/app/config/runtime-isolation.js";
import * as notificationInbox from "../../../../../src/backend/runs/notifications/inbox.js";
import { runQueuedSpanEvent } from "../../../../../src/backend/runs/commands/run-queued-span.js";
import { readRunCaptureSection } from "../../../../../src/backend/runs/queries/run-captures.js";
import * as api from "../../../../../src/backend/transports/http/routes/api.js";
import { createContentAddressedArtifactWriter } from "../../../../../src/backend/storage/artifacts/content-addressed-artifact-writer.js";
import { createTimelineEmitter } from "../../../../../src/backend/storage/events/timeline-emitter.js";
import { RunDetailSectionResponseSchema } from "../../../../../src/models/dashboard/run-detail.js";
import { DashboardStreamEnvelopeSchema } from "../../../../../src/models/dashboard/subscription.js";
import { searchPartitionDay } from "../../../../../src/models/dashboard/search-calendar.js";
import { CrossDateSearchPageSchema } from "../../../../../src/models/dashboard/search.js";
import { NotificationTargetSchema } from "../../../../../src/models/notifications/notification-target.js";
import { RunRecordSchema, type RunRecord } from "../../../../../src/models/run/record.js";
import { SearchPersonOrgOutputSchema } from "../../../../../src/models/systems/ucpath/search-person-org.js";
import { DiagnosticBundleSchema, type DiagnosticBundle } from "../../../../../src/models/trust/diagnostic.js";
import { deriveDiagnosticContentDigest } from "../../../../../src/models/trust/diagnostic-capture.js";
import { deriveSchemaHash } from "../../../../../src/models/validation/schema-bound-value.js";
import { RunCheckpointRecordSchema } from "../../../../../src/models/workflow/checkpoint.js";
import { deriveBulkChildCommand } from "../../../../../src/rules/commands/command-groups.js";
import { BulkRunCommandRequestSchema, deriveBulkRunCommandFingerprint } from "../../../../../src/rules/commands/commands.js";
import { LOCAL_OPERATOR_ACTOR_ID } from "../../../../../src/rules/identity/ids.js";
import { redactDiagnosticFields } from "../../../../../src/rules/redaction/redaction.js";
import { manualClock } from "../../../../../src/rules/time/clock.js";
import { HASH_A, HASH_B, NOW, UUID_5 } from "../../../../support/fixtures/phase1c-contract-fixtures.js";
import { healthyRuntimePreflightRunners } from "../../../../support/fixtures/preflight-seams.js";
import { admitFixtureSlot, testRunService } from "../../../../support/fixtures/run-lifecycle-fixtures.js";
import { releaseAdmissionFixtures } from "../../../../support/helpers/admission-fixture.js";
import { createDashboardPortTestWorld } from "../../../../support/helpers/backend/dashboard-port-world.js";
import { receiptWithWarningsOf, runRecordOf, uuidOf } from "../../../../support/helpers/backend/dashboard-harness.js";
import { personLookupQueuedRun } from "../../../../support/helpers/phase1f-executor-harness.js";
import { RunDetailSectionSchema } from "../../../../../src/models/dashboard/primitives.js";

const dashboard = createDashboardPortTestWorld(() => vi.restoreAllMocks(), releaseAdmissionFixtures);
afterEach(dashboard.cleanup);

const RETIRED_WORKFLOW = "retired-sweep-workflow";
const SUBJECT = "Sweepsentinel Subject";
const TITLE = "Sweepsentinel Admission Title";
const SUBTITLE = "Sweepsentinel Start Subtitle";
const GATE = "sweepsentinel-gate";
const GATE_VALUE = "sweepsentinel-answer";
const INPUT_ID = "10611004";
const SENTINELS = /sweepsentinel|retired-sweep-workflow|10611004/iu;
const DAY = searchPartitionDay(new Date(NOW));
const APPLIED_GATE = uuidOf(931), REFUSED_GATE = uuidOf(932), RETIRED_WORKER = uuidOf(935), REGISTERED_WORKER = uuidOf(936);
const PAUSE_REGISTERED = uuidOf(948), REGISTERED_RESUME = uuidOf(949);
const RETIRED_START = uuidOf(961), REGISTERED_START = uuidOf(962);
const REGISTERED_GATE = "registered-fixture-gate";
const REGISTERED_BUNDLE = uuidOf(941), RETIRED_BUNDLE = uuidOf(942);
const BULK_COMMAND = uuidOf(943);
const RETIRED_OPERATION_BUNDLE = uuidOf(946), CAPTURE_SESSION = uuidOf(947);
const SCREENSHOT = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aIJ0AAAAASUVORK5CYII=", "base64");
const CONSOLE = '{"summary":"synthetic capture"}';
const CONTROL_ENVELOPES = new Set(["hello", "reset-required", "health"]);
const PAYLOAD_ENVELOPES = DashboardStreamEnvelopeSchema.options.map(option => option.shape.type.value).filter(type => !CONTROL_ENVELOPES.has(type));
const UNREACHED_BY_FIXTURE: Readonly<Record<string, string>> = {
  "/api/v1/runs/:runId/ocr/commands/:commandId": "neither fixture run is an OCR run",
  "/api/v1/runs/:runId/ocr/pages/:sourcePage": "neither fixture run is an OCR run",
  "/api/v1/intake/:sessionId/commands/:commandId": "the fixture holds no intake session",
  "/api/v1/runs/:runId/rerun-values": "a rerun needs a finished run; the registered fixture run is queued",
};

function workerCommand(commandId: string, workflowId: string) {
  return { commandId, requestedAt: NOW, requestedBy: "local-operator", source: "dashboard", family: "worker-browser", type: "plan-worker-count",
    target: { workflowId, expectedVersion: 0 }, payload: { desiredWorkers: 1 } };
}

function startCommand(commandId: string, workflowId: string) {
  return { commandId, requestedAt: NOW, requestedBy: "local-operator", source: "dashboard", family: "start", type: "start-run",
    target: { workflowId, startPlanId: UUID_5, expectedVersion: 1 },
    payload: { descriptorFingerprint: HASH_A, configFingerprint: HASH_B, ingressSchemaHash: HASH_A, canonicalInputSchemaHash: HASH_A, inputFingerprint: HASH_A } };
}

function gateCommand(commandId: string, runId: string) {
  return { commandId, requestedAt: NOW, requestedBy: "local-operator", source: "dashboard", family: "gate", type: "resolve-gate",
    target: { runId, gateId: GATE, expectedVersion: 1 }, payload: { result: { schemaHash: HASH_A, value: GATE_VALUE } } };
}

function seedMixedBulkNotice(database: import("../../../../../src/backend/storage/sqlite/authority-database.js").AuthorityDatabase, registered: RunRecord, retired: RunRecord) {
  const request = BulkRunCommandRequestSchema.parse({ commandId: BULK_COMMAND, bulkCommandId: BULK_COMMAND,
    requestedAt: NOW, requestedBy: "local-operator", source: "dashboard", family: "run", type: "retry", mode: "best-effort",
    targets: [registered, retired].map(run => ({ runId: run.envelope.runId, expectedVersion: run.version })) });
  database.withAuthorityTransaction(repositories => {
    assert.equal(repositories.commands.acceptBulk({ bulkCommandId: BULK_COMMAND, request, requestFingerprint: deriveBulkRunCommandFingerprint(request) }).state, "inserted");
    for (const target of request.targets) {
      const child = deriveBulkChildCommand(request, target);
      const isRetired = target.runId === retired.envelope.runId;
      repositories.commands.insert(child, BULK_COMMAND);
      repositories.commandAudits.insert({ auditId: uuidOf(isRetired ? 945 : 944), request: child, completedAt: NOW, versionChanges: [], affectedDependencyIds: [],
        result: { state: "rejected", commandId: child.commandId, code: isRetired ? "target-not-found" : "invalid-state",
          message: isRetired ? `workflow ${RETIRED_WORKFLOW} is not registered in this build` : "The registered run cannot be retried yet" } });
    }
  });
}

function captureBundle(run: RunRecord, bundleId: string, attachments: z.input<typeof DiagnosticBundleSchema>["attachments"],
  options: Readonly<Partial<Pick<z.input<typeof DiagnosticBundleSchema>, "operation" | "redaction" | "retention">>> = {}) {
  const { operation, redaction = { fields: [], warnings: [] }, retention = { kind: "pinned", reason: "fix" } } = options;
  const content = { runId: run.envelope.runId, origin: { kind: "operator-request", requestedBy: "local-operator" },
    configFingerprint: run.envelope.configFingerprint, descriptorFingerprint: run.envelope.contractFingerprint,
    redaction, attachments, ...(operation === undefined ? {} : { operation }) };
  return DiagnosticBundleSchema.parse({ ...content, bundleId, createdAt: NOW, retention,
    contentDigest: deriveDiagnosticContentDigest({ ...content, capturedAt: NOW }) });
}

async function seedCaptureBundles(database: import("../../../../../src/backend/storage/sqlite/authority-database.js").AuthorityDatabase,
  writer: ReturnType<typeof createContentAddressedArtifactWriter>, registered: RunRecord, retired: RunRecord) {
  const shared = await writer.put(SCREENSHOT, { mediaType: "image/png" });
  const retiredOnly = await writer.put(Buffer.from(CONSOLE), { mediaType: "application/json" });
  const screenshot = { kind: "screenshot", artifactId: shared.id, mediaType: "image/png", byteLength: shared.bytes, digest: shared.sha256,
    width: 1, height: 1, sensitivity: "restricted" } as const;
  const taskPoint = (nodeId: string) => redactDiagnosticFields(Object.entries({ captureStage: "task-point",
    nodeId, runAttempt: 1, browserSessionId: CAPTURE_SESSION }).map(([key, value]) => ({ key, value, classification: "safe-diagnostic", transform: "allow" })));
  database.authority.diagnosticBundles.insert(captureBundle(registered, REGISTERED_BUNDLE, [screenshot], { redaction: taskPoint("searching") }));
  database.authority.diagnosticBundles.insert(captureBundle(retired, RETIRED_BUNDLE, [screenshot], { redaction: taskPoint("sweepsentinel-node") }));
  database.authority.diagnosticBundles.insert(captureBundle(retired, RETIRED_OPERATION_BUNDLE, [{ kind: "console-summary", artifactId: retiredOnly.id,
    mediaType: "application/json", byteLength: retiredOnly.bytes, digest: retiredOnly.sha256, sensitivity: "redacted" }], {
    operation: { runId: retired.envelope.runId, definitionFingerprint: retired.envelope.contractFingerprint, nodeId: "sweepsentinel-operation",
      taskId: "ucpath/search-person-org", attempt: 1, claimGeneration: 1, taskAttempt: 1,
      invocationId: "search", occurrencePath: ["search"], logicalActionId: "search", occurrence: 1, logicalSessionId: "ucpath" },
  }));
  return { sharedArtifactId: shared.id, retiredArtifactId: retiredOnly.id };
}

function seedMixedRuns(database: import("../../../../../src/backend/storage/sqlite/authority-database.js").AuthorityDatabase,
  clock: ReturnType<typeof manualClock>, config: Readonly<{ configFingerprint: string; configSnapshotId: string }>) {
  const withConfig = (run: RunRecord, input = run.input) => RunRecordSchema.parse({ ...run, input,
    envelope: { ...run.envelope, configFingerprint: config.configFingerprint, configSnapshotId: config.configSnapshotId } });
  const seed = RunRecordSchema.parse(personLookupQueuedRun());
  const registered = withConfig(seed, { ...seed.input, workbookReferences: [] });
  const base = runRecordOf({ seed: 921, workflow: RETIRED_WORKFLOW, enqueuedAt: NOW });
  const retired = withConfig(base, { ...base.input, raw: { emplId: INPUT_ID },
    parsed: { ...base.input.parsed, value: { mode: "search", crmCheck: true, emplId: INPUT_ID, keepNonHdh: false, includeCrmDates: false } } });
  const endedBase = runRecordOf({ seed: 923, workflow: RETIRED_WORKFLOW, enqueuedAt: NOW });
  const ended = withConfig(endedBase, { ...endedBase.input, raw: { emplId: INPUT_ID } });
  const { runId, itemId, attempt, descriptorVersion, contractFingerprint } = retired.envelope;
  database.dashboard.registerRunSearchDeclarations([{ workflow: RETIRED_WORKFLOW, version: descriptorVersion, contractFingerprint,
    subjectProjection: { nodeId: "searching", fieldPath: "selection.selected.name" } }]);
  const selected = { emplId: INPUT_ID, name: SUBJECT, department: "Sweepsentinel Department", jobTitle: "Sweepsentinel Role", employeeStatus: "active",
    hrStatus: "Active", startDate: "", effectiveDate: "", terminationDate: "", terminationReason: "", hdh: true };
  const value = SearchPersonOrgOutputSchema.parse({ results: [selected], selection: { status: "resolved", selected, candidateEids: [INPUT_ID] } });
  database.withAuthorityTransaction(repositories => {
    for (const run of [registered, retired, ended]) assert.equal(repositories.runs.enqueue(run).state, "inserted");
    repositories.runStateFacts.admit(ended.envelope.runId, { kind: "admitted", actorId: LOCAL_OPERATOR_ACTOR_ID, title: TITLE, subtitle: SUBTITLE });
    repositories.runStateFacts.admit(registered.envelope.runId, { kind: "admitted", actorId: LOCAL_OPERATOR_ACTOR_ID, title: "Registered fixture run", subtitle: null });
    repositories.runStateFacts.admit(runId, { kind: "admitted", actorId: LOCAL_OPERATOR_ACTOR_ID, title: TITLE, subtitle: SUBTITLE });
    repositories.runCheckpoints.insert(RunCheckpointRecordSchema.parse({ workflowId: RETIRED_WORKFLOW, itemId, runId, nodeId: "searching", attempt,
      claimGeneration: 1, output: { schemaHash: deriveSchemaHash(SearchPersonOrgOutputSchema, "output"), value }, descriptorVersion, contractFingerprint,
      implFingerprint: HASH_A, provenance: [], writtenAt: NOW }));
    const applied = gateCommand(APPLIED_GATE, runId), refused = gateCommand(REFUSED_GATE, runId);
    repositories.commands.insert(applied);
    repositories.commandAudits.insert({ auditId: uuidOf(933), request: applied, completedAt: NOW, versionChanges: [], affectedDependencyIds: [],
      result: { state: "applied", commandId: APPLIED_GATE, affectedTargets: [{ family: "run", runId }] } });
    repositories.gateResults.insert({ runId, nodeId: GATE, gateId: GATE, commandId: APPLIED_GATE, expectedVersion: 1, resolvedBy: "local-operator",
      resolvedAt: NOW, checkpointFingerprint: HASH_A, result: { schemaHash: HASH_A, value: GATE_VALUE } });
    repositories.commands.insert(refused);
    repositories.commandAudits.insert({ auditId: uuidOf(934), request: refused, completedAt: NOW, versionChanges: [], affectedDependencyIds: [],
      result: { state: "rejected", commandId: REFUSED_GATE, code: "invalid-state", message: "The gate was already answered" } });
    for (const [commandId, workflowId, auditId] of [[RETIRED_WORKER, RETIRED_WORKFLOW, 937], [REGISTERED_WORKER, registered.envelope.workflow, 938]] as const) {
      const request = workerCommand(commandId, workflowId);
      repositories.commands.insert(request);
      repositories.commandAudits.insert({ auditId: uuidOf(auditId), request, completedAt: NOW, versionChanges: [], affectedDependencyIds: [],
        result: { state: "rejected", commandId, code: "invalid-state", message: "The pool plan changed" } });
    }
    for (const [commandId, workflowId, auditId] of [[RETIRED_START, RETIRED_WORKFLOW, 963], [REGISTERED_START, registered.envelope.workflow, 964]] as const) {
      const request = startCommand(commandId, workflowId);
      repositories.commands.insert(request);
      repositories.commandAudits.insert({ auditId: uuidOf(auditId), request, completedAt: NOW, versionChanges: [], affectedDependencyIds: [],
        result: { state: "rejected", commandId, code: "replan-required", message: "The start plan expired" } });
    }
    admitFixtureSlot(repositories, RETIRED_WORKFLOW, 1, NOW);
  });
  const timeline = createTimelineEmitter({ repository: database.authority.timelineEvents, clock, pid: 4242 });
  timeline.emit(runQueuedSpanEvent({ run: registered, actorId: LOCAL_OPERATOR_ACTOR_ID, title: "Registered fixture run" }));
  timeline.emit(runQueuedSpanEvent({ run: retired, actorId: LOCAL_OPERATOR_ACTOR_ID, title: TITLE, subtitle: SUBTITLE }));
  timeline.emit(runQueuedSpanEvent({ run: ended, actorId: LOCAL_OPERATOR_ACTOR_ID, title: TITLE, subtitle: SUBTITLE }));
  assert.equal(testRunService(database, clock).transition({ commandId: uuidOf(939), runId: ended.envelope.runId, expectedVersion: ended.version,
    lifecycle: { state: "terminal", outcome: "cancelled", endedAt: NOW } }).state, "applied");
  database.authority.evidenceReceipts.insert({ ...receiptWithWarningsOf({ seed: 923, workflow: RETIRED_WORKFLOW, summaries: [`Sweepsentinel sample: emplId = ${INPUT_ID}`] }),
    runId: ended.envelope.runId, traceId: ended.envelope.traceId, attempt: ended.envelope.attempt, descriptorFingerprint: ended.envelope.contractFingerprint,
    configFingerprint: ended.envelope.configFingerprint, result: "cancelled" });
  return { registered, retired, ended };
}

function seedLaterRetiredRun(database: import("../../../../../src/backend/storage/sqlite/authority-database.js").AuthorityDatabase,
  clock: ReturnType<typeof manualClock>, config: Readonly<{ configFingerprint: string; configSnapshotId: string }>): RunRecord {
  const base = runRecordOf({ seed: 922, workflow: RETIRED_WORKFLOW, enqueuedAt: NOW });
  const later = RunRecordSchema.parse({ ...base, input: { ...base.input, raw: { emplId: INPUT_ID } },
    envelope: { ...base.envelope, configFingerprint: config.configFingerprint, configSnapshotId: config.configSnapshotId } });
  database.withAuthorityTransaction(repositories => {
    assert.equal(repositories.runs.enqueue(later).state, "inserted");
    repositories.runStateFacts.admit(later.envelope.runId, { kind: "admitted", actorId: LOCAL_OPERATOR_ACTOR_ID, title: TITLE, subtitle: SUBTITLE });
  });
  createTimelineEmitter({ repository: database.authority.timelineEvents, clock, pid: 4242 })
    .emit(runQueuedSpanEvent({ run: later, actorId: LOCAL_OPERATOR_ACTOR_ID, title: TITLE, subtitle: SUBTITLE }));
  return later;
}

function envelopesOf(text: string): readonly Readonly<{ type: string; text: string }>[] {
  const lastBoundary = text.lastIndexOf("\n\n");
  if (lastBoundary === -1) return [];
  return [...text.slice(0, lastBoundary).matchAll(/^data: (.*)$/gmu)].map(([, data = ""]) => {
    const parsed: unknown = JSON.parse(data);
    assert.ok(typeof parsed === "object" && parsed !== null && "type" in parsed && typeof parsed.type === "string", "every stream event is an envelope");
    return { type: parsed.type, text: data };
  });
}

it("waits for the terminating blank line before parsing an SSE envelope", () => {
  const hello = 'data: {"type":"hello"}\n\n';
  const partial = `${hello}id: 1\ndata: {"type":"snap`;
  const dataLine = `${partial}shot"}\n`;

  assert.deepEqual(envelopesOf(hello.slice(0, -1)), []);
  assert.deepEqual(envelopesOf(partial).map(({ type }) => type), ["hello"]);
  assert.deepEqual(envelopesOf(dataLine).map(({ type }) => type), ["hello"]);
  assert.deepEqual(envelopesOf(`${dataLine}\n`).map(({ type }) => type), ["hello", "snapshot"]);
});

async function readStream(url: string, advance: (text: string) => Promise<boolean>): Promise<string> {
  const abort = new AbortController();
  const deadline = setTimeout(() => abort.abort(), 20_000);
  let text = "";
  try {
    const response = await fetch(url, { signal: abort.signal });
    assert.equal(response.status, 200);
    assert.ok(response.body);
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    for (;;) {
      const chunk = await reader.read().catch((error: unknown) => {
        if (abort.signal.aborted) return { done: true as const, value: undefined };
        throw error;
      });
      if (chunk.done) break;
      text += chunk.value;
      if (await advance(text)) break;
    }
    await reader.cancel().catch(() => undefined);
    return text;
  } finally {
    clearTimeout(deadline);
    abort.abort();
  }
}

function assertBulkNotice(streamBody: string, served: ReadonlyMap<string, { status: number; body: string }>, registeredRunId: string, retiredRunId: string) {
  const bulkFrame = envelopesOf(streamBody).find(frame => frame.type === "notification-publication" && frame.text.includes(BULK_COMMAND));
  assert.ok(bulkFrame, "the mixed bulk notice is published");
  const envelope = DashboardStreamEnvelopeSchema.parse(JSON.parse(bulkFrame.text));
  assert.equal(envelope.type, "notification-publication");
  assert.equal(envelope.target.kind, "bulk-result");
  const bulkRead = served.get(`GET /api/v1/notifications/${envelope.publication.notification.notificationId}/target`);
  assert.ok(bulkRead?.status === 200);
  assert.deepEqual(NotificationTargetSchema.parse(JSON.parse(bulkRead.body)), envelope.target, "GET and SSE agree on the bulk outcomes");
  assert.equal(envelope.target.requestedCount, 2);
  assert.deepEqual(envelope.target.results.map(({ runId, outcome, detail }) => ({ runId, outcome, detail })), [
    { runId: registeredRunId, outcome: "refused", detail: "The registered run cannot be retried yet" },
    { runId: retiredRunId, outcome: "refused", detail: "Unavailable workflow" },
  ]);
}

it.each(["retention marker", "missing row", "mismatched marker"] as const)("rechecks a verified capture after a later bundle verifies (%s)", async removal => {
  const run = runRecordOf({ seed: 951, workflow: RETIRED_WORKFLOW }), { runId } = run.envelope;
  const attachment = { kind: "console-summary", mediaType: "application/json", byteLength: 1, sensitivity: "redacted" } as const;
  const shared = { ...attachment, artifactId: uuidOf(952), digest: HASH_A };
  const earlier = captureBundle(run, uuidOf(953), [shared, { ...attachment, artifactId: uuidOf(954), digest: "c".repeat(64) }],
    { retention: { kind: "ordinary", purgeAfter: NOW } });
  const laterArtifactId = uuidOf(956);
  const later = captureBundle(run, uuidOf(955), [shared, { ...attachment, artifactId: laterArtifactId, digest: HASH_B }]);
  const current = new Map<string, DiagnosticBundle>([[earlier.bundleId, earlier], [later.bundleId, later]]);
  const deps: Parameters<typeof readRunCaptureSection>[0] = {
    runReader: { read: () => ({ state: "present", disposition: "live", run }),
      list: () => assert.fail("captures read one run"), withRunTreeSnapshot: () => assert.fail("captures read one run") },
    descriptors: { resolve: () => undefined },
    captures: {
      authority: { listByRun: () => [earlier, later], get: id => current.get(id),
        listAttachments: id => {
          const bundle = current.get(id);
          return bundle?.attachments.map(attachment => ({ bundleId: bundle.bundleId, attachment, createdAt: bundle.createdAt })) ?? [];
        } },
      artifactReader: {
        async verify(ref) {
          if (ref.id !== laterArtifactId) return;
          if (removal === "missing row") current.delete(earlier.bundleId);
          else current.set(earlier.bundleId, DiagnosticBundleSchema.parse({ ...earlier,
            contentDigest: removal === "mismatched marker" ? HASH_B : earlier.contentDigest,
            availability: { state: "purged", at: NOW, reason: "retention" } }));
        },
        prepare: async () => assert.fail("a capture section only verifies bytes"),
      },
    },
  };
  if (removal !== "retention marker") {
    await assert.rejects(readRunCaptureSection(deps, runId), { name: "DiagnosticBundleCorruptError" });
    return;
  }
  const section = await readRunCaptureSection(deps, runId);
  assert.equal(section.section, "captures");
  assert.deepEqual(Object.fromEntries(section.payload.artifacts.map(({ artifact, origins }) => [artifact.artifactId, origins.map(origin => origin.bundleId)])),
    { [shared.artifactId]: [later.bundleId], [laterArtifactId]: [later.bundleId] });
});

it("serves no stored value, gate internal or workflow ID of a retired run on any GET route or stream channel", async () => {
  let app: ReturnType<typeof api.createDashboardApp> | undefined;
  const createApp = api.createDashboardApp;
  vi.spyOn(api, "createDashboardApp").mockImplementation(deps => (app = createApp(deps)));
  let inbox: ReturnType<typeof notificationInbox.createNotificationInbox> | undefined;
  const createInbox = notificationInbox.createNotificationInbox;
  vi.spyOn(notificationInbox, "createNotificationInbox").mockImplementation((...input) => (inbox = createInbox(...input)));
  const clock = manualClock(new Date(NOW));
  const profile = await dashboard.createProfileFixture(clock);
  const runtime = await dashboard.composeDashboardRuntime({
    ...profile.dashboardInput, lifetimeLock: profile.lifetime, repoRoot: profile.workspace,
    isolation: rebuildRuntimeIsolation, env: {}, preflightRunnerFactory: healthyRuntimePreflightRunners,
  });
  dashboard.cleanups.push(() => runtime.stop());
  assert.ok(app, "the runtime composes its dashboard app");
  assert.ok(inbox, "the runtime composes its notification inbox");
  const { runtime: owner, token } = profile.dashboardInput.profile;
  const { database, admission } = owner.storage.selectedContext(token);
  const config = database.authority.runtimeConfig.get();
  assert.ok(config);
  const { registered, retired, ended } = seedMixedRuns(database, clock, config);
  seedMixedBulkNotice(database, registered, retired);
  const artifactWriter = createContentAddressedArtifactWriter({ admission });
  await artifactWriter.ready;
  const { sharedArtifactId, retiredArtifactId } = await seedCaptureBundles(database, artifactWriter, registered, retired);
  const retiredRunId = retired.envelope.runId;
  const origin = `http://127.0.0.1:${String(runtime.port)}`;
  const leaks: string[] = [];
  const served = new Map<string, { status: number; body: string }>();
  const inspect = (where: string, status: number, body: string) => {
    served.set(where, { status, body });
    const match = SENTINELS.exec(body);
    if (match !== null) leaks.push(`${where} (${String(status)}) serves "${match[0]}"`);
  };

  const operate = async (commandId: string, type: "pause" | "resume") => {
    const expectedVersion = database.authority.runs.get(registered.envelope.runId)?.version;
    assert.ok(expectedVersion !== undefined);
    const response = await fetch(`${origin}/api/v1/commands`, { method: "POST", headers: { origin, "content-type": "application/json" },
      body: JSON.stringify({ commandId, requestedAt: NOW, requestedBy: LOCAL_OPERATOR_ACTOR_ID, source: "dashboard", family: "run", type,
        target: { runId: registered.envelope.runId, expectedVersion } }) });
    const body = await response.text();
    assert.equal(response.status, 200, `${type} answers: ${body.slice(0, 300)}`);
    assert.match(body, /"state":"applied"/u, `${type} applies: ${body.slice(0, 300)}`);
  };
  await operate(PAUSE_REGISTERED, "pause");
  await operate(REGISTERED_RESUME, "resume");

  const notices = [
    { kind: "gate-opened", runId: retiredRunId, workflowId: RETIRED_WORKFLOW, gateId: GATE },
    { kind: "command-refused", commandId: REFUSED_GATE, outcome: "rejected" },
    { kind: "command-refused", commandId: RETIRED_WORKER, outcome: "rejected" },
    { kind: "command-refused", commandId: REGISTERED_WORKER, outcome: "rejected" },
    { kind: "gate-opened", runId: registered.envelope.runId, workflowId: registered.envelope.workflow, gateId: REGISTERED_GATE },
    { kind: "bulk-incomplete", bulkCommandId: BULK_COMMAND },
  ];
  let later: RunRecord | undefined;
  let owed: number | undefined;
  let noteEmitted = false;
  const hasRetiredNotes = (envelopes: ReturnType<typeof envelopesOf>) => envelopes.some(envelope =>
    envelope.type === "run-notes" && envelope.text.includes(retiredRunId));
  const hasRetiredChange = (envelopes: ReturnType<typeof envelopesOf>) => envelopes.some(envelope =>
    envelope.type === "change" && envelope.text.includes(retiredRunId));
  const streamCovered = (text: string) => {
    const envelopes = envelopesOf(text);
    const laterRunId = later?.envelope.runId;
    return owed !== undefined && laterRunId !== undefined
      && PAYLOAD_ENVELOPES.every(type => envelopes.some(envelope => envelope.type === type))
      && envelopes.filter(envelope => envelope.type === "notification-publication").length >= owed
      && hasRetiredNotes(envelopes)
      && hasRetiredChange(envelopes)
      && envelopes.some(envelope => (envelope.type === "change" || envelope.type === "snapshot") && envelope.text.includes(laterRunId));
  };
  const streamBody = await readStream(`${origin}/events/v1?topics=dashboard-day:${DAY},run:${retiredRunId}`, async text => {
    const envelopes = envelopesOf(text);
    if (!noteEmitted && envelopes.some(envelope => envelope.type === "health" && envelope.text.includes('"state":"live"'))) {
      runtime.noteWriter.emitNote({ workflow: RETIRED_WORKFLOW,
        address: { runId: retiredRunId, traceId: retired.envelope.traceId, attempt: retired.envelope.attempt, spanPath: retired.envelope.traceId },
        level: "step", message: "Sweepsentinel committed note" });
      noteEmitted = true;
    }
    if (owed === undefined && hasRetiredNotes(envelopes) && hasRetiredChange(envelopes)) {
      owed = envelopes.filter(envelope => envelope.type === "notification-publication").length + notices.length;
      for (const notice of notices) assert.ok(await inbox?.publish(notice), `the inbox publishes ${notice.kind}`);
      later = seedLaterRetiredRun(database, clock, config);
    }
    return streamCovered(text);
  });
  inspect("GET /events/v1", 200, streamBody);
  assert.ok(streamCovered(streamBody), `the stream carries every payload envelope (${PAYLOAD_ENVELOPES.join(", ")}): `
    + JSON.stringify({ owed, later: later?.envelope.runId, envelopes: envelopesOf(streamBody).map(({ type, text }) => `${type} ${text.slice(0, 200)}`) }));

  const notifications: unknown = await (await fetch(`${origin}/api/v1/notifications`)).json();
  const notificationIds = [...JSON.stringify(notifications).matchAll(/"notificationId":"([^"]+)"/gu)].map(([, id]) => id);
  assert.ok(notificationIds.length >= notices.length, "the inbox lists every driven notice");
  const population: unknown = await (await fetch(`${origin}/api/v1/reports/activity/population?from=${DAY}&to=${DAY}`)).json();
  const populationToken = /"(ap1\.[^"]+)"/u.exec(JSON.stringify(population))?.[1] ?? "absent";

  const parameters: Readonly<Record<string, readonly string[]>> = {
    runId: [retiredRunId, registered.envelope.runId],
    section: RunDetailSectionSchema.options,
    notificationId: notificationIds,
    commandId: [REFUSED_GATE, APPLIED_GATE, RETIRED_WORKER, REGISTERED_WORKER, REGISTERED_RESUME, RETIRED_START, REGISTERED_START],
    sessionId: [UUID_5], libraryId: [UUID_5], versionId: [UUID_5], version: ["1"], attemptId: [UUID_5], conversationId: [UUID_5],
    bundleId: [REGISTERED_BUNDLE, RETIRED_BUNDLE, RETIRED_OPERATION_BUNDLE], artifactId: [UUID_5, sharedArtifactId, retiredArtifactId], operationId: [UUID_5], sourcePage: ["1"],
  };
  const range = `from=${DAY}&to=${DAY}`;
  const queries: Readonly<Record<string, readonly string[]>> = {
    "/api/v1/dashboard": [`day=${DAY}`],
    "/api/v1/search": ["q=", `q=${retiredRunId}&scope=run`, "q=sweepsentinel", `q=${RETIRED_WORKFLOW}`, "q=sweepsentinel&scope=subject"],
    "/api/v1/calendar": [`month=${DAY.slice(0, 7)}&day=${DAY}`],
    "/api/v1/reports/activity": [range],
    "/api/v1/reports/activity/population": [range],
    "/api/v1/reports/activity/population.csv": [`${range}&snapshot=${populationToken}`],
    "/api/v1/runs/:runId/log-search": ["q=sweepsentinel", "q=retired"],
    "/api/v1/runs/:runId/rerun-values": ["expectedVersion=1"],
    "/api/v1/runs/:runId/ocr/pages/:sourcePage": ["revision=1"],
  };
  const paths = [...new Set(app.routes.filter(route => route.method === "GET" && route.path !== "/events/v1").map(route => route.path))];
  assert.ok(paths.length > 40, `the sweep enumerates the composed route table (${String(paths.length)} GETs)`);
  const markers = [registered.envelope.runId, REGISTERED_WORKER, REGISTERED_BUNDLE, REGISTERED_RESUME, REGISTERED_START];
  const reached = new Set<string>();
  const answers = new Map<string, string[]>();
  const sweepPath = async (path: string) => {
    let expanded = [path];
    for (const [, name] of path.matchAll(/:([A-Za-z]+)/gu)) {
      const values = name === undefined ? undefined : parameters[name];
      assert.ok(values !== undefined && values.length > 0, `${path} needs sweep values for :${String(name)}`);
      expanded = expanded.flatMap(candidate => values.map(value => candidate.replace(`:${name}`, encodeURIComponent(value))));
    }
    for (const concrete of expanded) {
      for (const query of queries[path] ?? [""]) {
        const target = query === "" ? concrete : `${concrete}?${query}`;
        const response = await fetch(`${origin}${target}`);
        const body = await response.text();
        inspect(`GET ${target}`, response.status, body);
        if (response.ok && markers.some(marker => body.includes(marker))) reached.add(path);
        answers.set(path, [...answers.get(path) ?? [], `${String(response.status)} ${body.slice(0, 160)}`]);
      }
    }
  };
  for (const path of paths) await sweepPath(path);

  const inspectExports = async () => {
    const searchPage = CrossDateSearchPageSchema.parse(JSON.parse(served.get("GET /api/v1/search?q=")?.body ?? "{}"));
    const selection = { kind: "search", query: { q: "", facets: {} }, snapshot: { ...searchPage.snapshot, generatedAt: searchPage.generatedAt } };
    for (const format of ["csv", "diagnostic"]) {
      const response = await fetch(`${origin}/api/v1/exports/search`, { method: "POST", headers: { origin, "content-type": "application/json" },
        body: JSON.stringify({ format, selection }) });
      const body = await response.text();
      inspect(`POST /api/v1/exports/search ${format}`, response.status, body);
      assert.equal(response.status, 200, `search metadata ${format} export answers: ${body.slice(0, 300)}`);
    }
    const fresh = /"(ap1\.[^"]+)"/u.exec(await (await fetch(`${origin}/api/v1/reports/activity/population?${range}`)).text())?.[1] ?? "absent";
    for (const [target, init] of [
      ["/api/v1/reports/activity/population/selected", { method: "POST", headers: { origin, "content-type": "application/json" },
        body: JSON.stringify({ from: DAY, to: DAY, snapshot: fresh }) }],
      [`/api/v1/reports/activity/population.csv?${range}&snapshot=${fresh}`, { method: "GET" }],
    ] as const) {
      const where = `${init.method} ${target}`;
      const response = await fetch(`${origin}${target}`, init);
      const body = await response.text();
      inspect(where, response.status, body);
      assert.equal(response.status, 200, `${where} answers with the population snapshot: ${body.slice(0, 300)}`);
    }
  };
  await inspectExports();

  const assertCaptureResponses = () => {
    assert.equal(served.get(`GET /api/v1/diagnostic-bundles/${REGISTERED_BUNDLE}/manifest`)?.status, 200, "the registered run's bundle manifest is served");
    assert.equal(served.get(`GET /api/v1/diagnostic-bundles/${RETIRED_BUNDLE}/manifest`)?.status, 404, "the retired run's bundle manifest is refused");
    const attachment = "/api/v1/diagnostic-bundles/:bundleId/attachments/:artifactId";
    assert.deepEqual(served.get(`GET /api/v1/diagnostic-bundles/${REGISTERED_BUNDLE}/attachments/${sharedArtifactId}`), { status: 200, body: SCREENSHOT.toString() });
    reached.add(attachment);
    assert.equal(served.get(`GET /api/v1/diagnostic-bundles/${RETIRED_BUNDLE}/attachments/${sharedArtifactId}`)?.status, 404);
    assert.equal(served.get(`GET /api/v1/diagnostic-bundles/${RETIRED_OPERATION_BUNDLE}/attachments/${retiredArtifactId}`)?.status, 404);
    assert.deepEqual(served.get(`GET /artifacts/v1/${sharedArtifactId}`), { status: 200, body: SCREENSHOT.toString() });
    assert.equal(served.get(`GET /artifacts/v1/${retiredArtifactId}`)?.status, 404);

    const capturesFor = (runId: string) => {
      const response = served.get(`GET /api/v1/runs/${runId}/captures`);
      assert.ok(response?.status === 200);
      const section = RunDetailSectionResponseSchema.parse(JSON.parse(response.body));
      assert.equal(section.section, "captures");
      return section;
    };
    const retiredCaptures = capturesFor(retiredRunId);
    assert.deepEqual(Object.fromEntries(retiredCaptures.payload.artifacts.map(({ artifact, origins }) => [artifact.artifactId, origins])), {
      [sharedArtifactId]: [{ bundleId: RETIRED_BUNDLE, originKind: "operator-request" }],
      [retiredArtifactId]: [{ bundleId: RETIRED_OPERATION_BUNDLE, originKind: "operator-request" }],
    });
    assert.deepEqual(capturesFor(registered.envelope.runId).payload.artifacts[0]?.origins, [{ bundleId: REGISTERED_BUNDLE, originKind: "operator-request",
      capturedAt: NOW, browserCapture: { nodeId: "searching", attempt: 1, sessionId: CAPTURE_SESSION } }]);
    const retiredStreamCaptures = envelopesOf(streamBody).flatMap(frame => {
      if (frame.type !== "snapshot" && frame.type !== "change") return [];
      const message = DashboardStreamEnvelopeSchema.parse(JSON.parse(frame.text));
      assert.ok(message.type === "snapshot" || message.type === "change");
      return message.rows.flatMap(row => row.model === "run-panel" && row.key === retiredRunId && row.value.state === "available"
        ? row.value.sections.filter(section => section.section === "captures") : []);
    });
    assert.ok(retiredStreamCaptures.length > 0, "SSE serves the retired run's capture section");
    for (const section of retiredStreamCaptures) assert.deepEqual(section, retiredCaptures);
  };
  assertCaptureResponses();

  assertBulkNotice(streamBody, served, registered.envelope.runId, retiredRunId);
  assert.deepEqual(leaks, [], "a retired run's stored values never reach a served body");
  const unreached = paths.filter(path => /:(?:runId|commandId|notificationId|bundleId)\b/u.test(path) && !reached.has(path));
  assert.deepEqual(unreached.toSorted((a, b) => a.localeCompare(b)), Object.keys(UNREACHED_BY_FIXTURE).filter(path => paths.includes(path)).toSorted((a, b) => a.localeCompare(b)),
    `every run, command and notification route reaches its registered fixture: ${JSON.stringify(Object.fromEntries(unreached.map(path => [path, answers.get(path)?.slice(0, 3)])))}`);
  for (const query of ["sweepsentinel", RETIRED_WORKFLOW, "sweepsentinel&scope=subject"]) {
    const response = served.get(`GET /api/v1/search?q=${query}`);
    assert.ok(response?.status === 200, `search for ${query} answers`);
    assert.ok(!response.body.includes(retiredRunId) && response.body.includes('"totalMatches":0'), `withheld text never matches the retired run: ${response.body.slice(0, 300)}`);
  }
  for (const where of [`GET /api/v1/dashboard?day=${DAY}`, `GET /api/v1/runs/${retiredRunId}`, "GET /api/v1/search?q=", `GET /api/v1/reports/activity?${range}`]) {
    const response = served.get(where);
    assert.ok(response, `${where} was requested`);
    assert.equal(response.status, 200, `${where}: ${response.body.slice(0, 500)}`);
    assert.ok(response.body.includes(retiredRunId), `${where} serves the retired run`);
  }
  assert.ok(served.get(`GET /api/v1/dashboard?day=${DAY}`)?.body.includes(ended.envelope.runId), "the dashboard serves the terminal retired run");
});
