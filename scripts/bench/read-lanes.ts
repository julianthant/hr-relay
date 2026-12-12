import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { availableParallelism, loadavg } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { z } from "zod";
import { RUNTIME_PROFILE_ENV, workerBootstrapEnvironment } from "../../src/models/config/secrets.js";
import { WorkflowIdSchema } from "../../src/rules/identity/ids.js";
import { systemClock } from "../../src/rules/time/clock.js";
import { G4LogRunSchema } from "./read-lanes-log-push.js";
import { serveG4 } from "./read-lanes-g4-backend.js";
import { withBenchProfileClone } from "./profile-clone.js";
import { bindSeededStore, runReadBench } from "./seeded-store.js";
import { SEEDED_OPTIONS, seededProfile } from "./seeded-store-options.js";
import { admitG4Copy, measureG4 } from "./read-lanes-measurement.js";
import { runG4Workload } from "./read-lanes-queue-admission.js";
import { startG4AdmissionBackend } from "./read-lanes-queue-backend.js";
import { fetchG4Days, G4AdmissionError } from "./read-lanes-queue-rows.js";
import { ADDED_RSS_LIMIT_BYTES, collectFirstReads, G2_LIMITS, g2Limiters, measureLaneFirstReads, READY_LIMIT_MS, summarizeFirstReads } from "./read-lanes-first-read.js";

const SETTLE_MS = 500;
const G4_READ_HOST_URL = new URL("../../src/backend/storage/sqlite/dashboard-read-host.ts", import.meta.url).href;

const ShapeSchema = z.enum(["A", "B"]);
type Shape = z.infer<typeof ShapeSchema>;
const CopyProfileSchema = z.enum(["staging", "development"]);
type CopyProfile = z.infer<typeof CopyProfileSchema>;
const LANES = Object.freeze({ A: ["navigation"], B: ["navigation", "search"] } as const);

const RunSchema = z.strictObject({ shape: ShapeSchema, readyMs: z.number().nonnegative(), firstReads: z.record(z.string(), z.number().nonnegative()),
  rssBeforeBytes: z.int().positive(), rssReadyBytes: z.int().positive(), rssAfterReadBytes: z.int().positive(), addedRssBytes: z.int(),
  historyArchive: z.boolean(), cursorOffset: z.int().nonnegative(), timelineHighWater: z.int().nonnegative() });
type Run = z.infer<typeof RunSchema>;

async function laneDependencies() {
  const [{ acquireRuntimeLifetimeLock }, { acquireEntrypointAdmission }, { createCredentialStore }, { AuthorityDatabase },
    { createDashboardReadHost }, { createDashboardBackgroundReader }] = await Promise.all([
    import("../../src/backend/storage/admission/lifetime-lock.js"),
    import("../../src/backend/storage/admission/bootstrap-admission.js"),
    import("../../src/backend/storage/configuration/credential-store.js"),
    import("../../src/backend/storage/sqlite/authority-database.js"),
    import("../../src/backend/storage/sqlite/dashboard-read-host.js"),
    import("../../src/backend/storage/sqlite/dashboard-background-read-worker.js"),
  ]);
  return { acquireRuntimeLifetimeLock, acquireEntrypointAdmission, createCredentialStore, AuthorityDatabase, createDashboardReadHost, createDashboardBackgroundReader };
}

async function measure(shape: Shape, workspace: string): Promise<Run> {
  const deps = await laneDependencies();
  const { acquireRuntimeLifetimeLock, acquireEntrypointAdmission } = deps;
  const lock = await acquireRuntimeLifetimeLock(0);
  try {
    const machine = acquireEntrypointAdmission(workspace, "exclusive", lock);
    try {
      const { activeProfileId } = machine.readProfileRegistry();
      if (activeProfileId === null) throw new Error("read-lanes-bench-sign-in-required: sign in to the copy and quit without signing out");
      const admission = machine.profiles.admitProfile(activeProfileId);
      return await measureProfile(shape, admission, deps);
    } finally { machine.release(); }
  } finally { await lock.close(); }
}

async function measureProfile(shape: Shape, admission: import("../../src/backend/storage/admission/admission.js").RuntimeAdmission,
  { createCredentialStore, AuthorityDatabase, createDashboardReadHost, createDashboardBackgroundReader }: Awaited<ReturnType<typeof laneDependencies>>) {
  try {
    const credentials = createCredentialStore({ admission, stateRoot: admission.stateRoot });
    const database = AuthorityDatabase.open(admission, { path: join(admission.stateRoot, "state.db"), busyTimeoutMs: 5000,
      migrationOwner: "read-lanes-bench" }, systemClock, undefined, undefined, undefined, credentials);
    try {
      return await readHistory(database);
    } finally { database.close(); }
  } finally { admission.release(); }

  async function readHistory(database: ReturnType<typeof AuthorityDatabase.open>) {
    const history = database.history.dashboardHistory();
    if (history === database) throw new Error("read-lanes-bench-history-required: import history with the profile copy command first");
    const cursorOffset = history.history.timelineCursorOffset(), timelineHighWater = history.authority.timelineEvents.highWaterMark();
    await delay(SETTLE_MS);
    const rssBeforeBytes = process.memoryUsage.rss();
    const started = performance.now();
    const openHost = () => createDashboardReadHost({ admission, database, clock: systemClock, lanes: LANES[shape], entry: new URL("../../src/backend/app/composition/dashboard/read-lane-entry.js", import.meta.url) });
    const lanes = openHost();
    try {
      await lanes.ready;
      const readyMs = performance.now() - started;
      const rssReadyBytes = process.memoryUsage.rss();
      const reader = createDashboardBackgroundReader(lanes);
      const page = await reader.read({ after: 0, limit: 100, nowMs: systemClock.nowMs() });
      if (page.through !== timelineHighWater) throw new Error("read-lanes-bench-history-mismatch");
      await delay(SETTLE_MS);
      const rssAfterReadBytes = process.memoryUsage.rss();
      const boundary = { after: Math.max(0, cursorOffset - 3), through: timelineHighWater, limit: 100 };
      const mixed = await reader.read({ ...boundary, nowMs: systemClock.nowMs() });
      if (!isDeepStrictEqual(page.records, history.authority.timelineEvents.page({ ...boundary, after: 0 }))
        || !isDeepStrictEqual(mixed.records, history.authority.timelineEvents.page(boundary))) {
        throw new Error("read-lanes-bench-timeline-records-mismatch");
      }
      await lanes.close();
      const firstReads = await measureLaneFirstReads({ openHost, shape, history });
      return RunSchema.parse({ shape, readyMs, firstReads, rssBeforeBytes, rssReadyBytes, rssAfterReadBytes,
        addedRssBytes: Math.max(rssReadyBytes, rssAfterReadBytes) - rssBeforeBytes, historyArchive: true, cursorOffset, timelineHighWater });
    } finally { await lanes.close(); }
  }
}

export function summarizeShape(shape: Shape, runs: readonly Run[]) {
  const range = (select: (run: Run) => number) => [Math.min(...runs.map(select)), Math.max(...runs.map(select))];
  const limiters = g2Limiters(runs);
  return { shape, lanes: LANES[shape], runCount: runs.length, verdict: limiters.length === 0 ? "pass" : "fail", limiters,
    ranges: { readyMs: range(run => run.readyMs), addedRssMiB: range(run => run.addedRssBytes / 1024 / 1024) }, limits: G2_LIMITS };
}

const G4_LIMITS = { p50Ms: 400, p95Ms: 800, sseMs: 500, stallMs: 20 };
const G4_LOG_PUSH_LIMITS = { deliveryMs: 500, publishMaxMs: 20 };
const G4_COMPANIONS = ["search", "calendar", "settings", "sse"] as const;
const G2EvidenceSchema = z.object({
  gate: z.literal("G2"),
  commit: z.string().regex(/^[a-f0-9]{40}$/u),
  profile: CopyProfileSchema,
  freshCopy: z.literal(true),
  shapes: z.array(z.object({
    shape: ShapeSchema, verdict: z.enum(["pass", "fail"]), runCount: z.int().positive(),
    ranges: z.object({ readyMs: z.tuple([z.number(), z.number()]), addedRssMiB: z.tuple([z.number(), z.number()]) }),
  })).length(2),
});

export function admitG2Evidence(input: unknown, commit: string, profile: CopyProfile) {
  const evidence = G2EvidenceSchema.parse(input);
  if (evidence.commit !== commit) throw new Error("read-lanes-g4-g2-commit-mismatch");
  if (evidence.profile !== profile) throw new Error("read-lanes-g4-g2-profile-mismatch");
  if (new Set(evidence.shapes.map(row => row.shape)).size !== 2) throw new Error("read-lanes-g4-g2-shapes-invalid");
  return evidence;
}

type Span = Readonly<{ start: number; end: number }>;
const elapsed = (span: Span) => span.end - span.start;
const overlaps = (left: Span, right: Span) => Math.max(left.start, right.start) < Math.min(left.end, right.end);
const percentile = (values: readonly number[], fraction: number) => {
  if (values.length === 0) throw new Error("read-lanes-g4-no-samples");
  return [...values].sort((a, b) => a - b)[Math.ceil(values.length * fraction) - 1];
};

type G4Run = Awaited<ReturnType<typeof measureG4>>;
export function summarizeG4(shape: Shape, runs: readonly G4Run[], startGate: z.infer<typeof G2EvidenceSchema>) {
  const startup = startGate.shapes.find(row => row.shape === shape);
  if (startup === undefined) throw new Error("read-lanes-g4-g2-shape-missing");
  const passesG2 = startup.verdict === "pass" && startup.ranges.readyMs[1] <= READY_LIMIT_MS
    && startup.ranges.addedRssMiB[1] <= ADDED_RSS_LIMIT_BYTES / 1024 / 1024;
  const summaries = runs.map(({ baseline, uncontendedSse, contention, metrics, logPush }) => {
    const clicks = contention.map(sample => elapsed(sample.click)), alone = baseline.map(elapsed);
    const sseAlone = Math.max(...uncontendedSse.map(sample => sample.firstFrameMs));
    const p50Ms = percentile(clicks, 0.50), p95Ms = percentile(clicks, 0.95), sseMs = Math.max(...contention.map(sample => sample.sse.firstFrameMs));
    const overlap = Object.fromEntries(G4_COMPANIONS.map(kind =>
      [kind, contention.filter(sample => overlaps(sample.click, sample[kind])).length]));
    const scans = metrics.scans.filter(scan => !scan.cached);
    const scanOverlap = contention.filter(sample => scans.some(scan => overlaps(sample.click, scan))).length;
    const workloadOverlap = contention.filter(sample => {
      const spans = [sample.click, ...G4_COMPANIONS.map(kind => sample[kind])];
      const shared = { start: Math.max(...spans.map(span => span.start)), end: Math.min(...spans.map(span => span.end)) };
      return scans.some(scan => overlaps(shared, scan));
    }).length;
    return { p50Ms, p95Ms, sseMs, stallMs: metrics.stallMs,
      p50Ratio: p50Ms / percentile(alone, 0.50), p95Ratio: p95Ms / percentile(alone, 0.95), sseRatio: sseMs / sseAlone,
      overlap, scanOverlap, workloadOverlap, scanFailures: metrics.scanFailures, ...(logPush === undefined ? {} : { logPush }) };
  });
  const inconclusive = summaries.some(run => run.workloadOverlap === 0 || run.scanFailures > 0);
  const limits: string[] = (Object.keys(G4_LIMITS) as (keyof typeof G4_LIMITS)[]).filter(key => summaries.some(run => run[key] > G4_LIMITS[key]));
  for (const key of ["deliveryMs", "publishMaxMs"] as const) {
    if (summaries.some(run => run.logPush !== undefined && run.logPush[key] > G4_LOG_PUSH_LIMITS[key])) limits.push(`logPush.${key}`);
  }
  return { shape, g2: startup, passesG2, verdict: inconclusive ? "inconclusive" : limits.length === 0 ? "pass" : "fail", limits, summaries };
}

async function runG4(profile: CopyProfile, args: { days: string | undefined; workflow: string | undefined; query: string | undefined;
  g2: string | undefined; runs: string | undefined; shape: string | undefined; logPush: string | undefined }) {
  const days = z.tuple([z.iso.date(), z.iso.date()]).parse(args.days?.split(","));
  if (days[0] === days[1] || days[0].slice(0, 7) !== days[1].slice(0, 7)) throw new Error("read-lanes-g4-requires-two-distinct-days-in-one-month");
  const workflow = WorkflowIdSchema.parse(args.workflow);
  const query = z.string().min(1).max(160).parse(args.query);
  const commit = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const startGate = admitG2Evidence(JSON.parse(readFileSync(z.string().min(1).parse(args.g2), "utf8")), commit, profile);
  const repetitions = z.coerce.number().int().min(5).max(10).parse(args.runs ?? "5");
  const selected = args.shape === undefined ? ["B", "A"] as const : [ShapeSchema.parse(args.shape)];
  const logRun = args.logPush === undefined ? undefined : G4LogRunSchema.parse(JSON.parse(readFileSync(args.logPush, "utf8")));
  const workerArgs = logRun === undefined ? [] : ["--g4-log-push-backend"];
  const results: Record<Shape, G4Run[]> = { A: [], B: [] };
  const path = join(process.cwd(), `read-lanes-g4-${String(systemClock.nowMs())}.json`);
  const report = { gate: "G4", limits: G4_LIMITS, g2Commit: startGate.commit, profile, node: process.version,
    scanCache: "miss forced for notification polling during each contention window",
    runtime: "dashboard --prod (built web bundle, tsx backend)", windows: 1, host: { cpus: availableParallelism(), loadavg: loadavg() },
    commit, runs: results, ...(logRun === undefined ? {} : { logPushLimits: G4_LOG_PUSH_LIMITS }) };
  const writeReport = (outcome: object) => {
    writeFileSync(path, `${JSON.stringify({ ...report, ...outcome }, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  };
  const plan = Array.from({ length: repetitions }, (_, index) => selected.map(shape => ({ shape, index }))).flat();
  try {
    await runG4Workload({ days, workflow, runs: plan, async measure({ shape, index }, clone, retainClone) {
      process.stderr.write(`G4 ${shape} ${String(index + 1)}/${String(repetitions)}\n`);
      const profileId = await admitG4Copy(clone);
      results[shape].push(await measureG4(shape, profile, clone, { entry: fileURLToPath(import.meta.url), days, workflow, query, profileId, workerArgs, retainClone,
        ...(logRun === undefined ? {} : { logRun }) }));
    } }, { withCopy: use => withBenchProfileClone(profile, use), admit: admitG4Copy, fetchDays: fetchG4Days,
      startBackend: (workspace, profileId) => startG4AdmissionBackend({ profile, workspace, profileId, entry: fileURLToPath(import.meta.url) }) });
  } catch (cause) {
    if (cause instanceof G4AdmissionError) throw cause;
    writeReport({ decision: "inconclusive" });
    throw new Error(`read-lanes-g4-incomplete (wrote ${path})`, { cause });
  }
  const shapes = selected.map(shape => summarizeG4(shape, results[shape], startGate));
  const eligible = shapes.find(shape => shape.passesG2 && shape.verdict !== "fail");
  const decision = eligible === undefined ? "stop-for-design" : eligible.verdict === "pass" ? eligible.shape : "inconclusive";
  writeReport({ decision, shapes });
  process.stdout.write(`${JSON.stringify({ decision, shapes }, null, 2)}\nwrote ${path}\n`);
}

const entryPath = process.argv[1];
if (entryPath !== undefined && pathToFileURL(entryPath).href === import.meta.url) {
  const { positionals, values } = parseArgs({ allowPositionals: true, options: {
    runs: { type: "string" }, shape: { type: "string" }, "cloned-workspace": { type: "string" },
    g4: { type: "boolean" }, "g4-backend": { type: "string" }, days: { type: "string" }, workflow: { type: "string" }, query: { type: "string" }, g2: { type: "string" },
    "log-push": { type: "string" }, "g4-log-push-backend": { type: "boolean" }, "g2-output-dir": { type: "string", default: process.cwd() }, ...SEEDED_OPTIONS,
  } });
  const profile = values.seeded === true ? seededProfile(positionals, values) : z.tuple([CopyProfileSchema]).parse(positionals)[0];
  process.env[RUNTIME_PROFILE_ENV] = profile;
  const clonedWorkspace = values["cloned-workspace"];
  const g4Backend = values["g4-backend"];
  if (values["log-push"] !== undefined && values.g4 !== true) throw new Error("read-lanes-log-push-requires-g4");
  if (g4Backend !== undefined) {
    if (clonedWorkspace === undefined) throw new Error("read-lanes-g4-cloned-workspace-required");
    await serveG4(LANES[ShapeSchema.parse(g4Backend)], clonedWorkspace, values["g4-log-push-backend"] === true, G4_READ_HOST_URL);
  } else if (values.g4 === true) {
    await runG4(profile, { days: values.days, workflow: values.workflow, query: values.query,
      g2: values.g2, runs: values.runs, shape: values.shape, logPush: values["log-push"] });
  } else if (values.shape !== undefined) {
    const { disposableProfileWorkspace } = await import("../../src/backend/app/config/runtime-isolation.js");
    if (clonedWorkspace === undefined || (await bindSeededStore(values) ?? disposableProfileWorkspace) !== clonedWorkspace) throw new Error("read-lanes-bench-clone-refused");
    process.stdout.write(`${JSON.stringify(await measure(ShapeSchema.parse(values.shape), clonedWorkspace))}\n`);
  } else {
    await runReadBench({ profile, entry: entryPath, values, run: async workspace => {
      const runs = z.coerce.number().int().min(1).max(10).parse(values.runs ?? "3");
      const env = { ...workerBootstrapEnvironment(), [RUNTIME_PROFILE_ENV]: profile }, fixtureArgs = values.seeded === true ? ["--seeded", "--seeded-workspace", workspace] : [];
      const results: Record<Shape, Run[]> = { A: [], B: [] };
      for (let index = 0; index < runs; index++) {
        for (const shape of ShapeSchema.options) {
          const output = execFileSync(process.execPath,
            ["--import", "tsx", fileURLToPath(import.meta.url), profile, "--shape", shape, "--cloned-workspace", workspace, ...fixtureArgs], { encoding: "utf8", env });
          results[shape].push(RunSchema.parse(JSON.parse(output.trim().split("\n").at(-1) ?? "")));
        }
      }
      const shapes = ShapeSchema.options.map(shape => summarizeShape(shape, results[shape]));
      const firstRead = summarizeFirstReads({ firstReads: collectFirstReads(results) });
      const limiters = [...new Set(shapes.flatMap(shape => shape.limiters))];
      const report = { gate: "G2", runtime: "tsx (the dashboard:prod backend loader; no packaged build exists)", node: process.version, profile,
        freshCopy: values.seeded !== true, commit: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
        host: { cpus: availableParallelism(), loadavg: loadavg() },
        verdict: limiters.length === 0 ? "pass" : "fail", limiters, firstReadFailures: firstRead.failures,
        shapes, firstReads: firstRead.firstReads, limits: firstRead.limits, runs: results };
      const path = join(values["g2-output-dir"], `read-lanes-g2-${new Date(systemClock.nowMs()).toISOString().replaceAll(":", "-")}.json`);
      writeFileSync(path, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
      process.stdout.write(`${JSON.stringify({ verdict: report.verdict, limiters: report.limiters, firstReadFailures: report.firstReadFailures, firstReads: report.firstReads, shapes: report.shapes }, null, 2)}\nwrote ${path}\n`);
    } });
  }
}
