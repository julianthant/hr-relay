import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { z } from "zod";
import { WORKFLOW_MODULES, workflowQueueCapabilities } from "../../src/backend/app/registries/workflow-registry.js";
import { artifactReferencesIn } from "../../src/backend/storage/sqlite/artifact-references.js";
import { readMetaRow } from "../../src/backend/storage/sqlite/authority-connection.js";
import { COPY_HISTORY_SEED_BUILD, type CopyHistorySeed } from "../../src/backend/storage/sqlite/isolated-history-store.js";
import { RUNTIME_PROFILE_ENV, workerBootstrapEnvironment } from "../../src/models/config/secrets.js";
import { searchPartitionDay } from "../../src/models/dashboard/search-calendar.js";
import { SpanEventWireSchema } from "../../src/models/events/types.js";
import { NotificationRecordSchema } from "../../src/models/notifications/notifications.js";
import { CommandIdSchema, ConfigSnapshotIdSchema, ItemIdSchema, LOCAL_OPERATOR_ACTOR_ID, RunIdSchema } from "../../src/rules/identity/ids.js";
import { deriveStableUuid, deriveTraceId } from "../../src/rules/identity/identifiers.js";
import { capturedInstantClock, systemClock } from "../../src/rules/time/clock.js";
import { sha256Hex } from "../../src/rules/validation/sha256.js";
import { appendRunStateFact } from "../../src/backend/storage/sqlite/run-state-facts.js";
import { createRunSearchIndex } from "../../src/backend/storage/sqlite/run-search-index.js";
import { runRecordColumns } from "../../src/backend/storage/sqlite/run-record-row.js";
import type { AuthorityDatabase } from "../../src/backend/storage/sqlite/authority-database.js";
import { isDirectExecution } from "../test/scope-files.js";
import { planCopySeed } from "../profiles/seed-copy.js";
import { runReadBenchOnClone } from "./profile-clone.js";
import { bindSeededWorkspace, isSeededStoreWorkspace, SEEDED_STORE_PREFIX } from "./seeded-store-binding.js";
import { SeededStoreSizeSchema, seededSizeFromOptions, type SeededStoreSize, type SeededValues } from "./seeded-store-options.js";
import { setSeededSignin } from "./seeded-store-signin.js";

const DAY_MS = 86_400_000;
const HISTORY_DAYS = 89;

type Plan = ReturnType<typeof planCopySeed>;
type Row = Plan["runs"][number];
type Event = Row["events"][number];

function isTaskSpan(event: { t: string; kind?: string }, name: "span.started" | "span.ended"): boolean {
  return event.t === name && event.kind === "task";
}

function isTaskEvent(event: Event, kind: "span.started" | "span.ended"): boolean {
  return isTaskSpan(event, kind);
}

export function timelineCanPad(events: readonly { t: string; kind?: string }[], entries: number): boolean {
  if (events.length >= entries) return true;
  return events.some(event => isTaskSpan(event, "span.started")) && events.some(event => isTaskSpan(event, "span.ended"));
}

function padTimeline(row: Row, entries: number): Row {
  const first = row.events.findIndex(event => isTaskEvent(event, "span.started"));
  const started = row.events[first], ended = row.events.find(event => isTaskEvent(event, "span.ended"));
  if (started === undefined || ended === undefined) {
    if (row.events.length >= entries) return row;
    throw new Error(`seeded-store-timeline-template-missing: ${row.state}`);
  }
  const extra: Event[] = [];
  for (let generation = 2; row.events.length + extra.length < entries; generation++) {
    const spanPath = started.spanPath.replace(/#\d+\./u, `#${String(generation)}.`);
    extra.push(SpanEventWireSchema.parse({ ...started, spanPath }), SpanEventWireSchema.parse({ ...ended, spanPath }));
  }
  const at = first + 1;
  return { ...row, events: [...row.events.slice(0, at), ...extra, ...row.events.slice(at)] };
}

function seedableRow(row: Row, timelineEntries: number, restState: Row["state"] | undefined): boolean {
  if ("live" in row || !timelineCanPad(row.events, timelineEntries)) return false;
  if (restState === undefined) return true;
  return (row.state === "paused" || row.state === restState) && artifactReferencesIn(row.run).length === 0;
}

export function seededRunRows(size: SeededStoreSize, input: Parameters<typeof planCopySeed>[0], restState?: Row["state"], plan: typeof planCopySeed = planCopySeed) {
  const paused: Row[] = [], rest: Row[] = [];
  const wanted = (pool: Row[], count: number) => pool.length >= count;
  const restWanted = size.runs - size.pausedRuns;
  let notifications: Plan["notifications"] = [];
  for (let copy = 0; !(wanted(paused, size.pausedRuns) && wanted(rest, restWanted)); copy++) {
    const copied = plan({ ...input, profileId: `${input.profileId}/bench-${String(copy)}` });
    if (copy === 0) notifications = copied.notifications;
    const before = { paused: paused.length, rest: rest.length };
    for (const row of copied.runs.filter(candidate => seedableRow(candidate, size.timelineEntries, restState))) (row.state === "paused" ? paused : rest).push(row);
    const pausedStalled = !wanted(paused, size.pausedRuns) && paused.length === before.paused;
    if (pausedStalled || !wanted(rest, restWanted) && rest.length === before.rest) throw new Error("seeded-store-size-unreachable");
  }
  const runs = [...paused.slice(0, size.pausedRuns), ...rest.slice(0, restWanted)];
  return { runs: runs.map(row => padTimeline(row, size.timelineEntries)), notifications };
}

function sizedNotifications(base: Plan["notifications"], count: number): Plan["notifications"] {
  return Array.from({ length: count }, (_, index) => {
    const source = base[index % base.length];
    if (source === undefined) throw new Error("seeded-store-notification-template-missing");
    const key = `bench/${String(index)}`;
    return NotificationRecordSchema.parse({ ...source, notificationId: deriveStableUuid("relay-copy-seed", key), dedupeFingerprint: sha256Hex(key) });
  });
}

export function seededHistory(size: SeededStoreSize, now: Date, profileId: string): CopyHistorySeed {
  const today = Date.parse(`${searchPartitionDay(now)}T00:00:00Z`);
  return { fromDay: searchPartitionDay(new Date(today - HISTORY_DAYS * DAY_MS)), build(existing) {
    const { runs, notifications } = seededRunRows(size, { now, existing, modules: WORKFLOW_MODULES,
      capabilities: workflowQueueCapabilities, profileId, buildId: COPY_HISTORY_SEED_BUILD });
    return { runs, notifications: sizedNotifications(notifications, size.notifications), batches: [], sessions: [] };
  } };
}

export function nativeStatePath(directory: string): string {
  const [path, ...others] = readdirSync(directory, { recursive: true, encoding: "utf8" }).filter(entry => /(^|\/)profiles\/[^/]+\/state\.db$/u.test(entry));
  if (path === undefined || others.length > 0) throw new Error("seeded-store-state-database-not-unique");
  return join(directory, path);
}

export function nativeTemplates(now: Date, profileId: string, size: SeededStoreSize) {
  const { runs } = planCopySeed({ now, existing: [], modules: WORKFLOW_MODULES, capabilities: workflowQueueCapabilities,
    profileId, buildId: COPY_HISTORY_SEED_BUILD });
  const eligible = runs.filter(row => !("live" in row) && artifactReferencesIn(row.run).length === 0);
  const paused = eligible.filter(row => row.state === "paused"), waiting = eligible.filter(row => row.state === "waiting");
  return Array.from({ length: size.runs }, (_, index) => {
    const pool = index < size.pausedRuns ? paused : waiting;
    const row = pool[index % pool.length];
    if (row === undefined) throw new Error(`seeded-store-native-template-missing: ${index < size.pausedRuns ? "paused" : "waiting"}`);
    return row;
  });
}

function nativeRun(row: Row, key: string, configSnapshotId: z.infer<typeof ConfigSnapshotIdSchema>) {
  const id = (kind: string) => deriveStableUuid("relay-bench-native", `${key}/${kind}`);
  const runId = RunIdSchema.parse(id("run"));
  const { run } = row;
  return { ...run, envelope: { ...run.envelope, configSnapshotId, runId, itemId: ItemIdSchema.parse(id("item")),
    traceId: deriveTraceId(row.workflow.code, runId, capturedInstantClock(run.envelope.enqueuedAt)) },
    ...(run.pause?.state === "paused" ? { pause: { ...run.pause, commandId: CommandIdSchema.parse(id("pause")) } } : {}) };
}

function rebuildNativeSearch(database: DatabaseSync, now: string): void {
  const { authority_generation: generation } = readMetaRow(database);
  const search = createRunSearchIndex(database);
  search.installTracking();
  let result = search.rebuild({ restart: true, limit: 500 }, generation, now);
  while (result.state === "building") result = search.rebuild({ limit: 500 }, generation, now);
}

export function seedLogTarget(directory: string): void {
  if (!isSeededStoreWorkspace(directory)) throw new Error("speed-profile-seeded-target-required");
  const statePath = nativeStatePath(directory), now = systemClock.now();
  const { runs } = seededRunRows(SeededStoreSizeSchema.parse({ runs: 1, pausedRuns: 0, timelineEntries: 2 }),
    { now, existing: [], modules: WORKFLOW_MODULES, capabilities: workflowQueueCapabilities,
      profileId: basename(join(statePath, "..")), buildId: COPY_HISTORY_SEED_BUILD }, "needs-review");
  const row = runs.find(({ run }) => run.envelope.dryRun && run.lifecycle.state === "terminal" && run.lifecycle.outcome === "interrupted");
  if (row === undefined) throw new Error("speed-profile-log-template-missing");
  insertRows(statePath, [row], now, "log");
}

function insertNativeRuns(statePath: string, size: SeededStoreSize, now: Date): void {
  const profileId = basename(join(statePath, ".."));
  insertRows(statePath, nativeTemplates(now, profileId, size), now, profileId);
}

function insertRows(statePath: string, templates: readonly Row[], now: Date, profileId: string): void {
  const database = new DatabaseSync(statePath);
  try {
    database.exec("PRAGMA busy_timeout=5000; BEGIN IMMEDIATE");
    const snapshot = z.strictObject({ id: ConfigSnapshotIdSchema }).parse(database.prepare("SELECT id FROM settings_snapshots ORDER BY id LIMIT 1").get());
    let insert: ReturnType<DatabaseSync["prepare"]> | undefined;
    for (const [index, row] of templates.entries()) {
      const run = nativeRun(row, `${profileId}/${String(index)}`, snapshot.id);
      const admission = { kind: "admitted", actorId: LOCAL_OPERATOR_ACTOR_ID, title: run.displayName ?? null, subtitle: null } as const;
      const columns = runRecordColumns(run);
      const keys = Object.keys(columns);
      insert ??= database.prepare(`INSERT INTO runs (${keys.join(",")}) VALUES (${keys.map(() => "?").join(",")})`);
      insert.run(...Object.values(columns));
      appendRunStateFact(database, run.envelope.runId, admission);
    }
    rebuildNativeSearch(database, now.toISOString());
    database.exec("COMMIT");
  } finally { database.close(); }
}

type ComposeProfileRuntime = typeof import("../../src/backend/app/composition/profile-runtime.js").composeProfileRuntime;
type StoreAdmission = ReturnType<typeof import("../../src/backend/storage/admission/bootstrap-admission.js").acquireEntrypointAdmission>;

async function selectSeededProfile(compose: ComposeProfileRuntime, admission: StoreAdmission, signinDirectory: string | undefined): Promise<void> {
  const owner = compose({ admission, clock: systemClock, hostFacts: { primaryDisplay: null } });
  try {
    const selected = owner.storage.session.resumeSignedInProfile({ at: systemClock.now().toISOString() });
    assert(selected.state === "active", "seeded-store-sign-in-failed");
    const context = owner.storage.selectedContext(selected.token);
    if (signinDirectory !== undefined) {
      const { seedOcrReview } = await import("./seeded-store-ocr.js");
      await seedOcrReview(context);
      setSeededSignin({ directory: signinDirectory, machineRoot: admission.stateRoot, profileId: selected.profileId });
    }
  } finally { await owner.logout.close(); }
}

async function initializeSettingsSnapshot(directory: string, signin: boolean): Promise<void> {
  const [{ composeProfileRuntime }, { acquireEntrypointAdmission }, { acquireRuntimeLifetimeLock }] = await Promise.all([
    import("../../src/backend/app/composition/profile-runtime.js"),
    import("../../src/backend/storage/admission/bootstrap-admission.js"),
    import("../../src/backend/storage/admission/lifetime-lock.js"),
  ]);
  const lock = await acquireRuntimeLifetimeLock(0);
  try {
    const admission = acquireEntrypointAdmission(directory, "exclusive", lock);
    try {
      await selectSeededProfile(composeProfileRuntime, admission, signin ? directory : undefined);
    } finally { admission.release(); }
  } finally { await lock.close(); }
}

async function buildSeededStore(directory: string, size: SeededStoreSize, signin: boolean, now = systemClock.now()): Promise<void> {
  const { seedPreview } = await import("../seeds/scenarios.js");
  await seedPreview({ scenario: "bench-seeded", directory, now }, { history: (at, profileId) => seededHistory(size, at, profileId) });
  await initializeSettingsSnapshot(directory, signin);
  insertNativeRuns(nativeStatePath(directory), size, now);
}

export function assertSeededNativeCounts(database: AuthorityDatabase, size: SeededStoreSize): void {
  const { finished, active } = database.authority.runs.countByTerminal();
  const paused = database.authority.runs.listByPauseState("paused").length;
  if (finished + active !== size.runs || paused !== size.pausedRuns) throw new Error("seeded-store-native-counts-mismatch");
}

export async function bindSeededStore(values: SeededValues): Promise<string | undefined> {
  const directory = values["seeded-workspace"];
  if (directory === undefined) return undefined;
  if (values.seeded !== true) throw new Error("seeded-store-binding-refused");
  return await bindSeededWorkspace(directory);
}

function seededStoreBuilderEnvironment(): NodeJS.ProcessEnv {
  return { ...workerBootstrapEnvironment(), [RUNTIME_PROFILE_ENV]: "development" };
}

async function spawnOnStore(entry: string, directory: string): Promise<void> {
  const child = spawn(process.execPath, ["--import", "tsx", entry, ...process.argv.slice(2), "--seeded-workspace", directory], {
    env: seededStoreBuilderEnvironment(), stdio: "inherit",
  });
  const stop = () => { child.kill("SIGTERM"); };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  try {
    const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code, signal) => resolve({ code, signal }));
    });
    if (exit.code === null) throw new Error(`seeded-store-child-interrupted: ${String(exit.signal)}`);
    process.exitCode = exit.code;
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
}

export const CHECKPOINT_SIGNIN_FLAG = "--checkpoint-signin";
type SeededStoreBuild = Readonly<{ checkout?: string; signin?: boolean }>;

export function seededStoreBuilderArgs(directory: string, size: SeededStoreSize, build: SeededStoreBuild = {}): string[] {
  const builder = build.checkout === undefined ? import.meta.filename : join(build.checkout, "scripts", "bench", "seeded-store.ts");
  return ["--import", "tsx", builder, directory, JSON.stringify(size), ...build.signin === true ? [CHECKPOINT_SIGNIN_FLAG] : []];
}

export async function withSeededStore<T>(size: SeededStoreSize, run: (directory: string, retainStore: () => void) => Promise<T>, build: SeededStoreBuild = {}): Promise<T> {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), SEEDED_STORE_PREFIX));
  let retained = false;
  try {
    execFileSync(process.execPath, seededStoreBuilderArgs(directory, size, build),
      { cwd: build.checkout, env: seededStoreBuilderEnvironment(), stdio: ["ignore", "inherit", "inherit"] });
    return await run(directory, () => { retained = true; });
  } finally {
    if (retained) process.stderr.write(`Seeded store retained for closure verification at ${directory}\n`);
    else rmSync(directory, { recursive: true, force: true });
  }
}

export async function runReadBench(input: Readonly<{ profile: "staging" | "development"; entry: string; values: SeededValues;
  run: (workspace: string) => Promise<void | boolean> }>): Promise<void> {
  const bound = await bindSeededStore(input.values);
  if (input.values.seeded !== true) {
    await runReadBenchOnClone(input.profile, input.entry, input.run);
    return;
  }
  if (bound === undefined) {
    await withSeededStore(seededSizeFromOptions(input.values), directory => spawnOnStore(input.entry, directory));
    return;
  }
  const passed = await input.run(bound);
  process.exitCode = passed === false ? 1 : 0;
}

if (isDirectExecution(import.meta.url)) {
  const [directory, raw, ...extra] = process.argv.slice(2);
  const signin = extra.length === 1 && extra[0] === CHECKPOINT_SIGNIN_FLAG;
  if (directory === undefined || raw === undefined || extra.length > (signin ? 1 : 0)) throw new Error("seeded-store-arguments: expected a store directory, a size and an optional checkpoint sign-in flag");
  await buildSeededStore(directory, SeededStoreSizeSchema.parse(JSON.parse(raw)), signin);
}
