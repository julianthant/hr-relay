import { runBench } from "./bench-result.js";
import { availableParallelism, loadavg } from "node:os";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { getEnvironmentData, isMainThread, setEnvironmentData } from "node:worker_threads";
import { z } from "zod";
import { assertSeededNativeCounts, runReadBench } from "./seeded-store.js";
import { reportedSeedMix, type SeededStoreSize, SEEDED_OPTIONS, seededProfile, seededSizeFromOptions } from "./seeded-store-options.js";
import type { RuntimeAdmission } from "../../src/backend/storage/admission/admission.js";
import type { AuthorityDatabase } from "../../src/backend/storage/sqlite/authority-database.js";
import { RUNTIME_PROFILE_ENV } from "../../src/models/config/secrets.js";
import { searchPartitionDay } from "../../src/models/dashboard/search-calendar.js";
import type { DashboardReadLanes } from "../../src/backend/storage/sqlite/dashboard-read-host.js";
import { decodeLaneDay } from "../../src/backend/runs/projections/run-queue-projection.js";
import { readQueueDay } from "../../src/backend/runs/projections/read-model/queue-view.js";
import { RunIdSchema } from "../../src/rules/identity/ids.js";
import { systemClock } from "../../src/rules/time/clock.js";

const SCAN_LIMIT_MS = 10;
const STARTUP_DAY_TIMEOUT_MS = 10_000;
const refreshKey = "relay.notification-scan.refresh";
const CopyProfileSchema = z.enum(["staging", "development"]);
const entry = process.argv[1];
const cli = isMainThread && entry !== undefined && pathToFileURL(entry).href === import.meta.url
  ? parseArgs({ allowPositionals: true, options: { runs: { type: "string", default: "5" }, ...SEEDED_OPTIONS } }) : undefined;
const profile = cli === undefined ? undefined
  : cli.values.seeded === true ? seededProfile(cli.positionals, cli.values) : z.tuple([CopyProfileSchema]).parse(cli.positionals)[0];
if (profile !== undefined) process.env[RUNTIME_PROFILE_ENV] = profile;

const [{ openNotifications, openNotificationList }, { listCanonicalRuns }, { createTrustRunReader }, { createDashboardReadHost, defineLaneRead }, { runReadLaneWorker }] = await Promise.all([
  import("../../src/backend/app/composition/dashboard/notification-sources.js"),
  import("../../src/backend/runs/queries/canonical-runs.js"),
  import("../../src/backend/runs/trust/canonical-reader.js"),
  import("../../src/backend/storage/sqlite/dashboard-read-host.js"),
  import("../../src/backend/storage/sqlite/dashboard-read-lane-worker.js"),
]);

export const notificationScanClick = defineLaneRead(import.meta.url, "notification-scan-click", {
  lane: "navigation", priority: "interactive", args: z.strictObject({ runId: RunIdSchema }),
  run({ native }, { runId }) {
    return createTrustRunReader(native).read(runId).state;
  },
});

export const NOTIFICATION_SCAN_BENCH_ENTRY = new URL(import.meta.url);
async function measuredNotifications() {
  const { notificationView } = await import("../../src/backend/app/composition/dashboard/notification-model.js");
  const buffer: unknown = getEnvironmentData(refreshKey);
  if (buffer === undefined) return { notificationView };
  if (!(buffer instanceof SharedArrayBuffer)) throw new Error("notification-scan-bench-invalid-buffer");
  const sample = new Float64Array(buffer);
  const { notificationCandidates, notificationCandidateCount } = await import("../../src/backend/runs/projections/read-model/notification-view.js");
  const render: typeof notificationView.render = (entities, native, history, key) => {
    if (sample[0] === 0) {
      const seq = native.changes.capturedChangeKey().changeLogSeq;
      const start = systemClock.monotonicMs();
      notificationCandidates(entities, native);
      const scanMs = systemClock.monotonicMs() - start;
      sample.set([1, seq, notificationCandidateCount(entities), scanMs]);
    }
    return notificationView.render(entities, native, history, key);
  };
  return { notificationView: { ...notificationView, render } };
}

runReadLaneWorker(new Map<string, () => Promise<unknown>>([
  [import.meta.resolve("../../src/backend/runs/queries/bootstrap.js"), () => import("../../src/backend/runs/queries/bootstrap.js")],
]), {}, measuredNotifications, async () => (await import("../../src/backend/app/composition/dashboard/queue.js")).createQueueView);

async function readDashboardStartup(lanes: Pick<DashboardReadLanes, "read" | "model">): Promise<number> {
  const { laneAuthorityMeta } = await import("../../src/backend/runs/queries/bootstrap.js");
  const { model } = lanes;
  if (model === undefined) throw new Error("notification-scan-bench-model-required");
  const started = systemClock.monotonicMs();
  await laneAuthorityMeta(lanes)();
  const day = searchPartitionDay(systemClock.now());
  if (model.body(`queue-day:${day}`) !== undefined) throw new Error("notification-scan-bench-cached-startup-day");
  const reply = await readQueueDay(model, day, { signal: AbortSignal.timeout(STARTUP_DAY_TIMEOUT_MS) },
    { revision: 1, facts: { workers: [], startupPending: [] } });
  decodeLaneDay(reply.body);
  return systemClock.monotonicMs() - started;
}

async function measureDelivery({ lanes, database, refresh, seeded, runId }: {
  lanes: ReturnType<typeof createDashboardReadHost>; database: AuthorityDatabase; refresh: Float64Array;
  seeded: SeededStoreSize | undefined; runId: z.infer<typeof RunIdSchema>;
}) {
  const model = lanes.model;
  if (model === undefined) throw new Error("notification-scan-bench-model-required");
  const startupMs = await readDashboardStartup(lanes);
  await model.whenAt(database.changes.capturedChangeKey().changeLogSeq, AbortSignal.timeout(120_000));
  const first = model.body("notifications");
  if (first === undefined) throw new Error("notification-scan-bench-model-not-ready");
  const [built, seq, candidates, scanMs] = refresh;
  if (built !== 1 || first.seq !== seq || seq !== database.changes.capturedChangeKey().changeLogSeq) throw new Error("notification-scan-bench-refresh-unproved");
  const started = systemClock.monotonicMs();
  const scan = openNotifications(model).then(view => ({ warmMs: systemClock.monotonicMs() - started, view }));
  const clickStarted = systemClock.monotonicMs();
  const click = lanes.read(notificationScanClick, { runId }).then(reply => {
    if (JSON.parse(reply.body) !== "present") throw new Error("notification-scan-bench-click-run-missing");
    return systemClock.monotonicMs() - clickStarted;
  });
  const [{ warmMs, view }, clickMs] = await Promise.all([scan, click]);
  const rerun = await openNotifications(model);
  if (view !== rerun || first.body !== model.body("notifications")?.body) throw new Error("notification-scan-bench-store-moved");
  if (lanes.status().checkpoints.length !== 0) throw new Error("notification-scan-bench-checkpoint-overlap");
  const { observations, diagnostics } = view;
  const list = await openNotificationList(model);
  if (seeded !== undefined && !observations.some(row => row.event.kind === "gate-opened")) throw new Error("notification-scan-bench-empty-seed");
  return { startupMs, seq, candidates, scanMs, warmMs, clickMs, observations: observations.length, diagnostics: diagnostics.length, listed: list.length };
}

export async function measureNotificationScan(admission: RuntimeAdmission, database: AuthorityDatabase, runs: number, seeded?: SeededStoreSize) {
  if (seeded !== undefined) assertSeededNativeCounts(database, seeded);
  const reader = createTrustRunReader(database);
  const [target] = database.authority.runs.listPage({ offset: 0, limit: 1 });
  if (target === undefined) throw new Error("notification-scan-bench-native-runs-required");
  const samples = [];
  for (let sample = 0; sample < runs; sample++) {
    const refresh = new Float64Array(new SharedArrayBuffer(4 * Float64Array.BYTES_PER_ELEMENT));
    setEnvironmentData(refreshKey, refresh.buffer);
    try {
      const lanes = createDashboardReadHost({ admission, database, clock: systemClock, lanes: ["navigation", "model"], entry: NOTIFICATION_SCAN_BENCH_ENTRY });
      try {
        await lanes.ready;
        samples.push(await measureDelivery({ lanes, database, refresh, seeded, runId: target.envelope.runId }));
      } finally { await lanes.close(); }
    } finally { setEnvironmentData(refreshKey, undefined); }
  }
  const counts = database.withAuthorityReadSnapshot(() => {
    const retained = listCanonicalRuns(reader, "live");
    let failures = 0, receipts = 0;
    for (const { envelope: { runId } } of retained) {
      failures += database.authority.failures.listByRun(runId).length;
      if (database.authority.evidenceReceipts.findByRun(runId) !== undefined) receipts++;
    }
    return { runs: retained.length, failures, receipts, publications: database.authority.notificationPublications.list().length };
  });
  const sampleSchema = z.strictObject({
    startupMs: z.number(), seq: z.number(), candidates: z.number(), scanMs: z.number(), warmMs: z.number(),
    clickMs: z.number(), observations: z.number(), diagnostics: z.number(), listed: z.number(),
  });
  runBench("notification scan", { samples: z.array(sampleSchema).length(runs) }, { samples });
  const reportOnly = seeded?.runs === 18_260;
  const passed = reportOnly || samples.every(sample => sample.scanMs < SCAN_LIMIT_MS);
  return { gate: "G2-4", passed, reportOnly, scanLimitMs: SCAN_LIMIT_MS, counts, samples };
}

async function measureProfileClone(workspace: string, runs: number, seeded?: SeededStoreSize) {
  const [{ acquireRuntimeLifetimeLock }, { benchAdmission, benchAuthority }, { createCredentialStore }] = await Promise.all([
    import("../../src/backend/storage/admission/lifetime-lock.js"),
    import("./bench-store.js"),
    import("../../src/backend/storage/configuration/credential-store.js"),
  ]);
  const lock = await acquireRuntimeLifetimeLock(0);
  try {
    const machine = benchAdmission(workspace, "exclusive", lock);
    try {
      const { activeProfileId } = machine.readProfileRegistry();
      if (activeProfileId === null) throw new Error("notification-scan-bench-workspace-required");
      const admission = machine.profiles.admitProfile(activeProfileId);
      return await scanProfile(admission);
    } finally { machine.release(); }
  } finally { await lock.close(); }

  async function scanProfile(admission: RuntimeAdmission) {
    try {
      const credentials = createCredentialStore({ admission, stateRoot: admission.stateRoot });
      const database = benchAuthority(admission, "notification-scan-bench", credentials);
      try {
        if (seeded === undefined && database.history.dashboardHistory() === database) throw new Error("notification-scan-bench-profile-copy-required");
        return await measureNotificationScan(admission, database, runs, seeded);
      } finally { database.close(); }
    } finally { admission.release(); }
  }
}

if (cli !== undefined && profile !== undefined && entry !== undefined) {
  const runs = z.coerce.number().int().min(1).max(10).parse(cli.values.runs);
  await runReadBench({ profile, entry, values: cli.values, run: async workspace => {
    const host = { cpus: availableParallelism(), loadavg: loadavg() };
    const report = await measureProfileClone(workspace, runs, cli.values.seeded === true ? seededSizeFromOptions(cli.values) : undefined);
    process.stdout.write(`${JSON.stringify({ profile, seedMix: reportedSeedMix(cli.values), node: process.version, host, ...report }, null, 2)}\n`);
    return report.passed;
  } });
}
