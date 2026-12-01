import { execFileSync, fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants, cpSync, lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { registerHooks } from "node:module";
import { availableParallelism, loadavg, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { z } from "zod";
import { hasUnprovedSourceClosure } from "../../src/backend/storage/source-closure.js";
import { runtimeProfiles } from "../../src/models/config/define-runtime-isolation.js";
import { RUNTIME_PROFILE_ENV, workerBootstrapEnvironment } from "../../src/models/config/secrets.js";
import type { TimelineEventRecord } from "../../src/models/events/timeline.js";
import { WorkflowIdSchema } from "../../src/rules/identity/ids.js";
import { sanitizeDebugText } from "../../src/rules/redaction/redaction.js";
import { systemClock } from "../../src/rules/time/clock.js";
import { bindG4LogPush, G4LogPushRequestSchema, G4LogRunSchema, readG4LogPush, type G4LogPushRequest } from "./read-lanes-log-push.js";
import { withG4WorkerDiagnostics } from "./read-lanes-worker-diagnostics.js";

/** G2: each shape passes on its own when every run is ready within this time and adds at most this RSS. */
const READY_LIMIT_MS = 5_000;
const ADDED_RSS_LIMIT_BYTES = 350 * 1024 * 1024;
const SETTLE_MS = 500;
const CLONE_PREFIX = "relay-read-lanes-";

const ShapeSchema = z.enum(["A", "B"]);
type Shape = z.infer<typeof ShapeSchema>;
const CopyProfileSchema = z.enum(["staging", "development"]);
type CopyProfile = z.infer<typeof CopyProfileSchema>;
const LANES = Object.freeze({ A: ["navigation"], B: ["navigation", "search"] } as const);

const RunSchema = z.strictObject({ shape: ShapeSchema, readyMs: z.number().nonnegative(), firstReadMs: z.number().nonnegative(),
  rssBeforeBytes: z.int().positive(), rssReadyBytes: z.int().positive(), rssAfterReadBytes: z.int().positive(), addedRssBytes: z.int(),
  historyArchive: z.boolean(), cursorOffset: z.int().nonnegative(), timelineHighWater: z.int().nonnegative() });
type Run = z.infer<typeof RunSchema>;

/** One shape in one fresh process: open the copy's store as the dashboard does, then start the real read host. */
async function measure(shape: Shape, workspace: string, lockPort: number): Promise<Run> {
  const [{ acquireRuntimeLifetimeLock }, { acquireEntrypointAdmission }, { createCredentialStore }, { AuthorityDatabase },
    { createDashboardReadHost }, { createDashboardBackgroundReader }] = await Promise.all([
    import("../../src/backend/storage/admission/lifetime-lock.js"),
    import("../../src/backend/storage/admission/bootstrap-admission.js"),
    import("../../src/backend/storage/configuration/credential-store.js"),
    import("../../src/backend/storage/sqlite/authority-database.js"),
    import("../../src/backend/storage/sqlite/dashboard-read-host.js"),
    import("../../src/backend/storage/sqlite/dashboard-background-read-worker.js"),
  ]);
  const lock = await acquireRuntimeLifetimeLock(lockPort);
  try {
    const machine = acquireEntrypointAdmission(workspace, "exclusive", lock);
    try {
      const { activeProfileId } = machine.readProfileRegistry();
      if (activeProfileId === null) throw new Error("read-lanes-bench-sign-in-required: sign in to the copy and quit without signing out");
      const admission = machine.admitProfile(activeProfileId);
      try {
        const credentials = createCredentialStore({ admission, stateRoot: admission.stateRoot });
        const database = AuthorityDatabase.open(admission, { path: join(admission.stateRoot, "state.db"), busyTimeoutMs: 5000,
          migrationOwner: "read-lanes-bench" }, systemClock, undefined, undefined, undefined, credentials);
        try {
          const history = database.dashboardHistory();
          if (history === database) throw new Error("read-lanes-bench-history-required: import history with the profile copy command first");
          const cursorOffset = history.timelineCursorOffset(), timelineHighWater = history.authority.timelineEvents.highWaterMark();
          await delay(SETTLE_MS);
          const rssBeforeBytes = process.memoryUsage.rss();
          const started = performance.now();
          const lanes = createDashboardReadHost({ admission, database, clock: systemClock, lanes: LANES[shape],
            entry: new URL("../../src/backend/app/composition/dashboard/read-lane-entry.js", import.meta.url) });
          try {
            await lanes.ready;
            const readyMs = performance.now() - started;
            const rssReadyBytes = process.memoryUsage.rss();
            const reading = performance.now();
            const reader = createDashboardBackgroundReader(lanes);
            const page = await reader.read({ after: 0, limit: 100, nowMs: systemClock.nowMs() });
            const firstReadMs = performance.now() - reading;
            if (page.through !== timelineHighWater) throw new Error("read-lanes-bench-history-mismatch");
            await delay(SETTLE_MS);
            const rssAfterReadBytes = process.memoryUsage.rss();
            const boundary = { after: Math.max(0, cursorOffset - 3), through: timelineHighWater, limit: 100 };
            const mixed = await reader.read({ ...boundary, nowMs: systemClock.nowMs() });
            if (!isDeepStrictEqual(page.records, history.authority.timelineEvents.page({ ...boundary, after: 0 }))
              || !isDeepStrictEqual(mixed.records, history.authority.timelineEvents.page(boundary))) {
              throw new Error("read-lanes-bench-timeline-records-mismatch");
            }
            return RunSchema.parse({ shape, readyMs, firstReadMs, rssBeforeBytes, rssReadyBytes, rssAfterReadBytes,
              addedRssBytes: Math.max(rssReadyBytes, rssAfterReadBytes) - rssBeforeBytes, historyArchive: true, cursorOffset, timelineHighWater });
          } finally { await lanes.close(); }
        } finally { database.close(); }
      } finally { admission.release(); }
    } finally { machine.release(); }
  } finally { await lock.close(); }
}

export function summarizeShape(shape: Shape, runs: readonly Run[]) {
  const range = (select: (run: Run) => number) => [Math.min(...runs.map(select)), Math.max(...runs.map(select))];
  const limiters = [
    ...(runs.some(run => run.readyMs > READY_LIMIT_MS) ? ["ready-time"] : []),
    ...(runs.some(run => run.addedRssBytes > ADDED_RSS_LIMIT_BYTES) ? ["added-rss"] : []),
  ];
  return { shape, lanes: LANES[shape], runCount: runs.length, verdict: limiters.length === 0 ? "pass" : "fail", limiters,
    ranges: { readyMs: range(run => run.readyMs), addedRssMiB: range(run => run.addedRssBytes / 1024 / 1024), firstReadMs: range(run => run.firstReadMs) },
    limits: { readyMs: READY_LIMIT_MS, addedRssMiB: ADDED_RSS_LIMIT_BYTES / 1024 / 1024 } };
}

const G4_SAMPLES = 20;
const G4_TIMEOUT_MS = 30_000;
const G4_LIMITS = { p50Ms: 400, p95Ms: 800, sseMs: 500, stallMs: 20 };
const G4_LOG_PUSH_LIMITS = { deliveryMs: 500, publishMaxMs: 20 };
const G4_COMPANIONS = ["search", "calendar", "settings", "sse"] as const;
const G4ProbeSchema = z.strictObject({
  stallMs: z.number().nonnegative(),
  stallSamples: z.int().positive(),
  scans: z.array(z.strictObject({ start: z.number(), end: z.number(), cached: z.boolean() })),
  scanFailures: z.int().nonnegative(),
  logPush: z.strictObject({ notes: z.int().positive(), publishMaxMs: z.number().nonnegative() }).optional(),
});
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

const g4Probe = Symbol.for("relay.read-lanes.g4");
type G4Probe = z.infer<typeof G4ProbeSchema>;
type Span = Readonly<{ start: number; end: number }>;
const elapsed = (span: Span) => span.end - span.start;
const overlaps = (left: Span, right: Span) => Math.max(left.start, right.start) < Math.min(left.end, right.end);
const percentile = (values: readonly number[], fraction: number) => {
  if (values.length === 0) throw new Error("read-lanes-g4-no-samples");
  return [...values].sort((a, b) => a - b)[Math.ceil(values.length * fraction) - 1];
};

function withG4Routes(shape: Shape, workspace: string, logPush: boolean) {
  const target = new URL("../../src/backend/storage/sqlite/dashboard-read-host.ts", import.meta.url).href;
  const config = new URL("../../src/backend/app/config/runtime-isolation.ts", import.meta.url).href;
  const cli = new URL("../../src/cli.ts", import.meta.url).href;
  const wiring = new URL("../../src/backend/app/composition/dashboard/dashboard-wiring.ts", import.meta.url).href;
  const workerProcess = new URL("../../src/backend/app/composition/dashboard/worker-process.ts", import.meta.url).href;
  const probe = 'globalThis[Symbol.for("relay.read-lanes.g4")]';
  return registerHooks({ load(url, context, next) {
    const loaded = next(url, context);
    if (url !== target && url !== config && url !== cli && !(logPush && (url === wiring || url === workerProcess))) return loaded;
    if (typeof loaded.source !== "string") throw new Error("read-lanes-g4-loader-source-refused");
    const source = loaded.source;
    if (url === wiring) return { ...loaded, source: bindG4LogPush(source, probe) };
    if (url === workerProcess) return { ...loaded, source: withG4WorkerDiagnostics(source) };
    if (url === config) {
      const owner = /host\s*\?\?=\s*currentApplicationDataHostFacts\(\);/u;
      if (source.split(owner).length !== 2) throw new Error("read-lanes-g4-workspace-seam-changed");
      return { ...loaded, source: source.replace(owner, found => `if (host === undefined && profile === runtimeProfile) return ${JSON.stringify(workspace)};\n${found}`) };
    }
    if (url === cli) {
      // Finish the clone's normal quit backup with its own lifecycle lock, before the harness deletes it.
      const backup = /shutdownBackup:\s*detachedShutdownBackup\(productionWorkerLaunch\(REPOSITORY_ROOT,\s*(?:undefined|void 0),\s*options\.frontend\s*===\s*"vite-dev"\)\)/u;
      const backupImport = /composeStorageCommand,\s*detachedShutdownBackup/u;
      if (source.split(backup).length !== 2 || source.split(backupImport).length !== 2) throw new Error("read-lanes-g4-shutdown-seam-changed");
      return { ...loaded, source: source.replace(backupImport, "composeStorageCommand, backupRegisteredPeopleAtCleanShutdown")
        .replace(backup, "shutdownBackup: backupRegisteredPeopleAtCleanShutdown") };
    }
    const route = /input\.lanes\s*\?\?\s*\[\s*"navigation"\s*\]/u;
    if (source.split(route).length !== 2) throw new Error("read-lanes-bench-route-seam-changed");
    const routed = shape === "A" ? source : source.replace(route, `input.lanes ?? ${JSON.stringify(LANES[shape])}`);
    const notify = "else lane.held.push(request);";
    const key = /key:\s*canonicalJsonStringify\(\{\s*lane:\s*lane\.name,\s*read:\s*registered\.id,\s*args:\s*parsed\s*\}\)/u;
    if (routed.split(notify).length !== 2 || routed.split(key).length !== 2) {
      throw new Error("read-lanes-g4-probe-seam-changed");
    }
    return { ...loaded, source: routed
      .replace(notify, `${notify}\nif (registered.name === "notification-source-scan") ${probe}?.observe(request.settle.promise);`)
      .replace(key, found => `${found} + (registered.name === "notification-source-scan" ? ${probe}?.scanKey() ?? "" : "")`) };
  } });
}

async function serveG4(shape: Shape, workspace: string, logPush: boolean) {
  if (process.send === undefined) throw new Error("read-lanes-g4-ipc-required");
  const { Entry } = await import("@napi-rs/keyring");
  const refuse = (): never => { throw new Error("read-lanes-g4-keychain-write-refused"); };
  Entry.prototype.setPassword = refuse;
  Entry.prototype.deletePassword = refuse;
  const histogram = monitorEventLoopDelay({ resolution: 1 });
  let scans: G4Probe["scans"] = [], scanFailures = 0, measuring = false, scanNumber = 0;
  let emitLogPush: ((request: G4LogPushRequest) => Promise<number>) | undefined, logRequest: G4LogPushRequest | undefined;
  let pushedNotes = 0, publishMaxMs = 0;
  Object.defineProperty(globalThis, g4Probe, { configurable: true, value: {
    // The real poll drives a full scan during contention while baseline polls keep their normal cache key.
    scanKey: () => measuring ? `:g4:${String(++scanNumber)}` : "",
    observe(reply: Promise<{ cached: boolean }>) {
      if (!measuring) return;
      const start = systemClock.nowMs();
      void reply.then(({ cached }) => scans.push({ start, end: systemClock.nowMs(), cached }), () => { scanFailures++; });
    },
    registerLogPush(emit: NonNullable<typeof emitLogPush>) { emitLogPush = emit; },
    observeLogPush(notes: readonly TimelineEventRecord[], durationMs: number) {
      const request = logRequest;
      if (!measuring || request === undefined) return;
      const matching = notes.filter(({ scope, payload }) => scope.kind === "run" && scope.runId === request.runId
        && payload.kind === "note" && payload.note.message.startsWith(`${request.batch}:`));
      if (matching.length === 0) return;
      pushedNotes += matching.length;
      publishMaxMs = Math.max(publishMaxMs, durationMs);
    },
  } });
  const hook = withG4Routes(shape, workspace, logPush);
  const pushLogs = async (message: unknown): Promise<void> => {
    try {
      if (!measuring || !logPush || emitLogPush === undefined || logRequest !== undefined) throw new Error("read-lanes-g4-log-push-unavailable");
      logRequest = G4LogPushRequestSchema.parse(message);
      const startedAt = await emitLogPush(logRequest);
      process.send?.({ type: "g4-log-push-emitted", state: "emitted", startedAt });
    } catch (error) {
      process.stderr.write(`G4 log push failed: ${error instanceof Error ? error.name : "unknown"}\n`);
      process.send?.({ type: "g4-log-push-emitted", state: "failed" });
    }
  };
  process.on("message", (message: unknown) => {
    if (message === "g4-start") {
      scans = []; scanFailures = 0; measuring = true;
      histogram.reset(); histogram.enable();
      process.send?.({ type: "g4-started" });
    } else if (message === "g4-finish") {
      measuring = false;
      histogram.disable();
      process.send?.({ type: "g4-finished", metrics: { stallMs: histogram.max / 1e6, stallSamples: histogram.count, scans, scanFailures,
        ...(pushedNotes === 0 ? {} : { logPush: { notes: pushedNotes, publishMaxMs } }) } });
    } else if (typeof message === "object" && message !== null && "type" in message && message.type === "g4-log-push") {
      void pushLogs(message);
    }
  });
  process.channel?.unref();
  try {
    const { applicationDataWorkspace } = await import("../../src/backend/app/config/runtime-isolation.js");
    if (applicationDataWorkspace() !== workspace) throw new Error("read-lanes-g4-clone-binding-unproved");
    const { runSecureEnvironmentEntrypoint } = await import("../dev/secure-env-bootstrap.js");
    await runSecureEnvironmentEntrypoint(["cli", "dashboard", "--prod"]);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    writeSync(process.stderr.fd, `G4 backend failed: ${sanitizeDebugText(message)}\n`);
    throw error;
  } finally {
    histogram.disable();
    hook.deregister();
    Reflect.deleteProperty(globalThis, g4Probe);
    if (process.connected) process.disconnect?.();
  }
}

async function admitG4Copy(profile: CopyProfile, workspace: string) {
  const [{ acquireRuntimeLifetimeLock }, { acquireEntrypointAdmission }, { openReadOnlyDatabase }, { AuthorityDatabase },
    { createCredentialStore }, { resolveConfigWithProvenance }, { hostConfigFacts }, { hostAwareResolutionEnvironment },
    { probePrimaryDisplay }, { readBootSettings }, { LOCAL_OPERATOR_ACTOR_ID }] = await Promise.all([
    import("../../src/backend/storage/admission/lifetime-lock.js"),
    import("../../src/backend/storage/admission/bootstrap-admission.js"),
    import("../../src/backend/storage/sqlite/readonly-authority-snapshot.js"),
    import("../../src/backend/storage/sqlite/authority-database.js"),
    import("../../src/backend/storage/configuration/credential-store.js"),
    import("../../src/backend/app/config/resolve.js"),
    import("../../src/models/config/host-display.js"),
    import("../../src/models/config/secrets.js"),
    import("../../src/backend/app/host/primary-display.js"),
    import("../../src/backend/runtime/settings/settings-runtime.js"),
    import("../../src/rules/identity/ids.js"),
  ]);
  const lock = await acquireRuntimeLifetimeLock(runtimeProfiles[profile].lockPort);
  try {
    const machine = acquireEntrypointAdmission(workspace, "exclusive", lock);
    try {
      const { activeProfileId, installationId, profiles } = machine.readProfileRegistry();
      const row = profiles.find(person => person.profileId === activeProfileId);
      if (row?.lifecycle !== "ready" || row.credentialState !== "saved" || row.duoState !== "ready"
        || row.registration.onboardingCompletion === undefined) throw new Error("read-lanes-g4-copy-sign-in-required");
      const person = machine.admitProfile(row.profileId);
      try {
        const archive = openReadOnlyDatabase(join(person.stateRoot, "files", "imported-history.sqlite"), 250);
        try {
          const binding = z.object({ installation_id: z.uuid(), profile_id: z.uuid() })
            .parse(archive.prepare("SELECT installation_id, profile_id FROM history_header").get());
          if (binding.installation_id !== installationId || binding.profile_id !== row.profileId
            || archive.prepare("SELECT 1 FROM runs LIMIT 1").get() === undefined) throw new Error("read-lanes-g4-copy-history-required");
        } finally { archive.close(); }
        const path = join(person.stateRoot, "state.db");
        const database = openReadOnlyDatabase(path, 250);
        try {
          if (database.prepare("SELECT 1 FROM runs WHERE state IS NOT 'terminal' LIMIT 1").get() !== undefined) {
            throw new Error("read-lanes-g4-copy-has-active-runs");
          }
        } finally { database.close(); }
        // A copied active snapshot still names the input profile's absolute paths. Activate the clone's paths through the normal repositories.
        const credentials = createCredentialStore({ admission: person, stateRoot: person.stateRoot });
        const authority = AuthorityDatabase.open(person, { path, busyTimeoutMs: 5000, migrationOwner: "read-lanes-bench" },
          systemClock, undefined, undefined, undefined, credentials);
        try {
          const host = hostConfigFacts(hostAwareResolutionEnvironment(probePrimaryDisplay));
          authority.withAuthorityTransaction(repositories => {
            const saved = readBootSettings(repositories);
            if (repositories.runtimeConfig.get() === undefined) throw new Error("read-lanes-g4-active-settings-required");
            const resolved = resolveConfigWithProvenance(saved.settings, host, systemClock, { stateRoot: person.stateRoot, artifactRoot: person.artifactRoot });
            const { config, fingerprint, provenance, preferences, preferencesFingerprint } = resolved;
            const configSnapshotId = randomUUID(), at = systemClock.now().toISOString();
            repositories.configSnapshots.insert({ configSnapshotId, revision: saved.revision, config, fingerprint, provenance, preferences,
              preferencesFingerprint, capturedAt: at, capturedBy: LOCAL_OPERATOR_ACTOR_ID });
            repositories.runtimeConfig.activate({ settingsRevision: saved.revision, settingsFingerprint: saved.settingsFingerprint,
              configSnapshotId, configFingerprint: fingerprint, activatedAt: at });
          });
        } finally { authority.close(); }
        return row.profileId;
      } finally { person.release(); }
    } finally { machine.release(); }
  } finally { await lock.close(); }
}

async function withG4Cleanup<T>(run: () => Promise<T>, close: () => Promise<void>): Promise<T> {
  const [work] = await Promise.allSettled([run()]);
  const [cleanup] = await Promise.allSettled([close()]);
  if (cleanup.status === "rejected") {
    if (work.status === "rejected") {
      const workError: unknown = work.reason, cleanupError: unknown = cleanup.reason;
      throw new AggregateError([workError, cleanupError], "read-lanes-g4-work-and-cleanup-failed");
    }
    throw new Error("read-lanes-g4-cleanup-failed", { cause: cleanup.reason });
  }
  if (work.status === "rejected") throw new Error("read-lanes-g4-work-failed", { cause: work.reason });
  return work.value;
}

async function measureG4(shape: Shape, profile: CopyProfile, workspace: string,
  input: { days: readonly [string, string]; workflow: string; query: string; profileId: string; logRun?: z.infer<typeof G4LogRunSchema> }) {
  const [
    { chromium }, { createDashboardClient }, { operatorCredentials, resumeKey }, { CrossDateSearchPageSchema },
    { CalendarWireSchema }, { DashboardStreamEnvelopeSchema }, { CommandResultSchema, SettingsCommandRequestSchema }, { deriveSettingsPatchFingerprint, SettingsPatchSchema },
    { FrontendBootstrapWireSchema }, { DashboardDayWireSchema }, { SHUTDOWN_BACKUP_WAIT_MS },
  ] = await Promise.all([
    import("playwright"), import("../../src/dashboard/client/index.js"), import("../profiles/copy-signin.js"),
    import("../../src/models/dashboard/search.js"), import("../../src/models/dashboard/calendar.js"),
    import("../../src/models/dashboard/subscription.js"), import("../../src/rules/commands/commands.js"),
    import("../../src/models/config/settings.js"),
    import("../../src/models/dashboard/bootstrap.js"), import("../../src/models/dashboard/projection.js"),
    import("../../src/backend/app/bootstrap/secure-env-bootstrap.js"),
  ]);
  const startLoad = loadavg();
  const child = fork(fileURLToPath(import.meta.url), [profile, "--g4-backend", shape, "--cloned-workspace", workspace,
    ...(input.logRun === undefined ? [] : ["--g4-log-push-backend"])], {
    execArgv: ["--import", "tsx"], env: workerBootstrapEnvironment(), stdio: ["ignore", "ignore", "inherit", "ipc"],
  });
  const closed = new Promise<boolean>(resolve => {
    child.once("close", (code, signal) => resolve(code === 0 && signal === null));
    child.once("error", () => resolve(false));
  });
  const receive = async (type: string, send?: "g4-start" | "g4-finish" | G4LogPushRequest, timeoutMs = G4_TIMEOUT_MS): Promise<unknown> => {
    const signal = AbortSignal.timeout(timeoutMs);
    const received = Promise.withResolvers<unknown>();
    const listener = (message: unknown) => {
      if (message !== null && typeof message === "object" && "type" in message && message.type === type) received.resolve(message);
    };
    const expire = () => { received.reject(new Error(`read-lanes-g4-timeout-${type}`)); };
    child.on("message", listener);
    signal.addEventListener("abort", expire, { once: true });
    try {
      if (send !== undefined) child.send(send);
      return await Promise.race([received.promise, closed.then(() => { throw new Error("read-lanes-g4-backend-closed"); })]);
    } finally { child.off("message", listener); signal.removeEventListener("abort", expire); }
  };
  const stop = () => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM"); };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  return await withG4Cleanup(async () => {
    await receive("hrauto-dashboard-ready", undefined, SHUTDOWN_BACKUP_WAIT_MS + G4_TIMEOUT_MS);
    const origin = `http://127.0.0.1:${String(runtimeProfiles[profile].backendPort)}`;
    const auth: { proof?: string; session?: string } = {};
    const client = createDashboardClient({ baseUrl: origin, async fetchImpl(url, init) {
      const response = await fetch(url, { ...init, redirect: "error", signal: AbortSignal.timeout(G4_TIMEOUT_MS) });
      if (response.ok) {
        const proof = response.headers.get("x-relay-resume"), session = response.headers.get("x-relay-session");
        if (proof !== null) auth.proof = proof;
        if (session !== null) auth.session = session;
      }
      return response;
    } });
    const state = await client.readProfileSession();
    if (state.state !== "signed-out" || state.signUpRequired === true || state.logoutIncomplete === true) throw new Error("read-lanes-g4-copy-session-refused");
    const credentials = operatorCredentials();
    const active = await client.signInProfile({ email: credentials.RELAY_EMAIL, password: credentials.RELAY_PASSWORD });
    const { proof, session } = auth;
    if (active.state !== "active") throw new Error(`read-lanes-g4-sign-in-${active.state === "refused" || active.state === "error" ? active.code : active.state}`);
    if (active.profileId !== input.profileId) throw new Error("read-lanes-g4-sign-in-profile-mismatch");
    if (active.duoState !== "ready") throw new Error("read-lanes-g4-sign-in-duo-unavailable");
    if (proof === undefined || session === undefined) throw new Error("read-lanes-g4-sign-in-headers-missing");
    const browser = await chromium.launch({ headless: true });
    return await withG4Cleanup(async () => {
      const context = await browser.newContext({ locale: "en-US", serviceWorkers: "block", viewport: { width: 1280, height: 800 } });
      context.setDefaultTimeout(G4_TIMEOUT_MS);
      await context.route("**/*", route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
      const queue = await context.newPage();
      await context.addInitScript(({ owner, key, value }) => {
        if (location.origin === owner && localStorage.getItem(key) === null) localStorage.setItem(key, value);
      }, { owner: origin, key: resumeKey, value: proof });
      const dayPath = `/?${new URLSearchParams({ day: input.days[0], view: JSON.stringify({ workflow: input.workflow }) })}`;
      const boot = queue.waitForResponse(response => new URL(response.url()).pathname === "/api/v1/bootstrap");
      await queue.goto(origin + dayPath);
      const bootstrap = FrontendBootstrapWireSchema.parse(await (await boot).json());
      await queue.getByRole("complementary", { name: "Workspace" }).waitFor();
      if (context.pages().length !== 1) throw new Error("read-lanes-g4-window-count");
      const option = queue.getByRole("button", { name: /^Options/u });
      const calendar = queue.getByRole("menu", { name: "Pick a date" });
      const readyQueueRow = '.dashboard-queue-column:not([aria-busy="true"]) [data-queue-scroll] :is([data-queue-open], [data-queue-batch-id])';
      const sound = "preferences.notifications.sound";
      try { await queue.locator(readyQueueRow).first().waitFor(); }
      catch (cause) {
        const evidence = await Promise.all(input.days.map(async day => {
          const response = await fetch(`${origin}/api/v1/dashboard?day=${day}`, { headers: { "x-relay-session": session }, signal: AbortSignal.timeout(G4_TIMEOUT_MS) });
          if (!response.ok) return { day, status: response.status };
          const { queueSurfaces } = DashboardDayWireSchema.parse(await response.json());
          return { day, status: response.status, rows: queueSurfaces.length, selected: queueSurfaces.filter(row => row.workflowId === input.workflow).length };
        }));
        const loadFailed = await queue.getByText("Couldn't load the queue.", { exact: true }).isVisible();
        throw new Error(`read-lanes-g4-initial-queue-unavailable ${JSON.stringify({ loadFailed, evidence })}`, { cause });
      }
      const settingsDocument = await client.editableSettings();
      const original = settingsDocument.sections.flatMap(section => section.leaves).find(leaf => leaf.path === sound);
      const soundValue = z.enum(["default", "none"]).parse(original?.effectiveValue);
      if (original === undefined) throw new Error("read-lanes-g4-settings-leaf-missing");

      async function clickDay(day: string) {
        if (!await calendar.isVisible()) {
          if (!await queue.getByRole("menu", { name: "Queue options" }).isVisible()) await option.click();
          const date = queue.getByRole("menuitem", { name: /^Date/u });
          await date.focus();
          await date.press("ArrowRight");
        }
        const label = new Intl.DateTimeFormat("en-US", { dateStyle: "full", timeZone: "UTC" }).format(new Date(`${day}T00:00:00Z`));
        const cell = calendar.getByRole("button", { name: new RegExp(label, "u") });
        await cell.evaluate((node, timeout) => {
          Reflect.deleteProperty(window, "relayG4Click");
          const started = Promise.withResolvers<void>();
          Reflect.set(window, "relayG4WorkStart", started.promise);
          const deadline = setTimeout(() => { started.reject(new Error("read-lanes-g4-pointerup-timeout")); }, timeout);
          void started.promise.catch(() => undefined);
          node.addEventListener("pointerup", () => {
            clearTimeout(deadline);
            Reflect.set(window, "relayG4Click", performance.timeOrigin + performance.now());
            started.resolve();
          }, { once: true });
        }, G4_TIMEOUT_MS);
        return async () => {
          const stream = queue.waitForResponse(response => {
            const url = new URL(response.url());
            return url.pathname === "/events/v1" && url.searchParams.get("topics") === `dashboard-day:${day}`;
          });
          await cell.click();
          if (!(await stream).ok()) throw new Error("read-lanes-g4-queue-stream-http");
          await queue.waitForURL(url => url.searchParams.get("day") === day);
          await queue.locator(readyQueueRow).first().waitFor();
          const span = await queue.evaluate(async () => {
            const start: unknown = Reflect.get(window, "relayG4Click");
            if (typeof start !== "number") throw new Error("read-lanes-g4-click-missing");
            await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
            return { start, end: performance.timeOrigin + performance.now() };
          });
          return span;
        };
      }

      const read = (path: string, stream = false, contended = false) => queue.evaluate(async ({ path, token, stream, contended, timeout }) => {
        if (contended) {
          const started: unknown = Reflect.get(window, "relayG4WorkStart");
          if (!(started instanceof Promise)) throw new Error("read-lanes-g4-work-start-missing");
          await started;
        }
        const start = performance.timeOrigin + performance.now();
        const response = await fetch(path, { headers: { "x-relay-session": token }, signal: AbortSignal.timeout(timeout) });
        if (!response.ok) throw new Error(`read-lanes-g4-http-${String(response.status)}`);
        if (!stream) {
          const payload: unknown = await response.json();
          return { start, end: performance.timeOrigin + performance.now(), payload };
        }
        const reader = response.body?.getReader();
        if (reader === undefined || !response.headers.get("content-type")?.startsWith("text/event-stream")) throw new Error("read-lanes-g4-stream-invalid");
        const decoder = new TextDecoder();
        let pending = "", first: number | undefined;
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) throw new Error("read-lanes-g4-stream-ended");
            pending += decoder.decode(value, { stream: true });
            for (let end = pending.indexOf("\n\n"); end !== -1; end = pending.indexOf("\n\n")) {
              const block = pending.slice(0, end), data = block.split("\n").find(line => line.startsWith("data: "));
              pending = pending.slice(end + 2);
              if (data === undefined) continue;
              const frameAt = performance.timeOrigin + performance.now();
              first ??= frameAt;
              const envelope: unknown = JSON.parse(data.slice(6));
              if (envelope !== null && typeof envelope === "object" && "type" in envelope && envelope.type === "snapshot") {
                return { start, end: frameAt, firstFrameMs: first - start, payload: envelope };
              }
              if (envelope === null || typeof envelope !== "object" || !("type" in envelope) || envelope.type !== "hello") {
                throw new Error("read-lanes-g4-stream-no-snapshot");
              }
            }
          }
        } finally { await reader.cancel(); }
      }, { path, token: session, stream, contended, timeout: G4_TIMEOUT_MS });
      const snapshot = async (day: string, contended = false) => {
        const result = await read(`/events/v1?topics=dashboard-day:${day}`, true, contended);
        const envelope = DashboardStreamEnvelopeSchema.parse(result.payload);
        if (envelope.type !== "snapshot" || envelope.payload.day !== day || envelope.payload.queueSurfaces.length === 0) {
          throw new Error("read-lanes-g4-empty-or-mismatched-snapshot");
        }
        return { start: result.start, end: result.end, firstFrameMs: z.number().nonnegative().parse(result.firstFrameMs) };
      };
      const workload = async (day: string) => {
        const [found, calendarRead] = await Promise.all([
          read(`/api/v1/search?${new URLSearchParams({ q: input.query })}`, false, true),
          read(`/api/v1/calendar?${new URLSearchParams({ month: day.slice(0, 7), day })}`, false, true),
        ]);
        if (CrossDateSearchPageSchema.parse(found.payload).results.length === 0
          || CalendarWireSchema.parse(calendarRead.payload).day !== day) throw new Error("read-lanes-g4-empty-or-mismatched-search");
        return { search: { start: found.start, end: found.end }, calendar: { start: calendarRead.start, end: calendarRead.end } };
      };
      let current = soundValue, revision = settingsDocument.revision;
      // Settings takes over the dashboard, so dispatch its ordinary command from the Queue page.
      const changeSetting = async () => {
        const next = current === "default" ? "none" : "default";
        const patch = SettingsPatchSchema.parse({ [sound]: { set: next } });
        const command = SettingsCommandRequestSchema.parse({ commandId: randomUUID(), requestedAt: systemClock.now().toISOString(),
          requestedBy: bootstrap.actor.id, source: "settings-surface", family: "settings", type: "apply-settings",
          target: { expectedRevision: revision }, payload: { settingsSchemaHash: settingsDocument.settingsSchemaHash,
            patchFingerprint: deriveSettingsPatchFingerprint(patch), patch } });
        const { start, end, payload } = await queue.evaluate(async ({ command, token, timeout }) => {
          const started: unknown = Reflect.get(window, "relayG4WorkStart");
          if (!(started instanceof Promise)) throw new Error("read-lanes-g4-work-start-missing");
          await started;
          const start = performance.timeOrigin + performance.now();
          const response = await fetch("/api/v1/commands", { method: "POST", body: JSON.stringify(command),
            headers: { "content-type": "application/json", "x-relay-session": token }, signal: AbortSignal.timeout(timeout) });
          if (!response.ok) throw new Error(`read-lanes-g4-settings-http-${String(response.status)}`);
          const payload: unknown = await response.json();
          return { start, end: performance.timeOrigin + performance.now(), payload };
        }, { command, token: session, timeout: G4_TIMEOUT_MS });
        const result = CommandResultSchema.parse(payload);
        if (result.state !== "applied" || result.commandId !== command.commandId || result.settingsRevision !== revision + 1) {
          throw new Error("read-lanes-g4-settings-save-failed");
        }
        revision = result.settingsRevision;
        current = next;
        return { start, end };
      };

      type Snapshot = Awaited<ReturnType<typeof snapshot>>;
      const baseline: Span[] = [], uncontendedSse: Snapshot[] = [];
      const contention: { click: Span; search: Span; calendar: Span; settings: Span; sse: Snapshot }[] = [];
      return await withG4Cleanup(async () => {
        for (let index = 0; index < G4_SAMPLES; index++) {
          const day = input.days[index % 2 === 0 ? 1 : 0];
          baseline.push(await (await clickDay(day))());
          uncontendedSse.push(await snapshot(day));
        }
        await receive("g4-started", "g4-start");
        for (let index = 0; index < G4_SAMPLES; index++) {
          const day = input.days[index % 2 === 0 ? 1 : 0];
          const clickDayNow = await clickDay(day);
          const [click, companions, sse, changed] = await Promise.allSettled([clickDayNow(), workload(day), snapshot(day, true), changeSetting()]);
          if (click.status !== "fulfilled" || companions.status !== "fulfilled" || sse.status !== "fulfilled" || changed.status !== "fulfilled") {
            const failed = Object.entries({ click, companions, sse, changed }).flatMap(([name, result]) =>
              result.status === "rejected" ? [new Error(name, { cause: result.reason })] : []);
            throw new AggregateError(failed, "read-lanes-g4-contention-workload-failed");
          }
          contention.push({ click: click.value, ...companions.value, settings: changed.value, sse: sse.value });
        }
        const received = input.logRun === undefined ? undefined : await readG4LogPush(queue, session, input.logRun, async request => {
          const reply = await receive("g4-log-push-emitted", request);
          return z.object({ state: z.literal("emitted"), startedAt: z.number().positive() }).parse(reply).startedAt;
        }, G4_TIMEOUT_MS);
        const { metrics } = z.object({ metrics: G4ProbeSchema }).parse(await receive("g4-finished", "g4-finish"));
        if (received !== undefined && metrics.logPush?.notes !== received.notes) throw new Error("read-lanes-g4-log-push-receipt-mismatch");
        const logPush = received === undefined || metrics.logPush === undefined ? undefined
          : { ...received, publishMaxMs: metrics.logPush.publishMaxMs };
        return { baseline, uncontendedSse, contention, metrics, startLoad, endLoad: loadavg(), ...(logPush === undefined ? {} : { logPush }) };
      }, async () => {
        const latest = await client.editableSettings();
        const leaf = latest.sections.flatMap(section => section.leaves).find(item => item.path === sound);
        if (leaf === undefined) throw new Error("read-lanes-g4-settings-restore-unproved");
        if (leaf.source !== original.source || leaf.settingsValue !== original.settingsValue) {
          const patch = SettingsPatchSchema.parse({ [sound]: original.settingsValue === undefined ? { clear: true } : { set: original.settingsValue } });
          const restored = await client.applySettings({ commandId: randomUUID(), requestedAt: systemClock.now().toISOString(),
            requestedBy: bootstrap.actor.id, source: "settings-surface", family: "settings", type: "apply-settings",
            target: { expectedRevision: latest.revision }, payload: { settingsSchemaHash: latest.settingsSchemaHash, patchFingerprint: deriveSettingsPatchFingerprint(patch), patch } });
          if (restored.state !== "applied") throw new Error("read-lanes-g4-settings-restore-failed");
          const restoredLeaf = (await client.editableSettings()).sections.flatMap(section => section.leaves).find(item => item.path === sound);
          if (restoredLeaf?.source !== original.source || restoredLeaf.settingsValue !== original.settingsValue) throw new Error("read-lanes-g4-settings-restore-unproved");
        }
      });
    }, () => browser.close());
  }, async () => {
    process.removeListener("SIGINT", stop);
    process.removeListener("SIGTERM", stop);
    stop();
    if (!await closed) throw new Error("read-lanes-g4-backend-close-unproved");
  });
}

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

// Build the web bundle, then use --g4 --fresh-copy --days YYYY-MM-DD,YYYY-MM-DD --workflow <id> --query <text> --g2 <report.json>.
async function runG4(profile: CopyProfile, workspace: string, args: { days: string | undefined; workflow: string | undefined; query: string | undefined;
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
  const lockPort = runtimeProfiles[profile].lockPort, cloneRoot = realpathSync(tmpdir());
  const results: Record<Shape, G4Run[]> = { A: [], B: [] };
  const path = join(process.cwd(), `read-lanes-g4-${String(systemClock.nowMs())}.json`);
  const report = { gate: "G4", limits: G4_LIMITS, g2Commit: startGate.commit, profile, node: process.version,
    scanCache: "miss forced for notification polling during each contention window",
    runtime: "dashboard --prod (built web bundle, tsx backend)", windows: 1, host: { cpus: availableParallelism(), loadavg: loadavg() },
    commit, runs: results, ...(logRun === undefined ? {} : { logPushLimits: G4_LOG_PUSH_LIMITS }) };
  const writeReport = (outcome: object) => {
    writeFileSync(path, `${JSON.stringify({ ...report, ...outcome }, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  };
  try {
    for (let index = 0; index < repetitions; index++) {
      for (const shape of selected) {
        process.stderr.write(`G4 ${shape} ${String(index + 1)}/${String(repetitions)}\n`);
        const clone = mkdtempSync(join(cloneRoot, CLONE_PREFIX));
        const result = await withG4Cleanup(async () => {
          await cloneProfile(workspace, clone, lockPort);
          const profileId = await admitG4Copy(profile, clone);
          return await measureG4(shape, profile, clone, { days, workflow, query, profileId, ...(logRun === undefined ? {} : { logRun }) });
        }, () => removeProfileClone(clone, lockPort));
        results[shape].push(result);
      }
    }
  } catch (cause) {
    writeReport({ decision: "inconclusive" });
    throw new Error(`read-lanes-g4-incomplete (wrote ${path})`, { cause });
  }
  const shapes = selected.map(shape => summarizeG4(shape, results[shape], startGate));
  const eligible = shapes.find(shape => shape.passesG2 && shape.verdict !== "fail");
  const decision = eligible === undefined ? "stop-for-design" : eligible.verdict === "pass" ? eligible.shape : "inconclusive";
  writeReport({ decision, shapes });
  process.stdout.write(`${JSON.stringify({ decision, shapes }, null, 2)}\nwrote ${path}\n`);
}

async function removeProfileClone(clone: string, lockPort: number) {
  const { acquireRuntimeLifetimeLock } = await import("../../src/backend/storage/admission/lifetime-lock.js");
  const lock = await acquireRuntimeLifetimeLock(lockPort);
  try { rmSync(clone, { recursive: true, force: true }); }
  finally { await lock.close(); }
}

/** Copy and upgrade while stopped, before measuring either gate. */
async function cloneProfile(workspace: string, target: string, lockPort: number) {
  const { acquireRuntimeLifetimeLock } = await import("../../src/backend/storage/admission/lifetime-lock.js");
  const { rebindControlWorkspace } = await import("../verify/prelogin-rehearsal.js");
  const { upgradeRegisteredPersonStores } = await import("../../src/backend/app/composition/storage-compose.js");
  const { hostConfigFacts } = await import("../../src/models/config/host-display.js");
  const { hostAwareResolutionEnvironment } = await import("../../src/models/config/secrets.js");
  const { probePrimaryDisplay } = await import("../../src/backend/app/host/primary-display.js");
  const lock = await acquireRuntimeLifetimeLock(lockPort);
  try {
    cpSync(join(workspace, ".tracker"), join(target, ".tracker"), {
      recursive: true, mode: constants.COPYFILE_FICLONE,
      filter(source) {
        if (lstatSync(source).isSymbolicLink()) throw new Error("read-lanes-bench-clone-symlink");
        return true;
      },
    });
    rebindControlWorkspace(target, target);
    await upgradeRegisteredPersonStores(target, lock, hostConfigFacts(hostAwareResolutionEnvironment(probePrimaryDisplay)));
  } catch (error) {
    if (hasUnprovedSourceClosure(error)) lock.retainSourceClosure(error);
    throw error;
  } finally { await lock.close(); }
}

const entryPath = process.argv[1];
if (entryPath !== undefined && pathToFileURL(entryPath).href === import.meta.url) {
  const { positionals, values } = parseArgs({ allowPositionals: true, options: {
    runs: { type: "string" }, shape: { type: "string" }, "fresh-copy": { type: "boolean" }, "cloned-workspace": { type: "string" },
    g4: { type: "boolean" }, "g4-backend": { type: "string" }, days: { type: "string" }, workflow: { type: "string" }, query: { type: "string" }, g2: { type: "string" },
    "log-push": { type: "string" }, "g4-log-push-backend": { type: "boolean" },
  } });
  const [profile] = z.tuple([CopyProfileSchema]).parse(positionals);
  // Runtime isolation and key custody bind the profile at module initialization.
  process.env[RUNTIME_PROFILE_ENV] = profile;
  const lockPort = runtimeProfiles[profile].lockPort;
  const cloneRoot = realpathSync(tmpdir());
  const clonedWorkspace = values["cloned-workspace"];
  if (clonedWorkspace !== undefined && ((values.shape === undefined && values["g4-backend"] === undefined) || dirname(clonedWorkspace) !== cloneRoot
    || !basename(clonedWorkspace).startsWith(CLONE_PREFIX) || realpathSync(clonedWorkspace) !== clonedWorkspace)) {
    throw new Error("read-lanes-bench-clone-refused");
  }
  const g4Backend = values["g4-backend"];
  if (values["log-push"] !== undefined && values.g4 !== true) throw new Error("read-lanes-log-push-requires-g4");
  if (g4Backend !== undefined) {
    if (clonedWorkspace === undefined) throw new Error("read-lanes-g4-fresh-copy-required");
    await serveG4(ShapeSchema.parse(g4Backend), clonedWorkspace, values["g4-log-push-backend"] === true);
  } else {
    const { applicationDataWorkspace } = await import("../../src/backend/app/config/runtime-isolation.js");
    const workspace = applicationDataWorkspace(undefined, profile);
    if (values.g4 === true) {
      if (!values["fresh-copy"]) throw new Error("read-lanes-g4-fresh-copy-required");
      await runG4(profile, workspace, { days: values.days, workflow: values.workflow, query: values.query,
        g2: values.g2, runs: values.runs, shape: values.shape, logPush: values["log-push"] });
    } else if (values.shape !== undefined) {
      if (values["fresh-copy"]) throw new Error("read-lanes-bench-fresh-copy-requires-both-shapes");
      process.stdout.write(`${JSON.stringify(await measure(ShapeSchema.parse(values.shape), clonedWorkspace ?? workspace, lockPort))}\n`);
    } else {
      const runs = z.coerce.number().int().min(1).max(10).parse(values.runs ?? "3");
      const script = fileURLToPath(import.meta.url);
      const results: Record<Shape, Run[]> = { A: [], B: [] };
      const clone = values["fresh-copy"] ? mkdtempSync(join(cloneRoot, CLONE_PREFIX)) : undefined;
      try {
        if (clone !== undefined) await cloneProfile(workspace, clone, lockPort);
        const cloneArgs = clone === undefined ? [] : ["--cloned-workspace", clone];
        // Alternate shapes so host drift touches both; every run is a cold process.
        for (let index = 0; index < runs; index++) {
          for (const shape of ShapeSchema.options) {
            const output = execFileSync(process.execPath, ["--import", "tsx", script, profile, "--shape", shape, ...cloneArgs], { encoding: "utf8" });
            results[shape].push(RunSchema.parse(JSON.parse(output.trim().split("\n").at(-1) ?? "")));
          }
        }
      } finally { if (clone !== undefined) await removeProfileClone(clone, lockPort); }
      const report = { gate: "G2", runtime: "tsx (the dashboard:prod backend loader; no packaged build exists)", node: process.version,
        profile, freshCopy: clone !== undefined, commit: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
        host: { cpus: availableParallelism(), loadavg: loadavg() },
        shapes: ShapeSchema.options.map(shape => summarizeShape(shape, results[shape])), runs: results };
      const path = join(process.cwd(), `read-lanes-g2-${new Date(systemClock.nowMs()).toISOString().replaceAll(":", "-")}.json`);
      writeFileSync(path, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
      process.stdout.write(`${JSON.stringify(report.shapes, null, 2)}\nwrote ${path}\n`);
    }
  }
}
