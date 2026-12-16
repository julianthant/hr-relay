import { inBenchWorkspace } from "./bench-workspace.js";
import { buildBenchStore, markG2, spawnSeededBench } from "./profile-launch.js";
import assert from "node:assert/strict";
import type { z } from "zod";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { WORKFLOW_MODULES, workflowQueueCapabilities } from "../../src/backend/app/registries/workflow-registry.js";
import { artifactReferencesIn } from "../../src/backend/storage/sqlite/artifact-references.js";
import { COPY_HISTORY_SEED_BUILD, type CopyHistorySeed } from "../../src/backend/storage/sqlite/isolated-history-store.js";
import { searchPartitionDay } from "../../src/models/dashboard/search-calendar.js";
import { SpanEventWireSchema } from "../../src/models/events/span-wire.js";
import { NotificationRecordSchema } from "../../src/models/notifications/notifications.js";
import { deriveStableUuid } from "../../src/rules/identity/identifiers.js";
import { systemClock } from "../../src/rules/time/clock.js";
import { sha256Hex } from "../../src/rules/validation/sha256.js";
import { isDirectExecution } from "../test/scope-files.js";
import { planCopySeed } from "../profiles/seed-copy.js";
import { runReadBenchOnClone, withBenchClone } from "./profile-clone.js";
import { bindSeededWorkspace } from "./seeded-store-binding.js";
import { SeededStoreSizeSchema, seededSizeFromOptions, type SeededStoreSize, type SeededValues } from "./seeded-store-options.js";
import { insertNativeRuns, nativeRunCounts } from "./seeded-store-native.js";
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

export function seededRunRows(size: Omit<SeededStoreSize, "mix">, input: Parameters<typeof planCopySeed>[0], restState?: Row["state"], plan: typeof planCopySeed = planCopySeed) {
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

type ComposeProfileRuntime = typeof import("../../src/backend/app/composition/profile-runtime.js").composeProfileRuntime;
type StoreAdmission = ReturnType<typeof import("./bench-store.js").benchAdmission>;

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
  const [{ composeProfileRuntime }, { benchAdmission }, { acquireRuntimeLifetimeLock }] = await Promise.all([
    import("../../src/backend/app/composition/profile-runtime.js"),
    import("./bench-store.js"),
    import("../../src/backend/storage/admission/lifetime-lock.js"),
  ]);
  const lock = await acquireRuntimeLifetimeLock(0);
  try {
    const admission = benchAdmission(directory, "exclusive", lock);
    try {
      await selectSeededProfile(composeProfileRuntime, admission, signin ? directory : undefined);
    } finally { admission.release(); }
  } finally { await lock.close(); }
}

async function buildSeededStore(directory: string, size: SeededStoreSize, signin: boolean, logPush: boolean): Promise<void> {
  const now = systemClock.now();
  const { seedPreview } = await import("../seeds/scenarios.js");
  await seedPreview({ scenario: "bench-seeded", directory, now }, { history: (at, profileId) => seededHistory(size, at, profileId) });
  await initializeSettingsSnapshot(directory, signin);
  insertNativeRuns(nativeStatePath(directory), size, now, logPush);
}

type NativeCounts = Readonly<{ authority: Readonly<{ runs: Readonly<{
  countByTerminal(): Readonly<{ finished: number; active: number }>; listByPauseState(state: "paused"): readonly unknown[] }> }> }>;

export function assertSeededNativeCounts(database: NativeCounts, size: SeededStoreSize): void {
  const expected = nativeRunCounts(size);
  const { finished, active } = database.authority.runs.countByTerminal();
  const paused = database.authority.runs.listByPauseState("paused").length;
  if (finished + active !== size.runs || active !== expected.paused + expected.waiting || paused !== expected.paused) throw new Error("seeded-store-native-counts-mismatch");
}

export async function bindSeededStore(values: SeededValues): Promise<string | undefined> {
  const directory = values["seeded-workspace"];
  if (directory === undefined) return undefined;
  if (values.seeded !== true) throw new Error("seeded-store-binding-refused");
  return await bindSeededWorkspace(directory);
}

async function spawnOnStore(entry: string, directory: string): Promise<void> {
  markG2("report-start");
  const child = spawnSeededBench(entry, directory);
  const stop = () => { child.kill("SIGTERM"); };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  try {
    const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code, signal) => resolve({ code, signal }));
    });
    if (exit.code === null) throw new Error(`seeded-store-child-interrupted: ${String(exit.signal)}`);
    markG2("report-end");
    process.exitCode = exit.code;
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
}

export const CHECKPOINT_SIGNIN_FLAG = "--checkpoint-signin";
const LOG_PUSH_FLAG = "--checkpoint-log-push";
type SeededStoreBuild = Readonly<{ checkout?: string; signin?: boolean; logPush?: boolean }>;

export function seededStoreBuilderArgs(directory: string, size: SeededStoreSize, build: SeededStoreBuild = {}): string[] {
  const builder = build.checkout === undefined ? import.meta.filename : join(build.checkout, "scripts", "bench", "seeded-store.ts");
  const flags = build.logPush === true ? [LOG_PUSH_FLAG] : build.signin === true ? [CHECKPOINT_SIGNIN_FLAG] : [];
  return ["--import", "tsx", builder, directory, JSON.stringify(size), ...flags];
}

export async function withSeededStore<T>(input: z.input<typeof SeededStoreSizeSchema>,
  run: (directory: string, retainStore: () => void) => Promise<T>, build: SeededStoreBuild = {}): Promise<T> {
  const size = SeededStoreSizeSchema.parse(input);
  return withBenchClone({ source: "seed", run: async (directory, retain) => {
    markG2("build-start");
    buildBenchStore(seededStoreBuilderArgs(directory, size, build), build.checkout);
    markG2("build-end");
    return run(directory, retain);
  } });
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
  const passed = await inBenchWorkspace(bound, () => input.run(bound));
  process.exitCode = passed === false ? 1 : 0;
}

if (isDirectExecution(import.meta.url)) {
  const [directory, raw, ...extra] = process.argv.slice(2);
  const logPush = extra[0] === LOG_PUSH_FLAG;
  const signin = extra.length === 1 && (extra[0] === CHECKPOINT_SIGNIN_FLAG || logPush);
  if (directory === undefined || raw === undefined || extra.length > (signin ? 1 : 0)) throw new Error("seeded-store-arguments: expected a store directory, a size and an optional checkpoint sign-in flag");
  await inBenchWorkspace(directory, () => buildSeededStore(directory, SeededStoreSizeSchema.parse(JSON.parse(raw)), signin, logPush));
}
