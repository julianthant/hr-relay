import { runBench } from "./bench-result.js";
import { benchGit, startBenchRuntime } from "./profile-launch.js";
import { availableParallelism, loadavg } from "node:os";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { z } from "zod";
import { NotificationBacklog, seededNotificationDrain } from "./seeded-notification-drain.js";
import { nativeStatePath, runReadBench } from "./seeded-store.js";
import { SEEDED_OPTIONS, seededProfile } from "./seeded-store-options.js";
import { RUNTIME_PROFILE_ENV } from "../../src/models/config/secrets.js";
import { WireErrorSchema } from "../../src/models/dashboard/primitives.js";
import { searchPartitionDay } from "../../src/models/dashboard/search-calendar.js";
import { DashboardStreamEnvelopeSchema } from "../../src/models/dashboard/subscription.js";
import { systemClock } from "../../src/rules/time/clock.js";

const READ_DEADLINE_MS = 20_000;

class RequestDeadline {
  readonly signal: AbortSignal;
  readonly #started = systemClock.monotonicMs();
  constructor(readonly request: string, readonly timeoutMs: number) { this.signal = AbortSignal.timeout(timeoutMs); }
  named(cause: unknown, detail = ""): unknown {
    if (!this.signal.aborted) return cause;
    const elapsed = Math.round(systemClock.monotonicMs() - this.#started);
    return new Error(`run-detail-bench-request-timeout: ${this.request} after ${String(elapsed)} ms of ${String(this.timeoutMs)} ms${detail}`, { cause });
  }
}

function envelopeLabel(event: ReturnType<typeof DashboardStreamEnvelopeSchema.parse>) {
  return event.type === "reset-required" ? `${event.type}:${event.reason}` : event.type;
}

function runPanel(data: string, runId: string, seen: string[]) {
  const event = DashboardStreamEnvelopeSchema.parse(JSON.parse(data.slice(6)));
  seen.push(envelopeLabel(event));
  if (event.type === "reset-required") return "reset";
  if (!("rows" in event)) return undefined;
  for (const row of event.rows) {
    if (row.model !== "run-panel" || row.key !== runId) continue;
    if (row.value.state === "refused") throw new Error(`run-detail-bench-panel-refused: ${row.value.error.code}`);
    return { ...row, value: row.value };
  }
  return undefined;
}

async function takeRunPanel(origin: string, target: { runId: string; day: string }, deadlineMs: number) {
  const path = `/events/v1?topics=${encodeURIComponent(`dashboard-day:${target.day},run:${target.runId}`)}`;
  const deadline = new RequestDeadline(`GET ${path}`, deadlineMs);
  const seen: string[] = [];
  let resets = 0;
  try {
    for (;;) {
      const panel = await readRunPanel(await fetch(origin + path, { signal: deadline.signal }), target.runId, seen);
      if (panel !== "reset") return { panel, resets };
      resets += 1;
    }
  } catch (cause) {
    throw deadline.named(cause, `; resets: ${String(resets)}; envelopes: ${seen.join(", ") || "none"}`);
  }
}

const StreamRetryRefusal = WireErrorSchema.extend({
  code: z.enum(["STORAGE_SNAPSHOT_CHANGED", "DASHBOARD_SNAPSHOT_OVERTAKEN"]), retryable: z.literal(true),
});

async function streamRefusal(response: Response, seen: string[]) {
  const body: unknown = await response.json().catch((error: unknown) => error);
  const retry = response.status === 503 ? StreamRetryRefusal.safeParse(body) : undefined;
  if (retry?.success !== true) throw new Error(`run-detail-bench-stream-status: ${String(response.status)}`, { cause: body });
  seen.push(`503:${retry.data.code}`);
  return "reset" as const;
}

async function readRunPanel(response: Response, runId: string, seen: string[]) {
  if (!response.ok || response.body === null) return streamRefusal(response, seen);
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
      const panel = runPanel(data, runId, seen);
      if (panel !== undefined) return panel;
    }
    return undefined;
  }
}

async function readRoute(origin: string, path: string, deadlineMs: number) {
  const deadline = new RequestDeadline(`GET ${path}`, deadlineMs);
  try {
    const response = await fetch(origin + path, { signal: deadline.signal });
    if (!response.ok) throw new Error(`run-detail-bench-route-status: ${path} ${String(response.status)}`);
    return (await response.arrayBuffer()).byteLength;
  } catch (cause) {
    throw deadline.named(cause);
  }
}

export async function measureRunDetailReads(origin: string, runId: string, day: string, deadlineMs = READ_DEADLINE_MS) {
  const prefix = `/api/v1/runs/${runId}`;
  const routes = [];
  for (const suffix of ["", "/logs", "/attempt-history"] as const) {
    const started = systemClock.monotonicMs();
    const bytes = await readRoute(origin, prefix + suffix, deadlineMs);
    routes.push({ route: suffix || "/", ms: systemClock.monotonicMs() - started, bytes });
  }
  const started = systemClock.monotonicMs();
  const { panel, resets } = await takeRunPanel(origin, { runId, day }, deadlineMs);
  return { routes, panelMs: systemClock.monotonicMs() - started, streamResets: resets, panel };
}

const route = (name: string) => z.strictObject({ route: z.literal(name), ms: z.number(), bytes: z.int() });
const RunDetailTrial = z.strictObject({ panelMs: z.number(), streamResets: z.int().nonnegative(), routes: z.tuple([route("/"), route("/logs"), route("/attempt-history")]) });

function panelSummary(trials: readonly Pick<z.infer<typeof RunDetailTrial>, "panelMs">[]) {
  const sorted = trials.map(({ panelMs }) => panelMs).sort((left, right) => left - right);
  const minMs = sorted.at(0), maxMs = sorted.at(-1);
  const lower = sorted[Math.floor((sorted.length - 1) / 2)], upper = sorted[Math.floor(sorted.length / 2)];
  if (minMs === undefined || maxMs === undefined || lower === undefined || upper === undefined) return { trials: 0 };
  return { trials: sorted.length, minMs, medianMs: (lower + upper) / 2, maxMs };
}

export function summarizePanels(trials: readonly Pick<z.infer<typeof RunDetailTrial>, "panelMs" | "streamResets">[]) {
  const withoutRetries = trials.filter(({ streamResets }) => streamResets === 0);
  return { allTrials: panelSummary(trials), withoutRetries: panelSummary(withoutRetries), trialsWithRetries: trials.length - withoutRetries.length };
}

const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);

export async function withClose<T>(work: () => Promise<T>, close: () => unknown, report?: (result: T) => void): Promise<T> {
  let result: T;
  try {
    result = await work();
    report?.(result);
  } catch (cause) {
    try { await close(); }
    catch (closing) {
      throw new AggregateError([cause, closing], `${errorText(cause)}; shutdown also failed: ${errorText(closing)}`, { cause: closing });
    }
    throw cause;
  }
  await close();
  return result;
}

function refuseWorkers() {
  const controller = new AbortController();
  return { signal: controller.signal, spawn: (): never => {
    const error = new Error("run-detail-bench-workflow-start-refused");
    controller.abort(error);
    throw error;
  } };
}

async function benchmark(profile: "staging" | "development", repetitions: number, workspace: string, seeded: boolean) {
  const [{ rebuildRuntimeIsolation }, { composeProfileRuntime },
    { benchAdmission }, { acquireRuntimeLifetimeLock }] = await Promise.all([
    import("../../src/backend/app/config/runtime-isolation.js"),
    import("../../src/backend/app/composition/profile-runtime.js"),
    import("./bench-store.js"),
    import("../../src/backend/storage/admission/lifetime-lock.js"),
  ]);
  const drain = seeded ? seededNotificationDrain(nativeStatePath(workspace)) : undefined;
  const lock = await acquireRuntimeLifetimeLock(0);
  return withClose(async () => {
    const admission = benchAdmission(workspace, "exclusive", lock);
    return withClose(async () => {
      const owner = composeProfileRuntime({ admission, clock: systemClock, hostFacts: { primaryDisplay: null } });
      return withClose(() => measureProfile(owner, admission, lock), () => owner.logout.close());
    }, () => { admission.release(); });
  }, () => lock.close());

  async function measureProfile(owner: ReturnType<typeof composeProfileRuntime>, admission: ReturnType<typeof benchAdmission>, lock: Awaited<ReturnType<typeof acquireRuntimeLifetimeLock>>) {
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
    const unexpectedWorker = refuseWorkers();
    const runtime = await startBenchRuntime({ admission, lifetimeLock: lock, repoRoot: process.cwd(),
      profile: { runtime: owner, token: selected.token }, isolation: rebuildRuntimeIsolation,
      workerProcess: { spawn: unexpectedWorker.spawn },
    });
    return withClose(async () => {
      const origin = `http://127.0.0.1:${runtime.port}`;
      const day = searchPartitionDay(new Date(run.envelope.enqueuedAt));
      const notificationBacklog = await drain?.();
      const results = await sampleReads(origin, run.envelope.runId, day, repetitions);
      unexpectedWorker.signal.throwIfAborted();
      runBench("run detail", { results: z.array(RunDetailTrial).length(repetitions), notificationBacklog: NotificationBacklog.optional() },
        { results, notificationBacklog });
      return { profile, node: process.version, commit: benchGit(),
        host: { cpus: availableParallelism(), loadavg: loadavg() }, notificationBacklog, panels: summarizePanels(results), results };
    }, () => runtime.stop(), report => { process.stdout.write(`${JSON.stringify(report, null, 2)}\n`); });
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
    await benchmark(profile, repetitions, workspace, values.seeded === true);
  } });
}

async function sampleReads(origin: string, runId: string, day: string, repetitions: number) {
  const results = [];
  for (let index = 0; index < repetitions; index++) {
    const { routes, panelMs, streamResets } = await measureRunDetailReads(origin, runId, day);
    results.push({ routes, panelMs, streamResets });
  }
  return results;
}
