import { execFile, execFileSync, fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants, cpSync, lstatSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { registerHooks } from "node:module";
import { arch, availableParallelism, loadavg, release, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs, promisify } from "node:util";
import { z } from "zod";
import { runtimeProfiles } from "../../src/models/config/define-runtime-isolation.js";
import { RUNTIME_PROFILE_ENV, workerBootstrapEnvironment } from "../../src/models/config/secrets.js";
import { LOCAL_OPERATOR_ACTOR_ID } from "../../src/rules/identity/ids.js";
import { systemClock } from "../../src/rules/time/clock.js";
import type { OwnedBrowserProcess } from "../../src/backend/runtime/browser/native-browser.js";
import type { Page } from "playwright";

const usage = `npm run web:build
node --import tsx scripts/bench/footprint-bench.ts
Requires macOS, installed Chromium, and custody of the stopped, enrolled isolated development copy
(prepared with npm run profile:development). Runs three fresh copies. Opens one dashboard window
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
const profile = "development";
const ports = runtimeProfiles[profile];
const timeoutMs = 30_000;
const initialIdleMs = 120_000;
const settleWindowMs = 30_000;
const settleTimeoutMs = 180_000;
const settlePollMs = 5_000;
const clonePrefix = "relay-footprint-";
const exec = promisify(execFile);
const checkpoints = ["idle after ready", "after dashboard reads", "five minutes after reads"] as const;

type ProcessRow = { pid: number; parent: number; rssBytes: number; command: string };
type Classified = Omit<ProcessRow, "parent" | "command"> & { role: string; browserPid?: number };
type Measured = Classified & { privateBytes: number };
type Sample = { checkpoint: typeof checkpoints[number]; processes: Measured[]; load: number[]; roleDrift?: ReadonlyMap<string, number> };
type ChargeReading = { atMs: number; processes: readonly Omit<Measured, "rssBytes">[] };
type Trial = { readyMs: number; backendReadyMs: number; startLoad: number[]; samples: Sample[]; failure?: string };

export class UnstableProcessSampleError extends Error {}
class IncompleteTrialError extends Error {}

function within(root: string, path: string): boolean {
  const from = relative(root, path);
  return isAbsolute(path) && !isAbsolute(from) && from !== ".." && !from.startsWith("../");
}

export function classifyProcesses(ps: string, backendPid: number, dashboardDirectory: string, workspace: string): Classified[] {
  const rows = ps.split("\n").flatMap(line => {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.+)$/u.exec(line);
    return match !== null && !match[4].startsWith("Z") ? [{ pid: Number(match[1]), parent: Number(match[2]), rssBytes: Number(match[3]) * 1024, command: match[5] }] : [];
  });
  const byPid = new Map(rows.map(row => [row.pid, row]));
  const descendant = (row: ProcessRow, ancestor: number): boolean => {
    let current: ProcessRow | undefined = row;
    while (current !== undefined && current.pid > 1) {
      if (current.pid === ancestor) return true;
      current = byPid.get(current.parent);
    }
    return false;
  };
  const browsers = rows.flatMap(row => {
    const directory = / --user-data-dir=(\S+)/u.exec(row.command)?.[1];
    if (directory === undefined || / --type=/u.test(row.command) || !/Chromium|Chrome for Testing|chrome-headless-shell/u.test(row.command)) return [];
    if (directory === dashboardDirectory) return [{ row, directory, name: "dashboard Chromium" }];
    if (descendant(row, backendPid) && within(workspace, directory)) return [{ row, directory, name: "workflow Chromium" }];
    return [];
  });
  if (!byPid.has(backendPid) || !browsers.some(browser => browser.name === "dashboard Chromium")) throw new Error("footprint-root-process-missing");
  return rows.flatMap<Classified>(row => {
    const crashHandler = /(?:chrome_crashpad_handler| --type=crashpad-handler)(?:\s|$)/u.test(row.command);
    const database = crashHandler ? / --database=(\S+)/u.exec(row.command)?.[1] : undefined;
    const browser = browsers.find(root => descendant(row, root.row.pid)
      || database !== undefined && within(root.directory, database));
    const { pid, rssBytes } = row;
    if (browser !== undefined) {
      const leaf = pid === browser.row.pid ? "browser" : crashHandler ? "crash handler"
        : / --utility-sub-type=([\w.]+)/u.exec(row.command)?.[1] ?? / --type=([\w-]+)/u.exec(row.command)?.[1];
      if (leaf === undefined) throw new UnstableProcessSampleError(`footprint-unclassified-Chromium-process ${String(pid)}`);
      return [{ pid, rssBytes, browserPid: browser.row.pid, role: `${browser.name} (${leaf})` }];
    }
    if (!descendant(row, backendPid)) {
      if (database !== undefined && within(workspace, database)) throw new Error("footprint-orphaned-Chromium-crash-handler");
      return [];
    }
    const worker = /\/secure-env-bootstrap\.ts cli worker ([\w-]+) /u.exec(row.command)?.[1];
    const settings = /\/profile-settings-processes\.ts .* (editor|ordinary-command)(?:\s|$)/u.exec(row.command)?.[1];
    const role = pid === backendPid ? "dashboard backend"
      : worker !== undefined ? `workflow worker (${worker})`
      : settings !== undefined ? `profile settings (${settings})`
      : /\/backup-inspection-worker\.ts(?:\s|$)/u.test(row.command) ? "backup inspection"
        : /\/caffeinate(?:\s|$)/u.test(row.command) ? "keep-awake"
        : /\/esbuild(?:\s|$)/u.test(row.command) ? "TypeScript loader service" : undefined;
    if (role === undefined) throw new UnstableProcessSampleError(`footprint-unclassified-process ${String(pid)}`);
    return [{ pid, rssBytes, role }];
  });
}

export function parseFootprints(output: string, expectedPids: readonly number[]): Map<number, number> {
  const charges = new Map<number, number>();
  let pid: number | undefined;
  for (const line of output.split("\n")) {
    const header = /\[(\d+)\]:\s+\d+-bit\s+Footprint:/u.exec(line);
    if (header !== null) pid = Number(header[1]);
    const measure = /^\s*phys_footprint:\s+(\d+) B\s*$/u.exec(line);
    if (measure === null) continue;
    if (pid === undefined || charges.has(pid)) throw new Error("footprint-unbound-private-charge");
    charges.set(pid, Number(measure[1]));
  }
  if (charges.size !== expectedPids.length || expectedPids.some(expected => !charges.has(expected))) throw new Error("footprint-incomplete-footprints");
  return charges;
}

export function spreadPercent(values: readonly number[]): number {
  const low = Math.min(...values), high = Math.max(...values);
  return low === high ? 0 : (high - low) / low * 100;
}

export function roleChargeDrift(
  preceding: readonly (readonly Pick<Measured, "role" | "privateBytes">[])[],
  checkpoint: readonly Pick<Measured, "role" | "privateBytes">[],
): Map<string, number> {
  if (preceding.length === 0) throw new IncompleteTrialError("footprint-idle-drift-coverage-missing");
  const charges = [...preceding, checkpoint].map(rows => {
    const byRole = new Map<string, number>();
    for (const row of rows) byRole.set(row.role, (byRole.get(row.role) ?? 0) + row.privateBytes);
    return byRole;
  });
  const roles = new Set(charges.flatMap(byRole => [...byRole.keys()]));
  return new Map([...roles].map(role => [role, spreadPercent(charges.map(byRole => byRole.get(role) ?? 0))]));
}

type ProcessIdentity = Pick<Classified, "pid" | "role" | "browserPid">;

function processLabel(row: ProcessIdentity): string {
  return `${row.role} (PID ${row.pid}${row.browserPid === undefined ? "" : `, Chromium root PID ${row.browserPid}`})`;
}

function inventoryChanges(first: readonly ProcessIdentity[], second: readonly ProcessIdentity[]): string[] {
  const missingFrom = (rows: readonly ProcessIdentity[], other: readonly ProcessIdentity[]) =>
    rows.filter(row => !other.some(current =>
      current.pid === row.pid && current.role === row.role && current.browserPid === row.browserPid));
  return [
    ...missingFrom(first, second).map(row => `removed ${processLabel(row)}`),
    ...missingFrom(second, first).map(row => `added ${processLabel(row)}`),
  ];
}

export function settleBlocker(window: readonly ChargeReading[]): { kind: "duration" | "charge" | "inventory"; detail: string } | undefined {
  const first = window[0], latest = window.at(-1);
  if (first === undefined || latest === undefined || latest.atMs - first.atMs < settleWindowMs) {
    return { kind: "duration", detail: "fewer than 30 seconds of readings" };
  }
  for (const reading of window.slice(1)) {
    const changes = inventoryChanges(first.processes, reading.processes);
    if (changes.length > 0) return { kind: "inventory", detail: changes.join(", ") };
  }
  const drifting = first.processes.flatMap(row => {
    const values = window.flatMap(reading => reading.processes.filter(current => current.pid === row.pid).map(current => current.privateBytes));
    const spread = spreadPercent(values);
    return spread < 2 ? [] : [`${processLabel(row)} ${Math.min(...values)}–${Math.max(...values)} bytes (${spread.toFixed(2)}%)`];
  });
  return drifting.length > 0 ? { kind: "charge", detail: drifting.join(", ") } : undefined;
}

async function processes(backendPid: number, dashboardDirectory: string, workspace: string, signal: AbortSignal) {
  const { stdout } = await exec("/bin/ps", ["-axww", "-o", "pid=,ppid=,rss=,stat=,command="],
    { timeout: 5000, maxBuffer: 8 * 1024 * 1024, signal });
  return classifyProcesses(stdout, backendPid, dashboardDirectory, workspace);
}

async function measure(rows: Classified[], signal: AbortSignal): Promise<Measured[]> {
  const pids = rows.map(row => row.pid);
  const { stdout } = await exec("/usr/bin/footprint", ["--noCategories", "-f", "bytes", ...pids.map(String)], { timeout: 15_000, signal }).catch(() => {
    throw new Error("footprint-kernel-sample-failed");
  });
  const charges = parseFootprints(stdout, pids);
  return rows.map(row => ({ ...row, privateBytes: z.int().nonnegative().parse(charges.get(row.pid)) }));
}

async function cloneProfile(source: string, workspace: string) {
  const { acquireRuntimeLifetimeLock } = await import("../../src/backend/storage/admission/lifetime-lock.js");
  const { rebindControlWorkspace } = await import("../verify/prelogin-rehearsal.js");
  const lock = await acquireRuntimeLifetimeLock(ports.lockPort);
  try {
    cpSync(join(source, ".tracker"), join(workspace, ".tracker"), {
      recursive: true, mode: constants.COPYFILE_FICLONE,
      filter(path) {
        if (lstatSync(path).isSymbolicLink()) throw new Error("footprint-source-symlink");
        return true;
      },
    });
    rebindControlWorkspace(workspace, workspace);
  } finally { await lock.close(); }
}

async function admitCopy(workspace: string, retainClone: () => void) {
  const { acquireRuntimeLifetimeLock } = await import("../../src/backend/storage/admission/lifetime-lock.js");
  const { acquireEntrypointAdmission } = await import("../../src/backend/storage/admission/bootstrap-admission.js");
  const { openReadOnlyDatabase } = await import("../../src/backend/storage/sqlite/readonly-authority-snapshot.js");
  const { AuthorityDatabase } = await import("../../src/backend/storage/sqlite/authority-database.js");
  const { createCredentialStore } = await import("../../src/backend/storage/configuration/credential-store.js");
  const { resolveConfigWithProvenance } = await import("../../src/backend/app/config/resolve.js");
  const { hostConfigFacts } = await import("../../src/models/config/host-display.js");
  const { hostAwareResolutionEnvironment } = await import("../../src/models/config/secrets.js");
  const { probePrimaryDisplay } = await import("../../src/backend/app/host/primary-display.js");
  const { upgradeRegisteredPersonStores } = await import("../../src/backend/app/composition/storage-compose.js");
  const { readBootSettings } = await import("../../src/backend/runtime/settings/settings-runtime.js");
  const { createSettingsApplicationExecutor } = await import("../../src/backend/runs/commands/settings-service.js");
  const { executeSettingsCommand } = await import("../../src/backend/runs/commands/settings-command.js");
  const { systemIdFactory } = await import("../../src/rules/identity/identifiers.js");
  const { deriveSettingsPatchFingerprint, mergeSettingsPatch, SettingsPatchSchema } = await import("../../src/models/config/settings.js");
  const lock = await acquireRuntimeLifetimeLock(ports.lockPort);
  try {
    const host = hostConfigFacts(hostAwareResolutionEnvironment(probePrimaryDisplay));
    // Admission requires the current schema, so prepare each disposable copy outside the timed launch.
    await upgradeRegisteredPersonStores(workspace, lock, host);
    const machine = acquireEntrypointAdmission(workspace, "exclusive", lock);
    try {
      const registry = machine.readProfileRegistry();
      const row = registry.profiles.find(person => person.profileId === registry.activeProfileId);
      if (row?.lifecycle !== "ready" || row.credentialState !== "saved" || row.duoState !== "ready"
        || row.registration.onboardingCompletion === undefined) throw new Error("footprint-development-sign-in-required");
      const person = machine.admitProfile(row.profileId);
      try {
        if (![person.stateRoot, person.artifactRoot].every(root => within(workspace, root))) throw new Error("footprint-clone-root-refused");
        const path = join(person.stateRoot, "state.db");
        const existing = openReadOnlyDatabase(path, 250);
        let logTarget: { runId: string; day: string };
        try {
          if (existing.prepare("SELECT 1 FROM runs WHERE state IS NOT 'terminal' LIMIT 1").get() !== undefined) {
            throw new Error("footprint-development-copy-has-active-runs");
          }
          const latest = existing.prepare(`SELECT id AS runId, local_day AS day FROM runs
            WHERE state = 'terminal' AND outcome = 'done' AND parent_id IS NULL
            ORDER BY enqueued_at DESC, id DESC LIMIT 1`).get();
          if (latest === undefined) throw new Error("footprint-dashboard-log-target-missing");
          logTarget = z.strictObject({ runId: z.uuid(), day: z.iso.date() }).parse(latest);
        } finally { existing.close(); }

        const credentials = createCredentialStore({ admission: person, stateRoot: person.stateRoot });
        const authority = AuthorityDatabase.open(person, { path, busyTimeoutMs: 5000, migrationOwner: "footprint-bench" },
          systemClock, undefined, undefined, undefined, credentials);
        try {
          const pair = { stateRoot: person.stateRoot, artifactRoot: person.artifactRoot };
          const resolveSettings = (settings: unknown) => resolveConfigWithProvenance(settings, host, systemClock, pair);
          const saved = readBootSettings(authority.authority);
          const outside = (["reportsDir", "downloadsDir", "onboardingDocsDir", "i9CheckTrackerPath"] as const).filter(key => {
            const location = saved.settings.paths?.[key];
            return location !== undefined && !within(workspace, location);
          });
          const patch = outside.length > 0 ? SettingsPatchSchema.parse(Object.fromEntries(outside.map(key => [`paths.${key}`, { clear: true }]))) : undefined;
          authority.withAuthorityTransaction(repositories => {
            if (repositories.runtimeConfig.get() === undefined) throw new Error("footprint-active-settings-required");
            const admission = repositories.runs.admission();
            if (admission.state === "draining" && admission.hold !== "shutdown") throw new Error("footprint-development-admission-held");
            const candidate = patch === undefined ? saved.settings : mergeSettingsPatch(saved.settings, patch);
            const { config, fingerprint, provenance, preferences, preferencesFingerprint } = resolveSettings(candidate);
            const { duoExtensionDir: _extension, ...writablePaths } = config.paths;
            if (Object.values(writablePaths).some(location => !within(workspace, location))) throw new Error("footprint-external-settings-path-refused");
            const configSnapshotId = randomUUID(), at = systemClock.now().toISOString();
            repositories.configSnapshots.insert({ configSnapshotId, revision: saved.revision, config, fingerprint, provenance, preferences,
              preferencesFingerprint, capturedAt: at, capturedBy: LOCAL_OPERATOR_ACTOR_ID });
            repositories.runtimeConfig.activate({ settingsRevision: saved.revision, settingsFingerprint: saved.settingsFingerprint,
              configSnapshotId, configFingerprint: fingerprint, activatedAt: at });
          });
          if (patch !== undefined) {
            const applied = executeSettingsCommand({ authority,
              settings: createSettingsApplicationExecutor(resolveSettings, credentials), clock: systemClock, ids: systemIdFactory }, {
              commandId: randomUUID(), requestedAt: systemClock.now().toISOString(), requestedBy: LOCAL_OPERATOR_ACTOR_ID,
              source: "settings-surface", family: "settings", type: "apply-settings", target: { expectedRevision: saved.revision },
              payload: { settingsSchemaHash: saved.settingsSchemaHash, patchFingerprint: deriveSettingsPatchFingerprint(patch), patch },
            });
            if (applied.state !== "applied") {
              process.stderr.write(`Clone path reset: ${applied.state}\n`);
              throw new Error("footprint-clone-output-path-reset-refused");
            }
            process.stderr.write(`Clone output paths reset: ${outside.join(", ")}\n`);
          }
        } finally { authority.close(); }
        return { profileId: row.profileId, logTarget };
      } finally { person.release(); }
    } finally { machine.release(); }
  } finally {
    await lock.close().catch((error: unknown) => {
      retainClone();
      throw error;
    });
  }
}

async function refuseKeychainWrites() {
  const { Entry } = await import("@napi-rs/keyring");
  const refuseKeychainWrite = (): never => { throw new Error("footprint-keychain-write-refused"); };
  Entry.prototype.setPassword = refuseKeychainWrite;
  Entry.prototype.deletePassword = refuseKeychainWrite;
}

async function serveClone(workspace: string) {
  if (process.send === undefined || dirname(workspace) !== realpathSync(tmpdir())
    || !basename(workspace).startsWith(clonePrefix) || realpathSync(workspace) !== workspace) {
    throw new Error("footprint-backend-clone-required");
  }
  const config = new URL("../../src/backend/app/config/runtime-isolation.ts", import.meta.url).href;
  const cli = new URL("../../src/cli.ts", import.meta.url).href;
  const hook = registerHooks({ load(url, context, next) {
    const loaded = next(url, context);
    if (url !== config && url !== cli) return loaded;
    if (typeof loaded.source !== "string") throw new Error("footprint-loader-source-refused");
    const replace = (source: string, seam: RegExp, replacement: string) => {
      if (source.split(seam).length !== 2) throw new Error("footprint-launch-seam-changed");
      return source.replace(seam, replacement);
    };
    if (url === config) {
      return { ...loaded, source: replace(loaded.source, /host\s*\?\?=\s*currentApplicationDataHostFacts\(\);/u,
        `if (host === undefined && profile === runtimeProfile) return ${JSON.stringify(workspace)};\nhost ??= currentApplicationDataHostFacts();`) };
    }
    // Run the clone's normal quit backup inside its lifetime lock before deleting the clone.
    const source = replace(loaded.source, /composeStorageCommand,\s*detachedShutdownBackup/u,
      "composeStorageCommand, backupRegisteredPeopleAtCleanShutdown");
    return { ...loaded, source: replace(source,
      /shutdownBackup:\s*detachedShutdownBackup\(productionWorkerLaunch\(REPOSITORY_ROOT,\s*(?:undefined|void 0),\s*options\.frontend\s*===\s*"vite-dev"\)\)/u,
      "shutdownBackup: backupRegisteredPeopleAtCleanShutdown") };
  } });
  try {
    const { applicationDataWorkspace, runtimeProfile } = await import("../../src/backend/app/config/runtime-isolation.js");
    if (runtimeProfile !== profile || applicationDataWorkspace() !== workspace) throw new Error("footprint-clone-binding-unproved");
    const { runSecureEnvironmentEntrypoint } = await import("../dev/secure-env-bootstrap.js");
    await runSecureEnvironmentEntrypoint(["cli", "dashboard", "--prod"]);
  } finally {
    hook.deregister();
    if (process.connected) process.disconnect?.();
  }
}

export function dashboardDayUrl(origin: string, day: string): URL {
  const url = new URL(origin);
  url.searchParams.set("day", day);
  return url;
}

async function readDashboard(page: Page, origin: string, target: { runId: string; day: string }): Promise<void> {
  const { CrossDateSearchPageSchema } = await import("../../src/models/dashboard/search.js");
  const { EditableSettingsWireSchema } = await import("../../src/models/dashboard/settings-editor.js");
  const responseFor = (path: string, topics?: string) => page.waitForResponse(response => {
    const url = new URL(response.url());
    return url.origin === origin && url.pathname === path && response.request().method() === "GET"
      && (topics === undefined || url.searchParams.get("topics") === topics);
  }).then(response => {
    if (!response.ok()) throw new Error("footprint-dashboard-read-http-failed");
    return response;
  });
  const open = async (url: URL, topics: string) => {
    await Promise.all([
      responseFor("/events/v1", topics),
      page.goto(url.href, { waitUntil: "domcontentloaded" }),
    ]);
  };
  const url = dashboardDayUrl(origin, target.day);
  const dayTopic = `dashboard-day:${target.day}`;
  await open(url, dayTopic);
  await page.getByRole("region", { name: "Queue", exact: true }).locator("[data-queue-scroll]").waitFor();
  process.stderr.write("Queue read verified\n");

  url.searchParams.set("run", target.runId);
  await open(url, `${dayTopic},run:${target.runId}`);
  await page.getByRole("region", { name: "Selected run logs" }).getByRole("button", { name: "Search logs", exact: true }).waitFor();
  process.stderr.write("Logs read verified\n");

  const [search] = await Promise.all([
    responseFor("/api/v1/search"),
    page.getByRole("button", { name: "Search", exact: true }).press("Enter"),
  ]);
  CrossDateSearchPageSchema.parse(await search.json());
  const dialog = page.getByRole("dialog", { name: "Search Relay" });
  await dialog.waitFor();
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  process.stderr.write("Search read verified\n");

  const [settings] = await Promise.all([
    responseFor("/api/v1/settings/editable"),
    page.getByRole("button", { name: "Settings", exact: true }).press("Enter"),
  ]);
  EditableSettingsWireSchema.parse(await settings.json());
  await page.getByRole("navigation", { name: "Settings sections" }).waitFor();
  process.stderr.write("Settings read verified\n");
}

async function trial(workspace: string, { profileId, logTarget }: Awaited<ReturnType<typeof admitCopy>>,
  signal: AbortSignal, retainClone: () => void): Promise<Trial> {
  const { createDashboardClient } = await import("../../src/dashboard/client/index.js");
  const { operatorCredentials, resumeKey } = await import("../profiles/copy-signin.js");
  const { DEFAULT_BROWSER_LAUNCHER } = await import("../../src/backend/runtime/browser/native-browser.js");
  const { SHUTDOWN_BACKUP_WAIT_MS } = await import("../../src/backend/app/bootstrap/secure-env-bootstrap.js");
  const { FrontendBootstrapWireSchema } = await import("../../src/models/dashboard/bootstrap.js");
  const credentials = operatorCredentials();
  const ready = Promise.withResolvers<void>();
  const startLoad = loadavg(), start = systemClock.monotonicMs();
  const child = fork(fileURLToPath(import.meta.url), ["--serve", workspace], {
    execArgv: ["--import", "tsx"], env: workerBootstrapEnvironment(), stdio: ["ignore", "ignore", "ignore", "ipc"],
  });
  const closed = new Promise<boolean>(resolve => child.once("close", (code, exitSignal) => resolve(code === 0 && exitSignal === null)));
  child.once("error", () => ready.reject(new Error("footprint-backend-start-failed")));
  const startup = AbortSignal.any([signal, AbortSignal.timeout(SHUTDOWN_BACKUP_WAIT_MS + timeoutMs)]);
  const expire = () => ready.reject(new Error("footprint-backend-readiness-timeout"));
  startup.addEventListener("abort", expire, { once: true });
  child.on("message", (message: unknown) => {
    if (message !== null && typeof message === "object" && "type" in message && message.type === "hrauto-dashboard-ready") ready.resolve();
  });
  const stopped = new AbortController();
  void closed.then(() => stopped.abort(new Error("footprint-backend-exited")));
  const active = AbortSignal.any([signal, stopped.signal]);
  let browser: OwnedBrowserProcess | undefined;
  const dashboardDirectory = join(workspace, "dashboard-browser");
  const shutdown = async () => {
    startup.removeEventListener("abort", expire);
    if (child.exitCode === null && child.signalCode === null && child.pid !== undefined) child.kill("SIGTERM");
    const browserClosed = browser === undefined || await browser.stop(timeoutMs, true).then(() => true, () => false);
    const wait = new AbortController();
    const backendClosed = await Promise.race([closed, delay(SHUTDOWN_BACKUP_WAIT_MS + timeoutMs, false, { signal: wait.signal })]);
    wait.abort();
    if (!browserClosed || !backendClosed && child.pid !== undefined) {
      retainClone();
      throw new Error(!browserClosed ? "footprint-dashboard-Chromium-closure-unproved" : "footprint-backend-clean-shutdown-unproved");
    }
  };
  try {
    await Promise.race([ready.promise, closed.then(() => { throw new Error("footprint-backend-closed-before-ready"); })]);
    startup.removeEventListener("abort", expire);
    const backendReadyMs = systemClock.monotonicMs() - start;
    const pid = z.int().positive().parse(child.pid);
    const origin = `http://127.0.0.1:${String(ports.backendPort)}`;
    let proof: string | undefined;
    const client = createDashboardClient({ baseUrl: origin, async fetchImpl(url, init) {
      const response = await fetch(url, { ...init, redirect: "error", signal: AbortSignal.any([active, AbortSignal.timeout(timeoutMs)]) });
      if (response.ok) proof = response.headers.get("x-relay-resume") ?? proof;
      return response;
    } });
    const before = await client.readProfileSession();
    if (before.state !== "signed-out" || before.signUpRequired === true || before.logoutIncomplete === true) {
      throw new Error("footprint-development-session-refused");
    }
    const signedIn = await client.signInProfile({ email: credentials.RELAY_EMAIL, password: credentials.RELAY_PASSWORD });
    if (signedIn.state !== "active" || signedIn.profileId !== profileId || signedIn.duoState !== "ready" || proof === undefined) {
      throw new Error("footprint-development-sign-in-refused");
    }
    const context = await DEFAULT_BROWSER_LAUNCHER.launch({
      profileDirectory: dashboardDirectory, headless: false, nativeOnly: true,
      extensionDirectory: "", acceptDownloads: false, downloadsPath: dashboardDirectory,
      viewport: { width: 1280, height: 800 }, timeoutMs, ownedProcess(owned) { browser = owned; },
    });
    context.setDefaultTimeout(timeoutMs);
    await context.route("**/*", route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    await context.routeWebSocket(/.*/u, socket => {
      if (new URL(socket.url()).origin === origin.replace("http:", "ws:")) socket.connectToServer();
      else void socket.close({ code: 1008 });
    });
    await context.addInitScript(({ owner, key, value }) => {
      if (location.origin === owner && localStorage.getItem(key) === null) localStorage.setItem(key, value);
    }, { owner: origin, key: resumeKey, value: proof });
    const page = context.pages()[0] ?? await context.newPage();
    let browserFailure: string | undefined;
    page.on("crash", () => { browserFailure = "footprint-dashboard-page-crashed"; });
    page.on("pageerror", () => { browserFailure ??= "footprint-dashboard-page-error"; });
    const [bootstrap] = await Promise.all([
      page.waitForResponse(response => new URL(response.url()).pathname === "/api/v1/bootstrap" && response.ok()),
      page.waitForResponse(response => new URL(response.url()).pathname === "/events/v1" && response.ok()),
      page.goto(dashboardDayUrl(origin, logTarget.day).href, { waitUntil: "domcontentloaded", timeout: timeoutMs }),
    ]);
    FrontendBootstrapWireSchema.parse(await bootstrap.json());
    await page.getByRole("complementary", { name: "Workspace" }).waitFor();
    const readyAt = systemClock.monotonicMs();
    const readyMs = readyAt - start;
    process.stderr.write("Dashboard ready; starting the 120-second idle window\n");
    const assertWindow = () => {
      if (browserFailure !== undefined) throw new IncompleteTrialError(browserFailure);
      if (context.pages().length !== 1 || page.isClosed() || new URL(page.url()).origin !== origin) {
        throw new IncompleteTrialError("footprint-dashboard-window-lost");
      }
    };
    const sample = async (checkpoint: Sample["checkpoint"], signal: AbortSignal): Promise<Sample> => {
      signal.throwIfAborted();
      assertWindow();
      const inventory = await processes(pid, dashboardDirectory, workspace, signal);
      if (inventory.some(row => row.role.startsWith("workflow Chromium"))) throw new Error("footprint-unexpected-workflow-browser");
      const load = loadavg();
      const [measured] = await Promise.allSettled([measure(inventory, signal)]);
      const after = await processes(pid, dashboardDirectory, workspace, signal);
      const changes = inventoryChanges(inventory, after);
      if (changes.length > 0) throw new UnstableProcessSampleError(changes.join(", "));
      if (measured.status === "rejected") throw measured.reason;
      assertWindow();
      return { checkpoint, processes: measured.value, load };
    };
    const idleSample = async (): Promise<Sample> => {
      const idleAt = readyAt + initialIdleMs;
      const readings: Measured[][] = [];
      for (let at = idleAt - settleWindowMs; at < idleAt; at += settlePollMs) {
        await delay(Math.max(0, at - systemClock.monotonicMs()), undefined, { signal: active });
        const remaining = idleAt - systemClock.monotonicMs();
        if (remaining <= 0) break;
        const deadline = AbortSignal.timeout(Math.ceil(remaining));
        try {
          const reading = await sample(checkpoints[0], AbortSignal.any([active, deadline]));
          if (!deadline.aborted) readings.push(reading.processes);
        } catch (error) {
          active.throwIfAborted();
          if (!deadline.aborted && !(error instanceof UnstableProcessSampleError)) throw error;
          process.stderr.write("Idle drift reading unavailable: process inventory changed or sample ran past the fixed checkpoint\n");
        }
      }
      await delay(Math.max(0, Math.ceil(idleAt - systemClock.monotonicMs())), undefined, { signal: active });
      const atMs = systemClock.monotonicMs() - readyAt;
      try {
        const reading = await sample(checkpoints[0], AbortSignal.any([active, AbortSignal.timeout(timeoutMs)]));
        const plannedReadings = Math.ceil(settleWindowMs / settlePollMs) + 1;
        process.stderr.write(`Fixed idle sample started at ${atMs.toFixed(0)} ms with ${String(readings.length + 1)} of ${String(plannedReadings)} drift readings\n`);
        return { ...reading, roleDrift: roleChargeDrift(readings, reading.processes) };
      } catch (error) {
        if (!(error instanceof UnstableProcessSampleError)) throw error;
        process.stderr.write(`Fixed idle sample unavailable: ${error.message}\n`);
        throw new IncompleteTrialError("footprint-fixed-idle-inventory-unstable");
      }
    };
    const settledSample = async (checkpoint: Sample["checkpoint"]): Promise<Sample> => {
      const started = systemClock.monotonicMs();
      const deadline = AbortSignal.timeout(settleTimeoutMs);
      const signal = AbortSignal.any([active, deadline]);
      const window: ChargeReading[] = [];
      let lastInventory = "none observed";
      let lastCharge = "none observed";
      try {
        for (;;) {
          try {
            const reading = await sample(checkpoint, signal);
            signal.throwIfAborted();
            const atMs = systemClock.monotonicMs();
            window.push({ atMs, processes: reading.processes });
            while (window[1] !== undefined && window[1].atMs <= atMs - settleWindowMs) window.shift();
            const blocker = settleBlocker(window);
            if (blocker === undefined) {
              process.stderr.write(`Checkpoint settled: ${checkpoint} after ${(atMs - started).toFixed(0)} ms\n`);
              return reading;
            }
            if (blocker.kind === "inventory") lastInventory = blocker.detail;
            if (blocker.kind === "charge") lastCharge = blocker.detail;
          } catch (error) {
            if (!(error instanceof UnstableProcessSampleError)) throw error;
            lastInventory = error.message;
            window.length = 0;
          }
          await delay(settlePollMs, undefined, { signal });
        }
      } catch (error) {
        active.throwIfAborted();
        if (!deadline.aborted) {
          if (error instanceof IncompleteTrialError) process.stderr.write(`Checkpoint failed: ${checkpoint} (${error.message})\n`);
          throw error;
        }
        process.stderr.write(`Checkpoint did not settle: ${checkpoint} within ${String(settleTimeoutMs)} ms\n`);
        process.stderr.write(`Last inventory instability: ${lastInventory}\nLast private-charge drift: ${lastCharge}\n`);
        throw new IncompleteTrialError("footprint-checkpoint-settle-timeout");
      }
    };

    const samples: Sample[] = [];
    try {
      samples.push(await idleSample());
      process.stderr.write("Idle sample captured; opening dashboard reads\n");
      await readDashboard(page, origin, logTarget);
      const idleUntil = systemClock.monotonicMs() + 300_000;
      process.stderr.write("Dashboard reads complete; starting the five-minute idle window\n");
      samples.push(await settledSample(checkpoints[1]));
      await delay(Math.max(0, idleUntil - systemClock.monotonicMs()), undefined, { signal: active });
      samples.push(await settledSample(checkpoints[2]));
    } catch (error) {
      if (!(error instanceof IncompleteTrialError)) throw error;
      return { readyMs, backendReadyMs, startLoad, samples, failure: error.message };
    }
    return { readyMs, backendReadyMs, startLoad, samples };
  } finally {
    await shutdown();
  }
}

function totals(rows: readonly Measured[]) {
  return { rssBytes: rows.reduce((sum, row) => sum + row.rssBytes, 0),
    privateBytes: rows.reduce((sum, row) => sum + row.privateBytes, 0) };
}

function metrics(run: Pick<Trial, "readyMs" | "samples">): Map<string, number> {
  const values = new Map([["start to ready (ms)", run.readyMs]]);
  for (const { checkpoint, processes: rows } of run.samples) {
    const groups = new Map<string, Measured[]>([["total", rows]]);
    for (const row of rows) {
      groups.set(row.role, [...groups.get(row.role) ?? [], row]);
    }
    for (const [group, measurements] of groups) {
      for (const [metric, bytes] of Object.entries(totals(measurements))) values.set(`${checkpoint} / ${group} / ${metric}`, bytes);
    }
  }
  return values;
}

export function footprintRepeatability(runs: readonly Pick<Trial, "readyMs" | "samples">[]) {
  const tables = runs.map(metrics), keys = new Set(tables.flatMap(table => [...table.keys()]));
  const measures = [...keys].map(key => {
    const ordered = tables.map(table => table.get(key) ?? 0).sort((a, b) => a - b);
    const spread = spreadPercent(ordered);
    const gate = key.endsWith(" / total / privateBytes") ? (spread > 10 ? "FAIL" : "PASS") : "reported";
    return { key, ordered, spread, gate };
  });
  return { measures, passed: measures.every(measure => measure.gate !== "FAIL") };
}

function printTrial(index: number, run: Trial) {
  process.stdout.write(`\nTrial ${String(index)} | ready ${run.readyMs.toFixed(1)} ms | backend ready ${run.backendReadyMs.toFixed(1)} ms | starting load ${run.startLoad.join(", ")}\n`);
  for (const { checkpoint, processes: rows, load, roleDrift } of run.samples) {
    const trees = new Set(rows.flatMap(row => row.browserPid ?? []));
    process.stdout.write(`\n${checkpoint} | load (1m, 5m, 15m) ${load.join(", ")}\nPID\tChromium root\tRole\tRSS bytes\tPrivate charge bytes\tIdle role drift (%)\n`);
    for (const row of rows) process.stdout.write(`${row.pid}\t${row.browserPid ?? ""}\t${row.role}\t${row.rssBytes}\t${row.privateBytes}\t${roleDrift?.get(row.role)?.toFixed(2) ?? ""}\n`);
    for (const [role, drift] of roleDrift ?? []) {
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

async function runBenchmark() {
  if (process.platform !== "darwin") throw new Error("footprint-mac-required");
  const repo = fileURLToPath(new URL("../..", import.meta.url));
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
  const commit = git("rev-parse", "HEAD"), upstream = git("rev-parse", "origin/development");
  const tree = git("rev-parse", "HEAD^{tree}");
  if (git("status", "--porcelain", "--untracked-files=no") !== "") throw new Error("footprint-tracked-changes-refused");
  const { applicationDataWorkspace } = await import("../../src/backend/app/config/runtime-isolation.js");
  const source = applicationDataWorkspace(undefined, profile);
  if (realpathSync(source) !== source) throw new Error("footprint-development-source-refused");
  const stop = new AbortController();
  const abort = () => stop.abort(new Error("footprint-benchmark-interrupted"));
  process.once("SIGTERM", abort);
  process.once("SIGINT", abort);
  const runs: Trial[] = [];
  process.stdout.write(`Commit ${commit} | origin/development ${upstream} | macOS ${release()} ${arch()} | ${String(availableParallelism())} CPUs | Node ${process.version}\n`);
  try {
    for (let i = 1; i <= 3; i++) {
      stop.signal.throwIfAborted();
      process.stderr.write(`Footprint trial ${String(i)} of 3\n`);
      const workspace = mkdtempSync(join(realpathSync(tmpdir()), clonePrefix));
      let retain = false;
      const retainClone = () => { retain = true; };
      try {
        await cloneProfile(source, workspace);
        const admitted = await admitCopy(workspace, retainClone);
        const run = await trial(workspace, admitted, stop.signal, retainClone);
        printTrial(i, run);
        if (run.failure === undefined) runs.push(run);
        else process.stderr.write(`Trial ${String(i)} incomplete: ${run.failure}\n`);
      } finally {
        if (retain) process.stderr.write(`Footprint clone retained for closure verification at ${workspace}\n`);
        else rmSync(workspace, { recursive: true, force: true });
      }
    }
  } finally {
    process.removeListener("SIGTERM", abort);
    process.removeListener("SIGINT", abort);
  }
  if (git("rev-parse", "HEAD^{tree}") !== tree || git("status", "--porcelain", "--untracked-files=no") !== "") {
    throw new Error("footprint-checkout-changed");
  }
  if (runs.length !== 3) {
    process.stdout.write(`Three-trial 10% gate: INCONCLUSIVE (${String(runs.length)} of 3 trials completed)\n`);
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

const entry = process.argv[1];
if (entry !== undefined && pathToFileURL(entry).href === import.meta.url) {
  try {
    const { values } = parseArgs({ options: { help: { type: "boolean" }, serve: { type: "string" } } });
    if (values.help) process.stdout.write(`${usage}\n`);
    else {
      process.env[RUNTIME_PROFILE_ENV] = profile;
      await refuseKeychainWrites();
      if (values.serve !== undefined) await serveClone(values.serve);
      else await runBenchmark();
    }
  } catch (error) {
    const ownError = error instanceof Error ? /^footprint-[\w-]+(?: \d+)?$/u.exec(error.message)?.[0] : undefined;
    process.stderr.write(`${ownError ?? "footprint-benchmark-failed"}\n`);
    process.exitCode = 1;
  }
}
