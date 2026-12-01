import assert from "node:assert/strict";
import { afterEach, it, vi } from "vitest";
import { rebuildRuntimeIsolation } from "../../../../../src/backend/app/config/runtime-isolation.js";
import * as notificationInbox from "../../../../../src/backend/runs/notifications/inbox.js";
import { runQueuedSpanEvent } from "../../../../../src/backend/runs/commands/run-queued-span.js";
import { SectionNameSchema } from "../../../../../src/backend/runs/queries/run-read.js";
import * as api from "../../../../../src/backend/transports/http/routes/api.js";
import { createTimelineEmitter } from "../../../../../src/backend/storage/events/timeline-emitter.js";
import { searchPartitionDay } from "../../../../../src/models/dashboard/search-calendar.js";
import { RunRecordSchema, type RunRecord } from "../../../../../src/models/run/record.js";
import { SearchPersonOrgOutputSchema } from "../../../../../src/models/systems/ucpath/search-person-org.js";
import { deriveSchemaHash } from "../../../../../src/models/validation/schema-bound-value.js";
import { RunCheckpointRecordSchema } from "../../../../../src/models/workflow/checkpoint.js";
import { LOCAL_OPERATOR_ACTOR_ID } from "../../../../../src/rules/identity/ids.js";
import { manualClock } from "../../../../../src/rules/time/clock.js";
import { HASH_A, NOW, UUID_5 } from "../../../../support/fixtures/phase1c-contract-fixtures.js";
import { healthyRuntimePreflightRunners } from "../../../../support/fixtures/preflight-seams.js";
import { admitFixtureSlot } from "../../../../support/fixtures/run-lifecycle-fixtures.js";
import { releaseAdmissionFixtures } from "../../../../support/helpers/admission-fixture.js";
import { createDashboardPortTestWorld } from "../../../../support/helpers/backend/dashboard-port-world.js";
import { runRecordOf, uuidOf } from "../../../../support/helpers/backend/dashboard-harness.js";
import { personLookupQueuedRun } from "../../../../support/helpers/phase1f-executor-harness.js";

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
const APPLIED_GATE = uuidOf(931), REFUSED_GATE = uuidOf(932);

function gateCommand(commandId: string, runId: string) {
  return { commandId, requestedAt: NOW, requestedBy: "local-operator", source: "dashboard", family: "gate", type: "resolve-gate",
    target: { runId, gateId: GATE, expectedVersion: 1 }, payload: { result: { schemaHash: HASH_A, value: GATE_VALUE } } };
}

/** One registered run and one run of a workflow this build lacks, its subject, admission, start plan, gate and worker pool planted. */
function seedMixedRuns(database: import("../../../../../src/backend/storage/sqlite/authority-database.js").AuthorityDatabase,
  clock: ReturnType<typeof manualClock>, config: Readonly<{ configFingerprint: string; configSnapshotId: string }>) {
  const withConfig = (run: RunRecord, input = run.input) => RunRecordSchema.parse({ ...run, input,
    envelope: { ...run.envelope, configFingerprint: config.configFingerprint, configSnapshotId: config.configSnapshotId } });
  const seed = RunRecordSchema.parse(personLookupQueuedRun());
  const registered = withConfig(seed, { ...seed.input, workbookReferences: [] });
  const base = runRecordOf({ seed: 921, workflow: RETIRED_WORKFLOW, enqueuedAt: NOW });
  const retired = withConfig(base, { ...base.input, raw: { emplId: INPUT_ID },
    parsed: { ...base.input.parsed, value: { mode: "search", crmCheck: true, emplId: INPUT_ID, keepNonHdh: false, includeCrmDates: false } } });
  const { runId, itemId, attempt, descriptorVersion, contractFingerprint } = retired.envelope;
  database.registerRunSearchDeclarations([{ workflow: RETIRED_WORKFLOW, version: descriptorVersion, contractFingerprint,
    subjectProjection: { nodeId: "searching", fieldPath: "selection.selected.name" } }]);
  const selected = { emplId: INPUT_ID, name: SUBJECT, department: "Sweepsentinel Department", jobTitle: "Sweepsentinel Role", employeeStatus: "active",
    hrStatus: "Active", startDate: "", effectiveDate: "", terminationDate: "", terminationReason: "", hdh: true };
  const value = SearchPersonOrgOutputSchema.parse({ results: [selected], selection: { status: "resolved", selected, candidateEids: [INPUT_ID] } });
  database.withAuthorityTransaction(repositories => {
    for (const run of [registered, retired]) assert.equal(repositories.runs.enqueue(run).state, "inserted");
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
    admitFixtureSlot(repositories, RETIRED_WORKFLOW, 1, NOW);
  });
  const timeline = createTimelineEmitter({ repository: database.authority.timelineEvents, clock, pid: 4242 });
  timeline.emit(runQueuedSpanEvent({ run: registered, actorId: LOCAL_OPERATOR_ACTOR_ID, title: "Registered fixture run" }));
  timeline.emit(runQueuedSpanEvent({ run: retired, actorId: LOCAL_OPERATOR_ACTOR_ID, title: TITLE, subtitle: SUBTITLE }));
  return { registered, retired };
}

/** Read the dashboard stream until `done` holds for what arrived, or the deadline passes. */
async function readStream(url: string, done: (text: string) => boolean, afterOpen: () => Promise<void>): Promise<string> {
  const abort = new AbortController();
  const deadline = setTimeout(() => abort.abort(), 20_000);
  let text = "";
  try {
    const response = await fetch(url, { signal: abort.signal });
    assert.equal(response.status, 200);
    assert.ok(response.body);
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let opened = false;
    while (!done(text)) {
      const chunk = await reader.read().catch((error: unknown) => {
        if (abort.signal.aborted) return { done: true as const, value: undefined };
        throw error;
      });
      if (chunk.done) break;
      text += chunk.value;
      if (!opened) { opened = true; await afterOpen(); }
    }
    await reader.cancel().catch(() => undefined);
    return text;
  } finally {
    clearTimeout(deadline);
    abort.abort();
  }
}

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
  const { database } = owner.selectedContext(token);
  const config = database.authority.runtimeConfig.get();
  assert.ok(config);
  const { registered, retired } = seedMixedRuns(database, clock, config);
  const retiredRunId = retired.envelope.runId;
  const origin = `http://127.0.0.1:${String(runtime.port)}`;
  const leaks: string[] = [];
  const served = new Map<string, { status: number; body: string }>();
  const inspect = (where: string, status: number, body: string) => {
    served.set(where, { status, body });
    const match = SENTINELS.exec(body);
    if (match !== null) leaks.push(`${where} (${String(status)}) serves "${match[0]}"`);
  };

  const publications = (text: string) => text.match(/notification-publication/gu)?.length ?? 0;
  let owed: number | undefined;
  const notified = async () => {
    owed = publications(served.get("stream")?.body ?? "") + 2;
    const opened = await inbox?.publish({ kind: "gate-opened", runId: retiredRunId, workflowId: RETIRED_WORKFLOW, gateId: GATE });
    const refusedNotice = await inbox?.publish({ kind: "command-refused", commandId: REFUSED_GATE, outcome: "rejected" });
    assert.ok(opened && refusedNotice);
  };
  const notificationsListed = () => {
    const listed = served.get("stream")?.body ?? "";
    return owed !== undefined && listed.includes(retiredRunId) && publications(listed) >= owed;
  };
  const streamBody = await readStream(`${origin}/events/v1?topics=dashboard-day:${DAY},run:${retiredRunId}`, text => {
    served.set("stream", { status: 200, body: text });
    return notificationsListed();
  }, notified);
  inspect("GET /events/v1", 200, streamBody);
  assert.ok(notificationsListed(), "the stream carries the day snapshot and both retired-run publications");

  const notifications: unknown = await (await fetch(`${origin}/api/v1/notifications`)).json();
  const notificationIds = [...JSON.stringify(notifications).matchAll(/"notificationId":"([^"]+)"/gu)].map(([, id]) => id);
  assert.ok(notificationIds.length >= 2, "the inbox lists the retired run's notices");
  const population: unknown = await (await fetch(`${origin}/api/v1/reports/activity/population?from=${DAY}&to=${DAY}`)).json();
  const populationToken = /"token":"([^"]+)"/u.exec(JSON.stringify(population))?.[1] ?? "absent";

  const parameters: Readonly<Record<string, readonly string[]>> = {
    runId: [retiredRunId, registered.envelope.runId],
    section: SectionNameSchema.options,
    notificationId: notificationIds,
    commandId: [REFUSED_GATE, APPLIED_GATE],
    sessionId: [UUID_5], libraryId: [UUID_5], versionId: [UUID_5], version: ["1"], attemptId: [UUID_5], conversationId: [UUID_5],
    bundleId: [UUID_5], artifactId: [UUID_5], operationId: [UUID_5], sourcePage: ["1"],
  };
  const range = `from=${DAY}&to=${DAY}`;
  const queries: Readonly<Record<string, readonly string[]>> = {
    "/api/v1/dashboard": [`day=${DAY}`],
    "/api/v1/search": ["q=", `q=${retiredRunId}&scope=run`, "q=sweepsentinel"],
    "/api/v1/calendar": [`month=${DAY.slice(0, 7)}&day=${DAY}`],
    "/api/v1/reports/activity": [range],
    "/api/v1/reports/activity/population": [range],
    "/api/v1/reports/activity/population/selected": [`${range}&snapshot=${populationToken}`],
    "/api/v1/reports/activity/population.csv": [`${range}&snapshot=${populationToken}`],
    "/api/v1/runs/:runId/log-search": ["q=sweepsentinel", "q=retired"],
    "/api/v1/runs/:runId/rerun-values": ["expectedVersion=1"],
    "/api/v1/runs/:runId/ocr/pages/:sourcePage": ["revision=1"],
  };
  // The route table, not a hand list: a GET added later is swept by construction.
  const paths = [...new Set(app.routes.filter(route => route.method === "GET" && route.path !== "/events/v1").map(route => route.path))];
  assert.ok(paths.length > 40, `the sweep enumerates the composed route table (${String(paths.length)} GETs)`);
  for (const path of paths) {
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
        inspect(`GET ${target}`, response.status, await response.text());
      }
    }
  }

  assert.deepEqual(leaks, [], "a retired run's stored values never reach a served body");
  for (const where of [`GET /api/v1/dashboard?day=${DAY}`, `GET /api/v1/runs/${retiredRunId}`, "GET /api/v1/search?q=", `GET /api/v1/reports/activity?${range}`]) {
    const response = served.get(where);
    assert.ok(response, `${where} was requested`);
    assert.equal(response.status, 200, `${where}: ${response.body.slice(0, 500)}`);
    assert.ok(response.body.includes(retiredRunId), `${where} serves the retired run`);
  }
});
