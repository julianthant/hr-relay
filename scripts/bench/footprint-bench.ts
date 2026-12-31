import { runBench, trials } from "./bench-result.js";
import { benchGit, freeLockPort } from "./profile-launch.js";
import { arch, availableParallelism, release } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { z } from "zod";
import { RUNTIME_PROFILE_ENV } from "../../src/models/config/secrets.js";
import { serveCloneDashboard } from "./footprint-serve.js";
import { assertBenchRunsParked, withBenchClone } from "./profile-clone.js";
import { checkpoints, spreadPercent, within, type Measured } from "./footprint-processes.js";
import { trial, type Trial } from "./footprint-trial.js";

export { classifyProcesses, parseFootprints, roleChargeDrift, settleBlocker, spreadPercent, UnstableProcessSampleError } from "./footprint-processes.js";
export { dashboardDayUrl } from "./footprint-trial.js";

const profile = "development";
const usage = `npm run web:build
node --import tsx scripts/bench/footprint-bench.ts [--built]
--built builds the backend and starts the bundled dashboard entry with plain node; without it the backend runs from source through tsx.
Requires macOS, installed Chromium, and custody of the stopped, enrolled isolated development copy
(prepared with npm run profile -- development). Runs three fresh copies. Opens one dashboard window
per trial on the day of the recorded Logs run: idle 120 s, read Queue, Logs, Search and
Settings, then idle five minutes.
The idle checkpoint records the private-charge spread by role over the preceding 30 s.
After the reads and after the five-minute idle, wait up to three minutes for the same
processes to stay under 2% private-charge spread for 30 seconds. The 10% repeatability
gate covers total private charge at each checkpoint. Per-role spread, RSS and startup time are reported.
Uses one already-recorded run for the Logs read. Starts no workflows.
Saved output paths that leave the clone are reset to its defaults.
RSS sums include shared pages. Private charge is macOS phys_footprint (kernel task accounting).
The tables exclude the harness and its measurement utilities.`;

async function admitCopy(workspace: string, retainClone: () => void, outside: readonly string[]) {
  const { acquireRuntimeLifetimeLock } = await import("../../src/backend/storage/admission/lifetime-lock.js");
  const { benchAdmission, benchReader } = await import("./bench-store.js");
  const lock = await acquireRuntimeLifetimeLock(0);
  try {
    const machine = benchAdmission(workspace, "exclusive", lock);
    try {
      const registry = machine.readProfileRegistry();
      const row = registry.profiles.find(person => person.profileId === registry.activeProfileId);
      if (row?.lifecycle !== "ready" || row.credentialState !== "saved" || row.duoState !== "ready"
        || (row.registration.onboardingCompletion === undefined && !row.registration.workspace)) throw new Error("footprint-development-workspace-required");
      const person = machine.profiles.admitProfile(row.profileId);
      return inspectPerson(person, row.profileId);
    } finally { machine.release(); }
  } finally {
    await lock.close().catch((error: unknown) => {
      retainClone();
      throw error;
    });
  }

  function inspectPerson(person: ReturnType<typeof benchAdmission>, profileId: string) {
    try {
      if (![person.stateRoot, person.artifactRoot].every(root => within(workspace, root))) throw new Error("footprint-clone-root-refused");
      const path = join(person.stateRoot, "state.db");
      const existing = benchReader(path, 250);
      let logTarget: { runId: string; day: string };
      try {
        assertBenchRunsParked(existing);
        const latest = existing.prepare(`SELECT id AS runId, local_day AS day FROM runs
          WHERE state = 'terminal' AND outcome = 'done' AND parent_id IS NULL
          ORDER BY enqueued_at DESC, id DESC LIMIT 1`).get();
        if (latest === undefined) throw new Error("footprint-dashboard-log-target-missing");
        logTarget = z.strictObject({ runId: z.uuid(), day: z.iso.date() }).parse(latest);
      } finally { existing.close(); }

      if (outside.length > 0) process.stderr.write(`Clone output paths reset: ${outside.join(", ")}\n`);
      return { profileId, logTarget };
    } finally { person.release(); }
  }
}

const serveBuild = fileURLToPath(new URL("../../dist/footprint-bench", import.meta.url));
let builtServe = "";

async function buildServe() {
  const { buildBackend, buildRelay } = await import("../build/backend.js");
  const { BACKEND_BUILD_DIR } = await import("../../src/backend/app/host/backend-entry.js");
  const workers = join(BACKEND_BUILD_DIR, await buildRelay({ pins: [process.pid], lockPort: await freeLockPort() }));
  builtServe = join(serveBuild, await buildBackend(serveBuild, { entries: { "footprint-serve": "scripts/bench/footprint-serve.ts" },
    starts: workers }), "footprint-serve.js");
}

function totals(rows: readonly Measured[]) {
  return { rssBytes: rows.reduce((sum, row) => sum + row.rssBytes, 0), privateBytes: rows.reduce((sum, row) => sum + row.privateBytes, 0) };
}

function metrics(run: Pick<Trial, "readyMs" | "samples">): Map<string, number> {
  const pending = new Set(checkpoints), values = new Map([["start to ready (ms)", run.readyMs]]);
  for (const { checkpoint, processes: rows } of run.samples) {
    if (!pending.delete(checkpoint) || !rows.length) throw new Error(`FAIL footprint-sample-missing: ${checkpoint}`);
    const groups = Map.groupBy(rows, row => row.role).set("total", rows);
    for (const [group, measurements] of groups) {
      for (const [metric, bytes] of Object.entries(totals(measurements))) values.set(`${checkpoint} / ${group} / ${metric}`, bytes);
    }
  }
  if (pending.size || !Number.isFinite(run.readyMs)) throw new Error(`FAIL footprint-sample-missing: ${[...pending].join(", ") || "readyMs"}`);
  return values;
}

export function footprintRepeatability(runs: readonly Pick<Trial, "readyMs" | "samples">[]) {
  runBench("footprint-sample-missing", { readyMs: trials(3) }, { readyMs: runs.map(run => run.readyMs) });
  const tables = runs.map(metrics), keys = new Set(tables.flatMap(table => [...table.keys()]));
  const measures = [...keys].map(key => {
    const { samples } = runBench(`footprint-sample-missing: ${key}`, { samples: trials(3) }, {
      samples: tables.map(table => table.get(key)),
    });
    const ordered = samples.sort((a, b) => a - b);

    const spread = spreadPercent(ordered);
    const gate = key.endsWith(" / total / privateBytes") ? (spread > 10 ? "FAIL" : "PASS") : "reported";
    return { key, ordered, spread, gate };
  });
  return { measures, passed: measures.every(measure => measure.gate !== "FAIL") };
}

function printTrial(index: number, run: Trial) {
  process.stdout.write(`\nTrial ${String(index)} | ready ${run.readyMs.toFixed(1)} ms | backend ready ${run.backendReadyMs.toFixed(1)} ms | starting load ${run.startLoad.join(", ")}\n`);
  for (const { checkpoint, processes: rows, load, roleDrift = new Map<string, number>() } of run.samples) {
    const trees = new Set(rows.flatMap(row => row.browserPid === undefined ? [] : [row.browserPid]));
    process.stdout.write(`\n${checkpoint} | load (1m, 5m, 15m) ${load.join(", ")}\nPID\tChromium root\tRole\tRSS bytes\tPrivate charge bytes\tIdle role drift (%)\n`);
    for (const row of rows) process.stdout.write(`${row.pid}\t${row.browserPid ?? ""}\t${row.role}\t${row.rssBytes}\t${row.privateBytes}\t${roleDrift?.get(row.role)?.toFixed(2) ?? ""}\n`);
    for (const [role, drift] of roleDrift) {
      if (!rows.some(row => row.role === role)) process.stdout.write(`\t\t${role}\t0\t0\t${drift.toFixed(2)}\n`);
    }
    for (const pid of trees) {
      const total = totals(rows.filter(row => row.browserPid === pid));
      process.stdout.write(`\t${pid}\tChromium tree subtotal\t${total.rssBytes}\t${total.privateBytes}\t\n`);
    }
    const total = totals(rows);
    process.stdout.write(`\t\tRelay total\t${total.rssBytes}\t${total.privateBytes}\t\n`);
  }
}

async function runBenchmark(built: boolean) {
  if (process.platform !== "darwin") throw new Error("footprint-mac-required");
  const repo = fileURLToPath(new URL("../..", import.meta.url));
  const git = (...args: string[]) => benchGit(["-C", repo, ...args]);
  const commit = git("rev-parse", "HEAD"), upstream = git("rev-parse", "origin/development");
  const tree = git("rev-parse", "HEAD^{tree}");
  if (git("status", "--porcelain", "--untracked-files=no") !== "") throw new Error("footprint-tracked-changes-refused");
  if (built) await buildServe();
  const stop = new AbortController();
  const abort = () => stop.abort(new Error("footprint-benchmark-interrupted"));
  process.once("SIGTERM", abort);
  process.once("SIGINT", abort);
  const runs: Trial[] = [];
  process.stdout.write(`${built ? "Built" : "Source"} backend | commit ${commit} | origin/development ${upstream} | macOS ${release()} ${arch()} | ${String(availableParallelism())} CPUs | Node ${process.version}\n`);
  try {
    for (let i = 1; i <= 3; i++) {
      stop.signal.throwIfAborted();
      process.stderr.write(`Footprint trial ${String(i)} of 3\n`);
      await withBenchClone(profile, async (workspace, retainClone, { outside }) => {
        const admitted = await admitCopy(workspace, retainClone, outside);
        const run = await trial({ workspace, ...admitted, builtServe: built ? builtServe : "", entry: import.meta.url, signal: stop.signal, retainClone });
        printTrial(i, run);
        if (run.failure === undefined) runs.push(run);
        else process.stderr.write(`Trial ${String(i)} incomplete: ${run.failure}\n`);
      });
    }
  } finally {
    process.removeListener("SIGTERM", abort);
    process.removeListener("SIGINT", abort);
  }
  if (git("rev-parse", "HEAD^{tree}") !== tree || git("status", "--porcelain", "--untracked-files=no") !== "") {
    throw new Error("footprint-checkout-changed");
  }
  if (runs.length !== 3) {
    process.stdout.write(`Three-trial 10% gate: FAIL missing footprint trial (${String(runs.length)} of 3 trials completed)\n`);
    process.exitCode = 1;
    return;
  }

  const { measures, passed } = footprintRepeatability(runs);
  process.stdout.write("\nRepeatability (max minus min, divided by min)\nMetric\tMin\tMedian\tMax\tSpread\tGate\n");
  for (const { key, ordered, spread, gate } of measures) {
    process.stdout.write(`${key}\t${ordered.map(value => value.toFixed(1)).join("\t")}\t${spread.toFixed(2)}%\t${gate}\n`);
  }
  process.stdout.write(`Three-trial 10% gate: ${passed ? "PASS" : "FAIL"}\n`);
  if (!passed) process.exitCode = 1;
}

async function main() {
  const { values } = parseArgs({ options: { help: { type: "boolean" }, serve: { type: "string" }, built: { type: "boolean" } } });
  if (values.help) {
    process.stdout.write(`${usage}\n`);
    return;
  }
  process.env[RUNTIME_PROFILE_ENV] = profile;
  if (values.serve !== undefined) await serveCloneDashboard(values.serve);
  else await runBenchmark(values.built === true);
}

const entry = process.argv[1];
if (entry !== undefined && pathToFileURL(entry).href === import.meta.url) {
  try {
    await main();
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("FAIL footprint-sample-missing")) throw error;
    const ownError = error instanceof Error ? /^footprint-[\w-]+(?: \d+)?$/u.exec(error.message)?.[0] : undefined;
    const kind = error instanceof Error && /^(?:TimeoutError|ZodError|TypeError|SyntaxError)$/u.test(error.name) ? ` (${error.name})` : "";
    process.stderr.write(`${ownError ?? "footprint-benchmark-failed"}${kind}\n`);
    process.exitCode = 1;
  }
}
