import assert from "node:assert/strict";
import { ownedChildFailures, startOwnedChild } from "../../../../support/helpers/owned-child.js";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { lstatSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "vitest";
import { z } from "zod";
import { reserveSeededFolders, validateSeededStoreDirectory } from "../../../../../src/backend/app/config/launch-workspace.js";
import { RuntimeAlreadyRunningError, RuntimeLifetimeLock } from "../../../../../src/backend/storage/admission/lifetime-lock.js";
import { ApplicationLifecycleSchema } from "../../../../../src/models/dashboard/application-lifecycle.js";
import { AssistantActivityWireSchema, AssistantHistoryWireSchema, AssistantM1ConversationWireSchema, AssistantModelPreferenceViewSchema } from "../../../../../src/models/dashboard/assistant.js";
import { ChatGptAccountStatusSchema } from "../../../../../src/models/dashboard/chatgpt-account.js";
import { DashboardEnvironmentSchema } from "../../../../../src/models/dashboard/environment.js";
import { DailyRecordsWireSchema } from "../../../../../src/models/dashboard/daily-records.js";
import { WorkflowExplorerWireSchema } from "../../../../../src/models/dashboard/explorer.js";
import { DashboardDayWireSchema, type QueueSurfaceWire } from "../../../../../src/models/dashboard/projection.js";
import { RerunValuesResponseSchema } from "../../../../../src/models/dashboard/rerun-values.js";
import { searchPartitionDay } from "../../../../../src/models/dashboard/search-calendar.js";
import { EditableSettingsWireSchema, LaunchSettingsWireSchema } from "../../../../../src/models/dashboard/settings-editor.js";
import { DashboardStreamEnvelopeSchema } from "../../../../../src/models/dashboard/subscription.js";
import { WorkbookLibraryCatalogSchema } from "../../../../../src/models/dashboard/workbook-library.js";
import { DASHBOARD_UNHANDLED_ERROR } from "../../../../../src/models/events/debug-report.js";
import { ProfileDuoKeysReadSchema, PublicProfileStateSchema } from "../../../../../src/models/profiles/public-profile.js";
import { DISPOSABLE_PROFILE_WORKSPACE_ENV, RUNTIME_PROFILE_ENV, windowsLocalApplicationData, workerBootstrapEnvironment } from "../../../../../src/models/config/secrets.js";
import { createDashboardClient } from "../../../../../src/dashboard/client/index.js";
import { projectRunLogs, readRunLogs } from "../../../../../src/dashboard/state/run-log-adapter.js";
import { previewRerunSeedPath } from "./preview-rerun-seed.js";
import type { SampleReader } from "./seeded-timelines.js";

function thrown(value: unknown): Error {
  return value instanceof Error ? value : new Error("seeded did not become ready", { cause: value });
}

function storeFiles(root: string): Record<string, string> {
  return Object.fromEntries(readdirSync(root, { recursive: true }).map(String).sort().map(name => {
    const path = join(root, name);
    return [name, lstatSync(path).isFile() ? createHash("sha256").update(readFileSync(path)).digest("hex") : "directory"];
  }));
}

const BoundPort = z.number().int().positive().max(65535);
const SeededReady = z.strictObject({ type: z.literal("hrauto-dashboard-ready"), backendPort: BoundPort, lockPort: BoundPort });

const seededEntry = 'import { runEphemeralSeeded } from "./src/backend/app/bootstrap/seeded-dashboard.ts"; await runEphemeralSeeded(process.argv[1]);';

type Cleanup = () => void | Promise<number>;
type SeededOptions = { entry?: string; reserve?: typeof reserveSeededFolders; remove?: (directory: string) => void; seedLaunch?: typeof startOwnedChild };
type Seed = (scenario: string, seedScript?: string) => Promise<void>;

function removeSeed(directory: string) {
  rmSync(directory, { recursive: true, force: true });
}

function appendNewFailures(failures: unknown[], error: unknown) {
  for (const failure of ownedChildFailures(error)) if (!failures.includes(failure)) failures.push(failure);
}

async function withSeeded(
  run: (start: () => ReturnType<typeof startSeeded>, directory: string, seed: Seed) => Promise<void>,
  options: SeededOptions = {},
) {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), "relay-seeded-reads-"));
  const cleanups: Cleanup[] = [];
  const pending = new Set<symbol>();
  cleanups.push(() => { if (!pending.size) (options.remove ?? removeSeed)(directory); });
  const failures: unknown[] = [];
  const seed: Seed = (scenario, seedScript) => seedStore({ scenario, directory, seedScript, launch: options.seedLaunch }, { cleanups, pending });
  try { await run(() => startSeeded(directory, { cleanups, pending }, options), directory, seed); }
  catch (error) { failures.push(...ownedChildFailures(error)); }
  for (const cleanup of cleanups.reverse()) {
    try { await cleanup(); }
    catch (error) { appendNewFailures(failures, error); }
  }
  if (failures.length) throw new AggregateError(failures, "seeded case failed", { cause: failures[1] ?? failures[0] });
}

type SeededCleanup = { cleanups: Cleanup[]; pending: Set<symbol> };

async function launchSeeded(directory: string, { cleanups, pending }: SeededCleanup, { entry = seededEntry, reserve = reserveSeededFolders }: SeededOptions) {
  validateSeededStoreDirectory(directory);
  const env = { ...workerBootstrapEnvironment(), [RUNTIME_PROFILE_ENV]: "development", [DISPOSABLE_PROFILE_WORKSPACE_ENV]: undefined,
    ...(process.platform === "win32" ? { LOCALAPPDATA: windowsLocalApplicationData() } : {}) };
  const release = reserve({ storeDirectory: directory, backendPort: 0, lockPort: 0, frontendPort: 0 }, randomUUID());
  const token = Symbol();
  pending.add(token);
  cleanups.push(() => { if (!pending.has(token)) release(); });
  let ports: z.infer<typeof SeededReady> | undefined;
  const owned = await startOwnedChild({
    command: process.execPath, args: ["--conditions=development", "--import", "tsx", "--input-type=module", "-e", entry, directory],
    env, stdio: "ipc", readyMs: 30_000, stopMs: 5_000, skipTerm: true, reportForcedStop: true,
    async ready(child, signal) {
      child.stdout.pipe(process.stdout, { end: false });
      child.stderr.pipe(process.stderr, { end: false });
      ports = SeededReady.parse((await once(child, "message", { signal }))[0]);
    },
    release() { pending.delete(token); },
  });
  const stop = async () => {
    await owned.stop();
    return 0;
  };
  cleanups.push(stop);
  assert.ok(ports);
  return { ports, stop };
}

type SeedRequest = { scenario: string; directory: string; seedScript?: string; launch?: typeof startOwnedChild };

async function seedStore({ scenario, directory, seedScript = "scripts/seeds/scenarios.ts", launch = startOwnedChild }: SeedRequest, { pending }: SeededCleanup): Promise<void> {
  const token = Symbol();
  pending.add(token);
  const closed = Promise.withResolvers<void>();
  const owned = await launch({
    command: process.execPath, args: ["--conditions=development", "--import", "tsx", seedScript, scenario, directory],
    env: { ...process.env, [RUNTIME_PROFILE_ENV]: "development" }, readyMs: 30_000, stopMs: 5_000,
    async ready(child) {
      child.stdout.pipe(process.stdout, { end: false });
      child.stderr.pipe(process.stderr, { end: false });
      child.once("close", () => closed.resolve());
    },
    release() { pending.delete(token); },
  });
  await closed.promise;
  await owned.stop();
}

async function assertSeededPortsHeld({ backendPort, lockPort }: { backendPort: number; lockPort: number }) {
  assert.notEqual(backendPort, lockPort);
  for (const port of [backendPort, lockPort]) {
    await assert.rejects(async () => {
      const competitor = await RuntimeLifetimeLock.acquire(port);
      await competitor.close();
    }, RuntimeAlreadyRunningError);
  }
}

async function startSeeded(directory: string, cleanup: SeededCleanup, options: SeededOptions) {
  const deadline = Date.now() + 30_000;
  const { ports, stop } = await launchSeeded(directory, cleanup, options);
  await assertSeededPortsHeld(ports);
  const base = `http://127.0.0.1:${String(ports.backendPort)}`;
  const read = async (path: string) => {
    const response = await fetch(base + path);
    if (response.status !== 200) assert.fail(`${path}: HTTP ${String(response.status)} ${await response.text()}`);
    return await response.json() as unknown;
  };
  let last: unknown;
  while (Date.now() < deadline) {
    try {
      await read("/api/v1/profile/state");
      return { base, read, stop };
    }
    catch (error) {
      last = error;
      await new Promise(resolve => setTimeout(resolve, 200));
    }
  }
  throw thrown(last);
}

it("reads the complete notification event when its status spans chunks", async () => {
  const start = 'data: {"model":"notification-status",';
  const end = '"value":{"state":"available","value":{"state":"ready","pending":0}}}\n\n';
  const events = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of [start, end]) controller.enqueue(new TextEncoder().encode(chunk));
      controller.close();
    },
  });
  assert.equal(await readEventStream(events.getReader()), start + end);
});

async function readEventStream(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<string> {
  const decoder = new TextDecoder();
  let stream = "";
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) throw new Error("stream closed before the notification event completed");
    stream += decoder.decode(chunk.value, { stream: true });
    const model = stream.indexOf('"model":"notification-status"');
    if (model !== -1 && stream.indexOf("\n\n", model) !== -1) return stream;
  }
}

async function refusalCode(response: Response): Promise<string> {
  const body: unknown = await response.json();
  return typeof body === "object" && body !== null && "code" in body && typeof body.code === "string" ? body.code : "";
}

async function assertRerunWithUnknownBrowserMode(read: (path: string) => Promise<unknown>): Promise<void> {
  for (let offset = 1; offset <= 6; offset += 1) {
    const day = searchPartitionDay(new Date(Date.now() - offset * 86_400_000));
    const queue = DashboardDayWireSchema.parse(await read(`/api/v1/dashboard?day=${day}`));
    const source = queue.queueSurfaces.find(row => row.status === "cancelled" && row.workflowId === "person-lookup");
    if (source === undefined) continue;
    const response = RerunValuesResponseSchema.parse(await read(`/api/v1/runs/${source.runId}/rerun-values?expectedVersion=${String(source.rowRevision)}`));
    assert.ok(response.state === "available");
    assert.equal(response.snapshot.source.browserMode, undefined);
    return;
  }
  throw new Error("seeded did not serve the historical cancelled Person Lookup run");
}

async function notificationStatus(base: string, day: string): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => { controller.abort(); }, 8_000);
  const events = await fetch(`${base}/events/v1?topics=${encodeURIComponent(`dashboard-day:${day}`)}`, { signal: controller.signal });
  assert.equal(events.status, 200);
  const reader = events.body?.getReader();
  assert.ok(reader);
  let stream = "";
  try { stream = await readEventStream(reader); }
  catch (error) { if (!controller.signal.aborted) throw thrown(error); }
  finally {
    clearTimeout(timer);
    await reader.cancel().catch(() => undefined);
  }
  return stream;
}

function sampleReader(base: string, queue: readonly QueueSurfaceWire[]): SampleReader {
  const client = createDashboardClient({ baseUrl: base });
  return async (workflow, status) => {
    const row = queue.find(candidate => candidate.workflowId === workflow && candidate.status === status && candidate.operatorWait.state === "absent");
    assert.ok(row, `${workflow} ${status}`);
    const snapshot = await readRunLogs(client, { row, workflowLabel: workflow }, new AbortController().signal);
    return { row, snapshot, ...projectRunLogs(snapshot, client) };
  };
}

async function assertRunningSamples(sample: SampleReader) {
  const { rowPresentation } = await import("../../../../../src/dashboard/surfaces/queue/queue-row-model.js");
  const running = [
    ["person-lookup", 2, 4], ["ucpath-transaction-lookup", 1, 1], ["onbase-lookup", 1, 1], ["separations", 2, 7], ["i9-check-start", 2, 4],
    ["onboarding", 5, 7], ["work-study", 1, 2], ["emergency-contact", 1, 2], ["oath-signature", 2, 3], ["oath-upload", 1, 3],
  ] as const;
  for (const [workflow, current, total] of running) {
    const { row, timeline } = await sample(workflow, "running");
    assert.equal(rowPresentation(row).steps?.count, `${String(current)} of ${String(total)}`, workflow);
    assert.deepEqual(row.pipeline.flatMap((step, i) => step.state === "active" ? [i + 1] : []), [current], workflow);
    assert.deepEqual(timeline.flatMap((step, i) => step.state === "active" ? [i + 1] : []), [current], workflow);
    assert.equal(timeline[current - 1].substeps.filter(step => step.state === "active").length, 1, workflow);
  }
}

async function assertCompletedOnboarding(sample: SampleReader) {
  const { row, snapshot, timeline } = await sample("onboarding", "done");
  assert.deepEqual(row.pipeline.map(step => step.state), ["done", "done", "done", "done", "done", "pending", "pending"]);
  assert.deepEqual(timeline.map(step => step.state), ["completed", "completed", "completed", "completed", "completed", "pending", "pending"]);
  assert.deepEqual(timeline.slice(4).map(stage => stage.substeps.map(step => [step.id, step.state])), [
    [["write-plan", "completed"], ["reference-fields-write-plan", "skipped"], ["reference-field-review-write-plan", "skipped"], ["i9-route", "completed"],
      ["i9-profile-plan", "completed"], ["i9-profile-save", "skipped"], ["i9-remote-create", "skipped"]],
    [["hire-create", "skipped"], ["hire-receipt", "skipped"], ["reference-fields-hire-receipt", "skipped"], ["reference-field-review-hire-receipt", "skipped"],
      ["concurrent-hire-create", "pending"], ["concurrent-hire-receipt", "pending"], ["reference-fields-concurrent-hire-receipt", "pending"]],
    [["master-results", "skipped"], ["concurrent-master-results", "pending"]],
  ]);
  const unselected = snapshot.detail.timeline.events.filter(event => event.notRun.state === "present" && event.notRun.reason === "branch-not-selected");
  assert.deepEqual(unselected.map(event => event.native?.nodeId).sort(), ["hire-create", "hire-receipt", "i9-profile-save", "i9-remote-create", "master-results",
    "reference-field-review-hire-receipt", "reference-fields-hire-receipt"]);
}

const exitFailureEntry = `
  process.once("message", message => {
    if (message === "stop") process.once("exit", code => { if (code === 0) process.exitCode = 17; });
  });
  ${seededEntry}
`;

function failingRelease(error: Error): typeof reserveSeededFolders {
  return (seeded, nonce) => {
    const release = reserveSeededFolders(seeded, nonce);
    return () => {
      release();
      throw error;
    };
  };
}

it("gives a silent seeded dashboard five seconds after stop and retains its forced exit before removal", async () => {
  const entry = `
    import { writeFileSync } from "node:fs";
    import { join } from "node:path";
    process.on("message", message => {
      if (message === "stop") writeFileSync(join(process.argv[1], "stop"), String(Date.now()));
    });
  `;
  let elapsed = 0;
  await assert.rejects(withSeeded(async start => { await start(); }, {
    entry,
    remove(directory) {
      try { elapsed = Date.now() - Number(readFileSync(join(directory, "stop"), "utf8")); }
      finally { removeSeed(directory); }
    },
  }), (error: unknown) => {
    assert.ok(error instanceof AggregateError);
    assert.equal(error.errors.length, 2);
    assert.ok(error.errors[0] instanceof Error);
    assert.ok(error.errors[1] instanceof Error);
    assert.match(error.errors[1].message, /SIGKILL/u);
    assert.equal(error.cause, error.errors[1]);
    assert.ok(elapsed >= 4_950, String(elapsed));
    return true;
  });
}, 60_000);

it("preserves operation and fixture aggregates as individual failures", async () => {
  const operation = new AggregateError([new Error("read")], "Child failed");
  const fixture = new AggregateError([new Error("remove")], "Child failed");
  await assert.rejects(withSeeded(async () => { throw operation; }, {
    remove(directory) {
      removeSeed(directory);
      throw fixture;
    },
  }), (error: unknown) => {
    assert.ok(error instanceof AggregateError);
    assert.equal(error.errors.length, 2);
    assert.equal(error.errors[0], operation);
    assert.equal(error.errors[1], fixture);
    return true;
  });
});

it.each(["exit", "stalled child", "exit and release failure"] as const)(
  "retains invalid readiness and the child exit status after IPC shutdown with %s", async scenario => {
    const entry = `
      const send = process.send.bind(process);
      process.send = message => send({ ...message, lockPort: 0 });
      ${exitFailureEntry}
      ${scenario === "stalled child" ? 'process.removeAllListeners("message"); setTimeout(() => process.exit(18), 15_000);' : ""}
    `;
    const releaseError = new Error("seeded folder release denied");
    const reserve = scenario === "exit and release failure" ? failingRelease(releaseError) : reserveSeededFolders;
    await assert.rejects(withSeeded(async start => { await start(); }, { entry, reserve }), (error: unknown) => {
      assert.ok(error instanceof AggregateError);
      assert.equal(error.errors.length, scenario === "exit and release failure" ? 3 : 2);
      const readiness: unknown = error.errors[0];
      assert.ok(readiness instanceof z.ZodError);
      assert.deepEqual(readiness.issues.map(issue => issue.path), [["lockPort"]]);
      assert.equal(error.cause, error.errors[1]);
      const cleanup: unknown = error.errors[1];
      assert.ok(cleanup instanceof Error);
      assert.match(cleanup.message, scenario === "stalled child" ? /SIGKILL/u : /code 17/u);
      if (scenario === "exit and release failure") assert.equal(error.errors[2], releaseError);
      return true;
    });
  });

it("keeps the read assertion, failed exit and seed removal failure in order", async () => {
  const removal = new Error("seed removal denied");
  await assert.rejects(withSeeded(async start => {
    const seeded = await start();
    assert.equal(await seeded.read("/api/v1/profile/state"), null, "injected read failure");
  }, { entry: exitFailureEntry, remove(directory) {
    removeSeed(directory);
    throw removal;
  } }), (error: unknown) => {
    assert.ok(error instanceof AggregateError);
    assert.equal(error.errors.length, 3);
    const primary: unknown = error.errors[0];
    assert.ok(primary instanceof assert.AssertionError && primary.message.includes("injected read failure"));
    assert.ok(error.errors[1] instanceof Error && error.errors[1].message.includes("code 17"));
    assert.equal(error.errors[2], removal);
    return true;
  });
});

it("reports reservation release failure after both refused and successful spawn", async () => {
  const release = new Error("reservation release denied");
  const reserve = failingRelease(release);
  const run = (entry: string) => withSeeded(async start => { await start(); }, { entry, reserve });
  await assert.rejects(run("\0"), (error: unknown) => {
    assert.ok(error instanceof AggregateError);
    assert.equal(error.errors.length, 2);
    const refusal: unknown = error.errors[0];
    assert.ok(refusal instanceof TypeError && refusal.message.includes("null bytes"));
    assert.equal(error.errors[1], release);
    return true;
  });
  await assert.rejects(run(seededEntry), { errors: [release] });
});

it("serves everyday settings, library, explorer, assistant, notices and rerun without writing", () =>
  withSeeded(async (start, directory, seed) => {
    await seed("everyday");
    const seeded = await start();
    const before = storeFiles(directory);
    const { base, read } = seeded;
    assert.deepEqual(DashboardEnvironmentSchema.parse(await read("/api/v1/environment")), { kind: "installed", profile: "development", scenario: "everyday" });
    const expectedPreflight = { state: "unavailable", code: "PREFLIGHT_SAMPLE_READ_ONLY",
      reason: "This sample dashboard is read-only. Open an installed Relay profile to check readiness and start a run." };
    assert.deepEqual(await read("/api/v1/preflight"), expectedPreflight);
    const preflightPath = (workflowId: string) => `/api/v1/preflight?selection=${encodeURIComponent(JSON.stringify({ workflowId }))}`;
    assert.deepEqual(await read(preflightPath("person-lookup")), expectedPreflight);
    assert.deepEqual(await read(preflightPath("unknown-workflow")), { state: "unavailable", code: "PREFLIGHT_READ_FAILED",
      reason: "Preflight workflow is not registered." });
    const lifecycle = ApplicationLifecycleSchema.parse(await read("/api/v1/application-lifecycle"));
    assert.equal(lifecycle.state, "ready");
    const reported = await fetch(`${base}/api/v1/debug/errors`, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ reportId: "00000000-0000-4000-8000-000000000001", clientId: "seeded", release: "seeded",
        route: "/settings", surface: "settings", code: DASHBOARD_UNHANDLED_ERROR, message: "seeded" }) });
    assert.equal(reported.status, 202);
    assert.deepEqual(await reported.json(), { state: "not-recorded", reason: "seeded" });
    const settings = EditableSettingsWireSchema.parse(await read("/api/v1/settings/editable"));
    assert.equal(settings.protectedSettings.state, "available");
    if (settings.protectedSettings.state === "available") {
      assert.equal(settings.protectedSettings.entries.ucpathUserId, undefined);
      assert.equal(settings.protectedSettings.entries.ucpathPassword, undefined);
    }
    const launch = LaunchSettingsWireSchema.parse(await read("/api/v1/settings/editable?view=launch"));
    assert.equal(launch.runtimeStatus.state, "current");
    assert.deepEqual(launch.protectedSettings, { state: "available", entries: [
      { name: "ucpathUserId", present: false },
      { name: "ucpathPassword", present: false },
      { name: "sharepointOnboardingRosterUrl", present: false },
    ] });
    const duo = ProfileDuoKeysReadSchema.parse(await read("/api/v1/profile/account/duo-keys"));
    assert.deepEqual(duo.snapshot.keys, []);
    const account = ChatGptAccountStatusSchema.parse(await read("/api/v1/settings/chatgpt-account"));
    assert.equal(account.account.state, "signed-out");
    const preference = AssistantModelPreferenceViewSchema.parse(await read("/api/v1/assistant/model-preference"));
    assert.equal(preference.preference.slug, "gpt-6.1-sol");
    const history = AssistantHistoryWireSchema.parse(await read("/api/v1/assistant/history"));
    const chat = history.chats[0];
    assert.ok(chat);
    const conversation = AssistantM1ConversationWireSchema.parse(await read(`/api/v1/assistant/conversations/${chat.id}`));
    assert.equal(conversation.title, chat.title);
    assert.ok(conversation.messages.length > 0);
    const activity = AssistantActivityWireSchema.parse(await read("/api/v1/assistant/activity"));
    assert.equal(activity.day, searchPartitionDay(new Date()));
    assert.ok(activity.rows.some(row => row.label.includes("Proposed")));
    const catalog = WorkbookLibraryCatalogSchema.parse(await read("/api/v1/workbooks/catalog"));
    assert.ok(catalog.some(entry => entry.name === "Sample Work Study Roster.xlsx"));
    for (const body of [
      JSON.stringify({ source: "sharepoint", url: "https://relay-audit-fixture-one-1.sharepoint.com/sites/hr/roster.xlsx", name: "Refused sync" }),
      "{",
    ]) {
      const refused = await fetch(`${base}/api/v1/workbooks/import`, { method: "POST", headers: { "content-type": "application/json" }, body });
      assert.equal(refused.status, 409);
      assert.equal(await refusalCode(refused), "WORKBOOK_SYNC_LINK_REQUIRED");
    }
    const save = await fetch(`${base}/api/v1/workbooks/00000000-0000-4000-8000-000000000099/save`, { method: "POST", body: "{" });
    assert.equal(save.status, 404);
    assert.equal(await refusalCode(save), "ROUTE_NOT_FOUND");
    const picker = await fetch(`${base}/api/v1/settings/path-picker`, { method: "POST", headers: { "content-type": "application/json" }, body: "{" });
    assert.equal(picker.status, 404);
    assert.equal(await refusalCode(picker), "ROUTE_NOT_FOUND");
    const explorer = WorkflowExplorerWireSchema.parse(await read("/api/v1/explorer"));
    assert.ok(explorer.workflows.some(workflow => workflow.id === "person-lookup"));
    const day = searchPartitionDay(new Date());
    const queue = DashboardDayWireSchema.parse(await read(`/api/v1/dashboard?day=${day}`));
    const source = queue.queueSurfaces.find(row => row.status === "done" && row.workflowId === "person-lookup" && row.session.state === "absent");
    const sample = sampleReader(base, queue.queueSurfaces);
    await (await import("./seeded-timelines.js")).assertSeededTimelines(base, sample);
    await assertRunningSamples(sample);
    await assertCompletedOnboarding(sample);
    assert.ok(source, "everyday seeded must have a completed standalone Person Lookup run");
    const rerun = RerunValuesResponseSchema.parse(await read(`/api/v1/runs/${source.runId}/rerun-values?expectedVersion=${String(source.rowRevision)}`));
    assert.equal(rerun.state, "available");
    if (rerun.state === "available") {
      assert.ok(rerun.snapshot.steps.length > 0);
      assert.equal(rerun.snapshot.source.browserMode, "headless");
    }
    const stream = await notificationStatus(base, day);
    assert.match(stream, /"model":"notification-status"/u);
    assert.match(stream, /"state":"ready"/u);
    const line = stream.split("\n").find(value => value.startsWith("data: ") && value.includes('"model":"notification-status"'));
    assert.ok(line);
    const event = DashboardStreamEnvelopeSchema.parse(JSON.parse(line.slice(6)));
    assert.ok(event.type === "snapshot" || event.type === "change");
    const status = event.rows.find(row => row.model === "notification-status");
    assert.ok(status?.value.state === "available");
    assert.equal(status.value.value.state, "ready");
    assert.equal((await fetch(`${base}/api/v1/commands`, { method: "POST" })).status, 404);
    assert.deepEqual(storeFiles(directory), before);
    assert.equal(await seeded.stop(), 0);
    assert.deepEqual(storeFiles(directory), before);
  }), 120_000);

async function readDailyRecordPages(read: (path: string) => Promise<unknown>, day: string) {
  const view = { month: day.slice(0, 7), from: day, to: day };
  const page = async (paging: Record<string, string>) =>
    DailyRecordsWireSchema.parse(await read(`/api/v1/records/daily?${String(new URLSearchParams({ ...view, ...paging }))}`));
  let last = await page({});
  const rows = [...last.rows];
  while (last.nextOffset !== null) {
    assert.equal(last.nextOffset, rows.length);
    last = await page({ offset: String(last.nextOffset), selectionDigest: last.selectionDigest });
    assert.ok(last.rows.length > 0);
    rows.push(...last.rows);
  }
  return { ...last, rows };
}

it("serves a day of sample Records with its workflows, rows and totals and no export", () =>
  withSeeded(async (start, directory, seed) => {
    await seed("everyday");
    const seeded = await start();
    const before = storeFiles(directory);
    const { base, read } = seeded;
    const day = searchPartitionDay(new Date());
    const queue = DashboardDayWireSchema.parse(await read(`/api/v1/dashboard?day=${day}`));
    const source = queue.queueSurfaces.find(row => row.status === "done" && row.workflowId === "person-lookup" && row.session.state === "absent");
    assert.ok(source, "everyday seeded must have a completed standalone Person Lookup run");
    const records = await readDailyRecordPages(read, day);
    assert.deepEqual(records.selection, { from: day, to: day });
    const workbook = records.workflows.find(workflow => workflow.workflowId === "person-lookup");
    assert.equal(workbook?.label, "Person Lookup");
    assert.ok(workbook.days.some(sheet => sheet.day === day));
    assert.ok(records.rows.every(row => row.day === day));
    assert.equal(records.rows.find(row => row.runId === source.runId)?.outcome, "completed");
    const { totals } = records;
    assert.equal(records.nextOffset, null);
    assert.equal(totals.records, records.rows.length);
    assert.equal(totals.identified + totals.unidentified + totals.restricted + totals.olderFormat + totals.notVerified, totals.records);
    assert.equal(totals.distinctPeople, new Set(records.rows.flatMap(row => row.person?.key ?? [])).size);
    const refused = await fetch(`${base}/api/v1/records/daily/export`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    assert.equal(refused.status, 404);
    assert.equal(await refusalCode(refused), "ROUTE_NOT_FOUND");
    const next = searchPartitionDay(new Date(Date.now() + 2 * 86_400_000));
    const future = await fetch(`${base}/api/v1/records/daily?${String(new URLSearchParams({ month: next.slice(0, 7), from: next, to: next }))}`);
    assert.equal(future.status, 409);
    assert.equal(await refusalCode(future), "SECTION_UNAVAILABLE");
    assert.equal(await seeded.stop(), 0);
    assert.deepEqual(storeFiles(directory), before);
  }), 120_000);

it("serves unknown browser mode for a historical run without recorded mode", () =>
  withSeeded(async (start, directory, seed) => {
    await seed("everyday", previewRerunSeedPath);
    const seeded = await start();
    await assertRerunWithUnknownBrowserMode(seeded.read);
    assert.equal(await seeded.stop(), 0);
  }), 120_000);

it("holds the Duo account read when a migration stage is pending and preserves the seed", () =>
  withSeeded(async (start, directory, seed) => {
    await seed("everyday");
    const keys = join(directory, ".tracker", "data", "machine", "credential-keys");
    const head = readdirSync(keys).find(name => name.endsWith(".json"));
    assert.ok(head);
    const stage = join(keys, `.${head.slice(0, -5)}.00000000-0000-4000-8000-0000000000d0.reenrol-head.canonical.tmp`);
    const pending = readFileSync(join(keys, head));
    writeFileSync(stage, pending, { mode: 0o600 });
    const seeded = await start();
    assert.deepEqual(readFileSync(stage), pending);
    const before = storeFiles(directory);
    const response = await fetch(`${seeded.base}/api/v1/profile/account/duo-keys`);
    assert.equal(response.status, 409);
    assert.equal(await refusalCode(response), "CREDENTIAL_OPERATION_PENDING");
    assert.deepEqual(storeFiles(directory), before);
    assert.equal(await seeded.stop(), 0);
    assert.deepEqual(storeFiles(directory), before);
  }), 120_000);

it("accepts the signed-out seeded scenario without signing up a person", () =>
  withSeeded(async (start, directory, seed) => {
    await seed("signed-out");
    const before = storeFiles(directory);
    const seeded = await start();
    const profile = PublicProfileStateSchema.parse(await seeded.read("/api/v1/profile/state"));
    assert.deepEqual(profile, { state: "signed-out", signUpRequired: true });
    assert.deepEqual(DashboardEnvironmentSchema.parse(await seeded.read("/api/v1/environment")), { kind: "installed", profile: "development", scenario: "signed-out" });
    assert.deepEqual(storeFiles(directory), before);
    assert.equal(await seeded.stop(), 0);
  }), 60_000);

it("keeps the store when a closed seed child withholds its release", async () => {
  let removed = false;
  let store: string | undefined;
  const seedLaunch: typeof startOwnedChild = options => startOwnedChild({ ...options, release: undefined });
  try {
    await withSeeded(async (_start, directory, seed) => {
      store = directory;
      await seed("signed-out");
    }, { seedLaunch, remove() { removed = true; } });
    assert.equal(removed, false);
    assert.ok(store !== undefined && lstatSync(store).isDirectory());
  } finally {
    if (store !== undefined) removeSeed(store);
  }
}, 60_000);
