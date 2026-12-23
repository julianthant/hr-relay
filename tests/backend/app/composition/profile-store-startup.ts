import { existsSync, lstatSync, realpathSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

const hooks = registerHooks({ resolve(specifier, context, nextResolve) {
  return specifier.endsWith(".css") ? { url: "data:text/javascript,", shortCircuit: true } : nextResolve(specifier, context);
} });
const repoRoot = fileURLToPath(new URL("../../../..", import.meta.url));
const phaseTimes = new Map<string, number[]>();
const record = (phase: string, elapsedMs: number) => {
  const times = phaseTimes.get(phase) ?? [];
  times.push(elapsedMs);
  phaseTimes.set(phase, times);
};
function timed<T>(phase: string, work: () => T): T {
  const started = performance.now();
  try { return work(); } finally { record(phase, performance.now() - started); }
}
async function timedAsync<T>(phase: string, work: () => Promise<T>): Promise<T> {
  const started = performance.now();
  try { return await work(); } finally { record(phase, performance.now() - started); }
}

function assertPrivateWorkspace(workspace: string): void {
  const within = relative(realpathSync(tmpdir()), workspace);
  const access = lstatSync(workspace);
  if (within === "" || within === ".." || within.startsWith(".." + sep) || isAbsolute(within)
    || !access.isDirectory() || realpathSync(workspace) !== workspace || (access.mode & 0o077) !== 0
    || (process.getuid !== undefined && access.uid !== process.getuid())) throw new Error("profile-startup-private-temp-workspace-required");
}

async function measurementDependencies(workspace: string) {
  if (!existsSync(join(workspace, ".tracker", "control", "installation.json"))) throw new Error("profile-startup-established-copy-required");
  const fixtureKeys = existsSync(join(workspace, ".tracker", "fixture-keychain"));
  const { rebuildRuntimeIsolation, useCopySigninFixtureWorkspace } = await import("../../../../src/backend/app/config/runtime-isolation.js");
  if (fixtureKeys) useCopySigninFixtureWorkspace(workspace);
  const localhostFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error("profile-startup-external-fetch-refused"); };
  const { osCredentialSecretStore } = await import("../../../../src/backend/storage/configuration/credential-key-custody.js");
  const refuseCredentialChange = () => { throw new Error("profile-startup-keychain-write-refused"); };
  osCredentialSecretStore.set = refuseCredentialChange;
  osCredentialSecretStore.delete = refuseCredentialChange;
  const { hostConfigFacts } = await import("../../../../src/models/config/host-display.js");
  const { PublicProfileStateSchema } = await import("../../../../src/models/profiles/public-profile.js");
  const { profileBrowserClosure } = await import("../../../../src/backend/runtime/browser/profile-browser-closure.js");
  const { acquireDashboardEntrypointAdmission } = await import("../../../../src/backend/storage/admission/bootstrap-admission.js");
  const { RuntimeLifetimeLock } = await import("../../../../src/backend/storage/admission/lifetime-lock.js");
  const { AuthorityDatabase } = await import("../../../../src/backend/storage/sqlite/authority-database.js");
  const { composeDashboardApplication } = await import("../../../../src/backend/app/composition/dashboard/compose.js");
  const { StartupObservationSchema, startupObservations } = await import("../../../../src/backend/app/composition/dashboard/startup-observation.js");
  const { completePendingShutdownBackup } = await import("../../../../src/backend/app/bootstrap/secure-env-bootstrap.js");
  const storage = await import("../../../../src/backend/app/composition/startup-person-stores.js");
  const { backupRegisteredPeopleAtCleanShutdown } = await import("../../../../src/backend/app/composition/shutdown-backup.js");
  const { readPendingShutdownBackup, removePendingShutdownBackup, writePendingShutdownBackup } =
    await import("../../../../src/backend/storage/maintenance/shutdown-backup-launch.js");
  const { systemClock } = await import("../../../../src/rules/time/clock.js");
  return { fixtureKeys, rebuildRuntimeIsolation, localhostFetch, hostConfigFacts, PublicProfileStateSchema, profileBrowserClosure,
    acquireDashboardEntrypointAdmission, RuntimeLifetimeLock, AuthorityDatabase, composeDashboardApplication,
    StartupObservationSchema, startupObservations, completePendingShutdownBackup, storage, backupRegisteredPeopleAtCleanShutdown,
    readPendingShutdownBackup, removePendingShutdownBackup, writePendingShutdownBackup, systemClock };
}

type Measurement = Awaited<ReturnType<typeof measurementDependencies>>;

function observeStartup({ AuthorityDatabase, profileBrowserClosure, StartupObservationSchema, startupObservations }: Measurement) {
  const { stopped } = AuthorityDatabase;
  const { inspectRegisteredPersonAtStartup: inspect, openStoppedStartupRecovery: recoverOpen, inspectEvidenceSchemaUpgrade: inspectEvidence } = stopped;
  const open = AuthorityDatabase.open.bind(AuthorityDatabase);
  const probeBrowsers = profileBrowserClosure.probeClosed.bind(profileBrowserClosure);
  let recoveryOpens = 0;
  const observers: Pick<typeof stopped, "inspectRegisteredPersonAtStartup" | "inspectEvidenceSchemaUpgrade" | "openStoppedStartupRecovery"> = {
    inspectRegisteredPersonAtStartup: (...args) => timed("registered inspection", () => inspect(...args)),
    inspectEvidenceSchemaUpgrade: (...args) => timed("evidence upgrade inspection", () => inspectEvidence(...args)),
    openStoppedStartupRecovery: (...args) => timed("recovery authority open", () => {
      const database = recoverOpen(...args);
      recoveryOpens++;
      return database;
    }),
  };
  Object.assign(stopped, observers);
  profileBrowserClosure.probeClosed = (...args) => timedAsync("retained browser closure", () => probeBrowsers(...args));
  AuthorityDatabase.open = (...args) => {
    const database = timed("profile authority open", () => open(...args));
    const { dashboardHistory } = database.history;
    Object.assign(database.history, { dashboardHistory: () => timed("history admission", dashboardHistory) });
    return database;
  };
  const firstPasses = new Map<string, string>();
  const observe = (message: unknown): void => {
    const { phase, elapsedMs, outcome } = StartupObservationSchema.parse(message);
    record(phase, elapsedMs);
    firstPasses.set(phase, outcome);
  };
  startupObservations.subscribe(observe);
  return { firstPasses, observe, recoveryOpens: () => recoveryOpens };
}

function assertStartupSelection(check:
  | { phase: "before-boot"; fixtureKeys: boolean; profileId: string | null }
  | { phase: "before-state" | "after-state"; expected: number; observed: number }
): void {
  if (check.phase === "before-boot") {
    if (check.fixtureKeys && check.profileId === null) throw new Error("profile-startup-fixture-selection-lost");
    return;
  }
  if (check.observed !== check.expected) throw new Error(check.phase === "before-state"
    ? "profile-startup-opened-before-state-read" : "profile-startup-session-generation-unproved");
}

async function measureShell(deps: Measurement, workspace: string, bootOnly: boolean, context: {
  lifetime: Awaited<ReturnType<Measurement["RuntimeLifetimeLock"]["acquire"]>>; firstPasses: Map<string, string>;
}) {
  const { lifetime, firstPasses } = context;
  const { acquireDashboardEntrypointAdmission, profileBrowserClosure, composeDashboardApplication, fixtureKeys,
    rebuildRuntimeIsolation, localhostFetch, PublicProfileStateSchema } = deps;
  const admission = await acquireDashboardEntrypointAdmission(profileBrowserClosure, workspace, "shared", lifetime);
  let app: Awaited<ReturnType<typeof composeDashboardApplication>> | undefined;
  let readingState = false, authorityReady = false;
  try {
    const beforeBoot = admission.readProfileRegistry();
    assertStartupSelection({ phase: "before-boot", fixtureKeys, profileId: beforeBoot.activeProfileId });
    app = await composeDashboardApplication({ admission, isolation: rebuildRuntimeIsolation, repoRoot, lifetimeLock: lifetime,
      backendPortOverride: 0, frontendPortOverride: 0, loopDelay: false, env: {}, shutdownBackup: async () => {},
      onInitialPreflight: report => {
        if (!readingState) throw new Error("profile-startup-opened-before-state-read");
        authorityReady = report.results.some(result => result.check === "authority.health" && result.status === "pass");
      },
      workerProcess: { spawn: () => { throw new Error("profile-startup-workflow-worker-refused"); } },
    });
    const origin = `http://127.0.0.1:${String(app.port)}`;
    const registry = admission.readProfileRegistry(), profileId = registry.activeProfileId;
    if (profileId === null) throw new Error("profile-startup-resumable-selection-required");
    assertStartupSelection({ phase: "before-state", expected: beforeBoot.sessionGeneration, observed: registry.sessionGeneration });
    readingState = true;
    const stateResponse = await localhostFetch(origin + "/api/v1/profile/state");
    const state = PublicProfileStateSchema.parse(await stateResponse.json());
    if (!stateResponse.ok || state.state !== "active" || state.profileId !== profileId) throw new Error("profile-startup-shell-not-ready");
    assertStartupSelection({ phase: "after-state", expected: beforeBoot.sessionGeneration + 1, observed: state.epoch });
    if (!stateResponse.headers.has("x-relay-session")) throw new Error("profile-startup-credential-not-issued");
    if (!authorityReady) throw new Error("profile-startup-authority-preflight-unproved");
    record("launch to shell ready", performance.now());
    if (bootOnly) return;
    const deadline = performance.now() + 60_000;
    while (firstPasses.size < 3 && performance.now() < deadline) await delay(10);
    if (firstPasses.size !== 3 || [...firstPasses.values()].includes("failed")) throw new Error("profile-startup-observer-first-pass-unproved");
  } finally { if (app === undefined) admission.release(); else await app.stop(); }
}

async function measure(workspace: string, bootOnly: boolean): Promise<void> {
  const deps = await measurementDependencies(workspace);
  const { RuntimeLifetimeLock, hostConfigFacts, storage, fixtureKeys, completePendingShutdownBackup, readPendingShutdownBackup,
    removePendingShutdownBackup, writePendingShutdownBackup, backupRegisteredPeopleAtCleanShutdown, systemClock, startupObservations } = deps;
  const { firstPasses, observe, recoveryOpens } = observeStartup(deps);
  record("launch to startup admission", performance.now());
  const lifetime = await RuntimeLifetimeLock.acquire(0);
  try {
    const host = hostConfigFacts({});
    const unboundSource = join(workspace, "startup-profile-unused-source");
    if (existsSync(unboundSource)) throw new Error("profile-startup-unbound-source-required");
    await timedAsync("fixed layout admission", () => storage.prepareApplicationDataWorkspace(unboundSource, workspace, lifetime, { hostFacts: host }));
    await timedAsync("person-store startup", () => storage.initializeRegisteredPersonStores(workspace, lifetime, host));
    if (fixtureKeys && recoveryOpens() !== 1) throw new Error("profile-startup-fixture-recovery-unproved");
    await timedAsync("pending backup closure", () => completePendingShutdownBackup({
      read: () => readPendingShutdownBackup(workspace), remove: () => removePendingShutdownBackup(workspace),
      write: remaining => writePendingShutdownBackup(workspace, remaining),
      backup: people => backupRegisteredPeopleAtCleanShutdown(workspace, lifetime, systemClock, people),
    }));
    await measureShell(deps, workspace, bootOnly, { lifetime, firstPasses });
  } finally {
    await lifetime.close();
    startupObservations.unsubscribe(observe);
    console.table([...phaseTimes].map(([phase, ms]) => ({ phase, calls: ms.length, totalMs: Math.round(ms.reduce((sum, value) => sum + value, 0)),
      outcome: firstPasses.get(phase) ?? "" })));
  }
}

try {
  const [first, second, extra] = process.argv.slice(2);
  const seedRequested = first === "--seed";
  const bootOnly = first === "--boot-only";
  const hasOption = seedRequested || bootOnly;
  const selected = hasOption ? second : first;
  if (selected === undefined || selected.startsWith("--") || (hasOption ? extra !== undefined : second !== undefined))
    throw new Error("usage: profile-store-startup [--seed|--boot-only] WORKSPACE");
  const workspace = resolve(selected);
  assertPrivateWorkspace(workspace);
  if (seedRequested) {
    const { seed } = await import("./profile-store-startup-seed.js");
    await seed(workspace);
  } else await measure(workspace, bootOnly);
} catch (error) {
  const { serializeErrorCauses } = await import("../../../../src/models/failures/error-origins.js");
  const causes = serializeErrorCauses(error).map(({ name, code }) => ({ name, code }));
  const reason = error instanceof Error && /^profile-startup-[A-Za-z0-9_-]+$/u.test(error.message) ? error.message : undefined;
  process.stderr.write(JSON.stringify({ code: "profile-store-startup-failed", reason, causes }) + "\n");
  process.exitCode = 1;
} finally { hooks.deregister(); }
