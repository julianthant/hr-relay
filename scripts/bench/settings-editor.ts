import { runBench } from "./bench-result.js";
import { benchGit } from "./profile-launch.js";
import { availableParallelism, loadavg } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { z } from "zod";
import { runReadBenchOnClone } from "./profile-clone.js";
import { probePrimaryDisplay } from "../../src/backend/app/host/primary-display.js";
import { hostConfigFacts } from "../../src/models/config/host-display.js";
import { hostAwareResolutionEnvironment, RUNTIME_PROFILE_ENV } from "../../src/models/config/secrets.js";
import { systemClock, type Clock } from "../../src/rules/time/clock.js";

const percentile = (values: readonly number[], p: number) => {
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1)] ?? Number.NaN;
};

async function editorDependencies() {
  const [{ composeProfileRuntime }, { benchAdmission }, { acquireRuntimeLifetimeLock },
    { createComposedDashboardReadHost }, { composeSettings }, { activeSettingsRuntimeIdentity }, { buildSettingsEditor }] = await Promise.all([
    import("../../src/backend/app/composition/profile-runtime.js"),
    import("./bench-store.js"),
    import("../../src/backend/storage/admission/lifetime-lock.js"),
    import("../../src/backend/app/composition/dashboard/runtime-resources.js"),
    import("../../src/backend/app/composition/dashboard/settings.js"),
    import("../../src/backend/runtime/settings/settings-runtime.js"),
    import("../../src/backend/runs/queries/settings-editor.js"),
  ]);
  return { composeProfileRuntime, benchAdmission, acquireRuntimeLifetimeLock, createComposedDashboardReadHost, composeSettings, activeSettingsRuntimeIdentity, buildSettingsEditor };
}

export async function benchmark(profile: "staging" | "development", repetitions: number, workspace: string) {
  const deps = await editorDependencies();
  const { acquireRuntimeLifetimeLock, benchAdmission } = deps;
  const lock = await acquireRuntimeLifetimeLock(0);
  try {
    const admission = benchAdmission(workspace, "exclusive", lock);
    try { return await measureProfile(deps, admission, profile, repetitions); } finally { admission.release(); }
  } finally { await lock.close(); }
}

type EditorDependencies = Awaited<ReturnType<typeof editorDependencies>>;

async function measureProfile(deps: EditorDependencies, admission: ReturnType<EditorDependencies["benchAdmission"]>,
  profile: string, repetitions: number) {
  const { composeProfileRuntime, createComposedDashboardReadHost, composeSettings, activeSettingsRuntimeIdentity, buildSettingsEditor } = deps;
  const environment = hostAwareResolutionEnvironment(probePrimaryDisplay), hostFacts = hostConfigFacts(environment);
  const owner = composeProfileRuntime({ admission, clock: systemClock, hostFacts });
  try {
    const selected = owner.storage.session.openInstallationPerson({ at: systemClock.now().toISOString() });
    if (selected.state !== "active") throw new Error("settings-editor-bench-copy-workspace-required");
    const context = owner.storage.selectedContext(selected.token);
    const lanes = createComposedDashboardReadHost({ admission: context.admission, database: context.database, clock: systemClock });
    try {
      let read = 0, protectedCpuMs = 0, buildCpuMs = 0;
      const fiscalYear = systemClock.fiscalYear();
      const clock: Clock = { ...systemClock, fiscalYear: (at?: Date) => at === undefined ? fiscalYear + (read % 2) : systemClock.fiscalYear(at) };
      const selectedId = admission.readProfileRegistry().activeProfileId;
      if (selectedId === null) throw new Error("settings-editor-bench-profile-missing");
      const stateRoot = join(admission.stateRoot, "profiles", selectedId);
      const runtimeStoragePair = Object.freeze({ stateRoot, artifactRoot: join(stateRoot, "artifacts") });
      const { editable } = composeSettings({ database: context.database, readLanes: lanes, hostFacts, clock, active: activeSettingsRuntimeIdentity, runtimeStoragePair,
        environment, credentials: { ...context.credentials, read: () => {
          const cpu = process.threadCpuUsage();
          try { return context.credentials.read(); } finally { const used = process.threadCpuUsage(cpu); protectedCpuMs += (used.user + used.system) / 1000; }
        } }, resolveSettings: context.resolveSettings, buildEditor: deps => {
          const cpu = process.threadCpuUsage();
          try { return buildSettingsEditor(deps); } finally { const used = process.threadCpuUsage(cpu); buildCpuMs += (used.user + used.system) / 1000; }
        } });
      read = 1;
      await editable();
      const samples = [];
      for (read = 0; read < repetitions; read++) {
        protectedCpuMs = 0; buildCpuMs = 0;
        const cpu = process.threadCpuUsage(), started = systemClock.monotonicMs();
        await editable();
        const used = process.threadCpuUsage(cpu), mainCpuMs = (used.user + used.system) / 1000;
        samples.push({ mainCpuMs, buildCpuMs, protectedReadCpuMs: protectedCpuMs, editorCpuMs: mainCpuMs - protectedCpuMs, wallMs: systemClock.monotonicMs() - started });
      }
      return editorReport(profile, samples, repetitions);
    } finally { await lanes.close(); }
  } finally { await owner.logout.close(); }
}

function editorReport(profile: string, samples: { mainCpuMs: number; protectedReadCpuMs: number; editorCpuMs: number; buildCpuMs: number; wallMs: number }[], repetitions: number) {
  const stats = (values: readonly number[]) => ({ p50: percentile(values, 0.5), p95: percentile(values, 0.95), max: Math.max(...values) });
  const sample = z.strictObject({ mainCpuMs: z.number(), buildCpuMs: z.number(), protectedReadCpuMs: z.number(), editorCpuMs: z.number(), wallMs: z.number() });
  runBench("settings", { samples: z.array(sample).length(repetitions) }, { samples });
  const build = samples.map(sample => sample.buildCpuMs);
  return { profile, node: process.version, commit: benchGit(),
    host: { cpus: availableParallelism(), loadavg: loadavg() },
    mainCpuMs: stats(samples.map(sample => sample.mainCpuMs)), protectedReadCpuMs: stats(samples.map(sample => sample.protectedReadCpuMs)),
    editorCpuMs: stats(samples.map(sample => sample.editorCpuMs)), buildCpuMs: stats(build),
    gate: { measure: "buildCpuMs", limitMs: 5, everySampleBuilt: build.every(ms => ms > 0), pass: build.every(ms => ms > 0) && Math.max(...build) <= 5 }, samples };
}

const entryPath = process.argv[1];
if (entryPath !== undefined && pathToFileURL(entryPath).href === import.meta.url) {
  const { positionals, values } = parseArgs({ allowPositionals: true, options: { runs: { type: "string", default: "20" } } });
  const [profile] = z.tuple([z.enum(["staging", "development"])]).parse(positionals);
  const repetitions = z.coerce.number().int().min(1).max(200).parse(values.runs);
  process.env[RUNTIME_PROFILE_ENV] = profile;
  await runReadBenchOnClone(profile, entryPath, async workspace => {
    const report = await benchmark(profile, repetitions, workspace);
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return report.gate.pass;
  });
}
