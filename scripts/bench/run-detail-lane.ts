import { runBench } from "./bench-result.js";
import { benchGit, startBenchRuntime } from "./profile-launch.js";
import { availableParallelism, loadavg } from "node:os";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { z } from "zod";
import { runReadBench } from "./seeded-store.js";
import { SEEDED_OPTIONS, seededProfile } from "./seeded-store-options.js";
import { RUNTIME_PROFILE_ENV } from "../../src/models/config/secrets.js";
import { searchPartitionDay } from "../../src/models/dashboard/search-calendar.js";
import { DashboardStreamEnvelopeSchema } from "../../src/models/dashboard/subscription.js";
import { systemClock } from "../../src/rules/time/clock.js";

function runPanel(data: string, runId: string) {
  const event = DashboardStreamEnvelopeSchema.parse(JSON.parse(data.slice(6)));
  if (!("rows" in event)) return undefined;
  for (const row of event.rows) {
    if (row.model !== "run-panel" || row.key !== runId) continue;
    if (row.value.state === "refused") throw new Error(`run-detail-bench-panel-refused: ${row.value.error.code}`);
    return { ...row, value: row.value };
  }
  return undefined;
}

async function takeRunPanel(origin: string, runId: string, day: string) {
  const topics = encodeURIComponent(`dashboard-day:${day},run:${runId}`);
  const response = await fetch(`${origin}/events/v1?topics=${topics}`, { signal: AbortSignal.timeout(20_000) });
  if (!response.ok || response.body === null) throw new Error(`run-detail-bench-stream-status: ${response.status}`);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let pending = "";
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) throw new Error("run-detail-bench-stream-closed");
      pending += decoder.decode(chunk.value, { stream: true });
      const panel = consumeFrames();
      if (panel !== undefined) return panel;
    }
  } finally {
    await reader.cancel();
  }

  function consumeFrames() {
    let boundary = pending.indexOf("\n\n");
    while (boundary >= 0) {
      const data = pending.slice(0, boundary).split("\n").find(line => line.startsWith("data: "));
      pending = pending.slice(boundary + 2);
      boundary = pending.indexOf("\n\n");
      if (data === undefined) continue;
      const panel = runPanel(data, runId);
      if (panel !== undefined) return panel;
    }
    return undefined;
  }
}

export async function measureRunDetailReads(origin: string, runId: string, day: string) {
  const prefix = `${origin}/api/v1/runs/${runId}`;
  const routes = [];
  for (const suffix of ["", "/logs", "/attempt-history"] as const) {
    const started = systemClock.monotonicMs();
    const response = await fetch(prefix + suffix, { signal: AbortSignal.timeout(20_000) });
    if (!response.ok) throw new Error(`run-detail-bench-route-status: ${suffix || "/"} ${response.status}`);
    const bytes = (await response.arrayBuffer()).byteLength;
    routes.push({ route: suffix || "/", ms: systemClock.monotonicMs() - started, bytes });
  }
  const started = systemClock.monotonicMs();
  const panel = await takeRunPanel(origin, runId, day);
  return { routes, panelMs: systemClock.monotonicMs() - started, panel };
}

const route = (name: string) => z.strictObject({ route: z.literal(name), ms: z.number(), bytes: z.int() });
const RunDetailTrial = z.strictObject({ panelMs: z.number(), routes: z.tuple([route("/"), route("/logs"), route("/attempt-history")]) });

async function benchmark(profile: "staging" | "development", repetitions: number, workspace: string) {
  const [{ rebuildRuntimeIsolation }, { composeProfileRuntime },
    { benchAdmission }, { acquireRuntimeLifetimeLock }] = await Promise.all([
    import("../../src/backend/app/config/runtime-isolation.js"),
    import("../../src/backend/app/composition/profile-runtime.js"),
    import("./bench-store.js"),
    import("../../src/backend/storage/admission/lifetime-lock.js"),
  ]);
  const lock = await acquireRuntimeLifetimeLock(0);
  try {
    const admission = benchAdmission(workspace, "exclusive", lock);
    try {
      const owner = composeProfileRuntime({ admission, clock: systemClock, hostFacts: { primaryDisplay: null } });
      return await measureProfile(owner, admission, lock);
    } finally { admission.release(); }
  } finally { await lock.close(); }

  async function measureProfile(owner: ReturnType<typeof composeProfileRuntime>, admission: ReturnType<typeof benchAdmission>, lock: Awaited<ReturnType<typeof acquireRuntimeLifetimeLock>>) {
    try {
      const selected = owner.storage.session.resumeSignedInProfile({ at: systemClock.now().toISOString() });
      if (selected.state !== "active") throw new Error("run-detail-bench-copy-sign-in-required");
      const { database } = owner.storage.selectedContext(selected.token);
      const history = database.history.dashboardHistory();
      if (history === database) throw new Error("run-detail-bench-copy-history-required");
      const run = history.authority.runs.listPage({ offset: 0, limit: 100 }).find(candidate =>
        candidate.lifecycle.state === "terminal" && history.authority.timelineEvents.page({
          after: 0, limit: 1, runId: candidate.envelope.runId,
        }).length > 0);
      if (run === undefined) throw new Error("run-detail-bench-copy-run-required");
      const unexpectedWorker = new AbortController();
      const runtime = await startBenchRuntime({ admission, lifetimeLock: lock, repoRoot: process.cwd(),
        profile: { runtime: owner, token: selected.token }, isolation: rebuildRuntimeIsolation,
        workerProcess: { spawn() {
          const error = new Error("run-detail-bench-workflow-start-refused");
          unexpectedWorker.abort(error);
          throw error;
        } },
      });
      try {
        const origin = `http://127.0.0.1:${runtime.port}`;
        const day = searchPartitionDay(new Date(run.envelope.enqueuedAt));
        const results = await sampleReads(origin, run.envelope.runId, day, repetitions);
        unexpectedWorker.signal.throwIfAborted();
        runBench("run detail", { results: z.array(RunDetailTrial).length(repetitions) }, { results });
        return { profile, node: process.version, commit: benchGit(),
          host: { cpus: availableParallelism(), loadavg: loadavg() }, results };
      } finally { await runtime.stop(); }
    } finally { await owner.logout.close(); }
  }
}

const entryPath = process.argv[1];
if (entryPath !== undefined && pathToFileURL(entryPath).href === import.meta.url) {
  const { positionals, values } = parseArgs({ allowPositionals: true,
    options: { runs: { type: "string", default: "5" }, ...SEEDED_OPTIONS } });
  const profile = values.seeded === true ? seededProfile(positionals, values)
    : z.tuple([z.enum(["staging", "development"])]).parse(positionals)[0];
  const repetitions = z.coerce.number().int().min(1).max(20).parse(values.runs);
  process.env[RUNTIME_PROFILE_ENV] = profile;
  await runReadBench({ profile, entry: entryPath, values, run: async workspace => {
    process.stdout.write(`${JSON.stringify(await benchmark(profile, repetitions, workspace), null, 2)}\n`);
  } });
}

async function sampleReads(origin: string, runId: string, day: string, repetitions: number) {
  const results = [];
  for (let index = 0; index < repetitions; index++) {
    const { routes, panelMs } = await measureRunDetailReads(origin, runId, day);
    results.push({ routes, panelMs });
  }
  return results;
}
