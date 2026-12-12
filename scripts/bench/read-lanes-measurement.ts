import { join } from "node:path";
import { assertBenchRunsParked } from "./profile-clone.js";
import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { loadavg } from "node:os";
import { z } from "zod";
import { DISPOSABLE_PROFILE_WORKSPACE_ENV, RUNTIME_PROFILE_ENV, workerBootstrapEnvironment } from "../../src/models/config/secrets.js";
import { systemClock } from "../../src/rules/time/clock.js";
import { type G4LogRunSchema, readG4LogPush, type G4LogPushRequest } from "./read-lanes-log-push.js";
import { G4ProbeSchema } from "./read-lanes-g4-backend.js";
import { CloneDashboardReadySchema } from "./clone-dashboard.js";
import { fetchG4Days, g4DayEvidence } from "./read-lanes-queue-rows.js";
import { clickDay, companionReads, G4_TIMEOUT_MS } from "./read-lanes-companions.js";

const G4_SAMPLES = 20;
type Span = Readonly<{ start: number; end: number }>;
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

type G4LogRun = z.infer<typeof G4LogRunSchema>;
type G4Receive = (type: string, send?: "g4-start" | "g4-finish" | G4LogPushRequest, timeoutMs?: number) => Promise<unknown>;

async function finishG4Probe(receive: G4Receive, input: { page: import("playwright").Page; session: string; run: G4LogRun | undefined }) {
  const received = input.run === undefined ? undefined : await readG4LogPush({ ...input, run: input.run, timeout: G4_TIMEOUT_MS }, async request => {
    const reply = await receive("g4-log-push-emitted", request);
    return z.object({ state: z.literal("emitted"), startedAt: z.number().positive() }).parse(reply).startedAt;
  });
  const { metrics } = z.object({ metrics: G4ProbeSchema }).parse(await receive("g4-finished", "g4-finish"));
  if (received === undefined) return { metrics };
  if (metrics.logPush?.notes !== received.notes) throw new Error("read-lanes-g4-log-push-receipt-mismatch");
  return { metrics, logPush: { ...received, publishMaxMs: metrics.logPush.publishMaxMs } };
}

type Input = { entry: string; days: readonly [string, string]; workflow: string; query: string; profileId: string; logRun?: G4LogRun; workerArgs: readonly string[]; retainClone: () => void };

async function dependencies() {
  const [
    { chromium }, { createDashboardClient }, { operatorCredentials, resumeKey }, { CrossDateSearchPageSchema },
    { CalendarWireSchema }, { DashboardStreamEnvelopeSchema }, { CommandResultSchema, SettingsCommandRequestSchema }, { deriveSettingsPatchFingerprint, SettingsPatchSchema },
    { FrontendBootstrapWireSchema }, { SHUTDOWN_BACKUP_WAIT_MS },
  ] = await Promise.all([
    import("playwright"), import("../../src/dashboard/client/index.js"), import("../profiles/copy-signin.js"),
    import("../../src/models/dashboard/search.js"), import("../../src/models/dashboard/calendar.js"),
    import("../../src/models/dashboard/subscription.js"), import("../../src/rules/commands/commands.js"),
    import("../../src/models/config/settings.js"),
    import("../../src/models/dashboard/bootstrap.js"),
    import("../../src/backend/app/bootstrap/secure-env-bootstrap.js"),
  ]);
  return { chromium, createDashboardClient, operatorCredentials, resumeKey, CrossDateSearchPageSchema, CalendarWireSchema,
    DashboardStreamEnvelopeSchema, CommandResultSchema, SettingsCommandRequestSchema, deriveSettingsPatchFingerprint,
    SettingsPatchSchema, FrontendBootstrapWireSchema, SHUTDOWN_BACKUP_WAIT_MS };
}

type Dependencies = Awaited<ReturnType<typeof dependencies>>;

export async function measureG4(shape: "A" | "B", profile: "staging" | "development", workspace: string, input: Input) {
  const deps = await dependencies();
  const { SHUTDOWN_BACKUP_WAIT_MS, chromium } = deps;
  const startLoad = loadavg();
  const child = fork(input.entry, [profile, "--g4-backend", shape, "--cloned-workspace", workspace, ...input.workerArgs], {
    execArgv: ["--import", "tsx"], env: { ...workerBootstrapEnvironment(), [RUNTIME_PROFILE_ENV]: profile, [DISPOSABLE_PROFILE_WORKSPACE_ENV]: workspace }, stdio: ["ignore", "ignore", "inherit", "ipc"],
  });
  const closed = new Promise<boolean>(resolve => {
    child.once("close", (code, signal) => resolve(code === 0 && signal === null));
    child.once("error", () => resolve(false));
  });
  const receive: G4Receive = async (type, send, timeoutMs = G4_TIMEOUT_MS) => {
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
    const { port } = CloneDashboardReadySchema.parse(await receive("hrauto-dashboard-ready", undefined, SHUTDOWN_BACKUP_WAIT_MS + G4_TIMEOUT_MS));
    const origin = `http://127.0.0.1:${String(port)}`;
    const auth = await signIn(deps, origin, input);
    const browser = await chromium.launch({ headless: true });
    return await withG4Cleanup(async () => {
      const page = await openQueue(deps, browser, auth, input);
      return await collectSamples({ deps, input, startLoad, receive, page });
    }, () => browser.close().catch((error: unknown) => { input.retainClone(); throw error; }));
  }, async () => {
    process.removeListener("SIGINT", stop);
    process.removeListener("SIGTERM", stop);
    stop();
    if (!await closed) { input.retainClone(); throw new Error("read-lanes-g4-backend-close-unproved"); }
  });
}

async function signIn({ createDashboardClient, operatorCredentials }: Dependencies, origin: string, input: Input) {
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
  return { proof, session, origin, client };
}

async function openQueue({ resumeKey, FrontendBootstrapWireSchema }: Dependencies, browser: import("playwright").Browser,
  { proof, session, origin, client }: Awaited<ReturnType<typeof signIn>>, input: Input) {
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
  const readyQueueRow = '.dashboard-queue-column:not([aria-busy="true"]) [data-queue-scroll] :is([data-queue-open], [data-queue-batch-id])';
  const sound = "preferences.notifications.sound";
  try { await queue.locator(readyQueueRow).first().waitFor(); }
  catch (cause) {
    const evidence = g4DayEvidence(await fetchG4Days({ origin, session, days: input.days, timeoutMs: G4_TIMEOUT_MS }), input.workflow);
    const loadFailed = await queue.getByText("Couldn't load the queue.", { exact: true }).isVisible();
    throw new Error(`read-lanes-g4-initial-queue-unavailable ${JSON.stringify({ loadFailed, evidence })}`, { cause });
  }
  const settingsDocument = await client.editableSettings();
  const original = settingsDocument.sections.flatMap(section => section.leaves).find(leaf => leaf.path === sound);
  const soundValue = z.enum(["default", "none"]).parse(original?.effectiveValue);
  if (original === undefined) throw new Error("read-lanes-g4-settings-leaf-missing");
  return { queue, session, client, bootstrap, readyQueueRow, sound, settingsDocument, original, soundValue };
}

type Queue = Awaited<ReturnType<typeof openQueue>>;

type SettingState = { current: Queue["soundValue"]; revision: number };

async function changeSetting(deps: Dependencies, page: Queue, state: SettingState) {
  const { SettingsPatchSchema, SettingsCommandRequestSchema, deriveSettingsPatchFingerprint, CommandResultSchema } = deps;
  const { queue, session, bootstrap, sound, settingsDocument } = page;
  const { current, revision } = state;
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
  state.revision = result.settingsRevision;
  state.current = next;
  return { start, end };
}

async function restoreSetting({ SettingsPatchSchema, deriveSettingsPatchFingerprint }: Dependencies, page: Queue) {
  const { client, original, sound, bootstrap } = page;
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
}

async function collectSamples({ deps, input, startLoad, receive, page }: {
  deps: Dependencies; input: Input; startLoad: number[]; receive: G4Receive; page: Queue;
}) {
  const { queue, session, readyQueueRow } = page;
  const { snapshot, workload } = companionReads(queue, session, input.query, deps);
  const setting = { current: page.soundValue, revision: page.settingsDocument.revision };
  type Snapshot = Awaited<ReturnType<typeof snapshot>>;
  const baseline: Span[] = [], uncontendedSse: Snapshot[] = [];
  const contention: { click: Span; search: Span; calendar: Span; settings: Span; sse: Snapshot }[] = [];
  return await withG4Cleanup(async () => {
    for (let index = 0; index < G4_SAMPLES; index++) {
      const day = input.days[index % 2 === 0 ? 1 : 0];
      baseline.push(await (await clickDay(queue, day, readyQueueRow))());
      uncontendedSse.push(await snapshot(day));
    }
    await receive("g4-started", "g4-start");
    for (let index = 0; index < G4_SAMPLES; index++) {
      const day = input.days[index % 2 === 0 ? 1 : 0];
      const clickDayNow = await clickDay(queue, day, readyQueueRow);
      const [click, companions, sse, changed] = await Promise.allSettled([clickDayNow(), workload(day), snapshot(day, true), changeSetting(deps, page, setting)]);
      if (click.status !== "fulfilled" || companions.status !== "fulfilled" || sse.status !== "fulfilled" || changed.status !== "fulfilled") {
        const failed = Object.entries({ click, companions, sse, changed }).flatMap(([name, result]) =>
          result.status === "rejected" ? [new Error(name, { cause: result.reason })] : []);
        throw new AggregateError(failed, "read-lanes-g4-contention-workload-failed");
      }
      contention.push({ click: click.value, ...companions.value, settings: changed.value, sse: sse.value });
    }
    const probe = await finishG4Probe(receive, { page: queue, session, run: input.logRun });
    return { baseline, uncontendedSse, contention, ...probe, startLoad, endLoad: loadavg() };
  }, () => restoreSetting(deps, page));
}

export async function admitG4Copy(workspace: string) {
  const [{ acquireRuntimeLifetimeLock }, { acquireEntrypointAdmission }, { openReadOnlyDatabase },
    { hostConfigFacts }, { hostAwareResolutionEnvironment }, { probePrimaryDisplay },
    { upgradeRegisteredPersonStores }, { rebaseCloneSettings }] = await Promise.all([
    import("../../src/backend/storage/admission/lifetime-lock.js"),
    import("../../src/backend/storage/admission/bootstrap-admission.js"),
    import("../../src/backend/storage/sqlite/readonly-authority-snapshot.js"),
    import("../../src/models/config/host-display.js"),
    import("../../src/models/config/secrets.js"),
    import("../../src/backend/app/host/primary-display.js"),
    import("../../src/backend/app/composition/startup-person-stores.js"),
    import("../verify/disposable-clone-settings.js"),
  ]);
  const lock = await acquireRuntimeLifetimeLock(0);
  try {
    const host = hostConfigFacts(hostAwareResolutionEnvironment(probePrimaryDisplay));
    await upgradeRegisteredPersonStores(workspace, lock, host);
    const machine = acquireEntrypointAdmission(workspace, "exclusive", lock);
    try {
      const { activeProfileId, installationId, profiles } = machine.readProfileRegistry();
      const row = profiles.find(person => person.profileId === activeProfileId);
      if (row?.lifecycle !== "ready" || row.credentialState !== "saved" || row.duoState !== "ready"
        || row.registration.onboardingCompletion === undefined) throw new Error("read-lanes-g4-copy-sign-in-required");
      const person = machine.profiles.admitProfile(row.profileId);
      return inspectProfile(person, row.profileId, installationId, host);
    } finally { machine.release(); }
  } finally { await lock.close(); }

  function inspectProfile(person: ReturnType<typeof acquireEntrypointAdmission>, profileId: string, installationId: string, host: ReturnType<typeof hostConfigFacts>) {
    try {
      const archive = openReadOnlyDatabase(join(person.stateRoot, "files", "imported-history.sqlite"), 250);
      try {
        const binding = z.object({ installation_id: z.uuid(), profile_id: z.uuid() })
          .parse(archive.prepare("SELECT installation_id, profile_id FROM history_header").get());
        if (binding.installation_id !== installationId || binding.profile_id !== profileId
          || archive.prepare("SELECT 1 FROM runs LIMIT 1").get() === undefined) throw new Error("read-lanes-g4-copy-history-required");
      } finally { archive.close(); }
      const path = join(person.stateRoot, "state.db");
      const database = openReadOnlyDatabase(path, 250);
      try { assertBenchRunsParked(database); } finally { database.close(); }
      rebaseCloneSettings({ person, workspace, host, owner: "read-lanes-g4" });
      return profileId;
    } finally { person.release(); }
  }
}
