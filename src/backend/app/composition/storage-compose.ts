import { buildVersion } from "../../storage/maintenance/startup-person-stores.js";
import { StorageMaintenanceCustodyUnavailableError } from "../../storage/maintenance/custody-availability.js";
import type { CredentialStore } from "../../../models/config/credential-store.js";
import type { DebugEvent } from "../../../models/events/timeline.js";
import { ERROR_CATALOG } from "../../../models/failures/error-catalog.js";
import { profileBrowserClosure } from "../../runtime/browser/profile-browser-closure.js";
import { isOfflineMaintenanceOperationActive, OfflineMaintenanceOperationUnavailableError, offlineMaintenanceWorkspace, type RuntimeLifetimeLock } from "../../storage/admission/lifetime-lock.js";
import { createCredentialStore } from "../../storage/configuration/credential-store.js";
import { hasUnprovedSourceClosure, retainAuthoritySourceClosure } from "../../storage/source-closure.js";
import { randomUUID } from "node:crypto";
import { createDebugEventWriter } from "../../logs/debug-events.js";
import { withEmergencyTimelineWriter } from "../../logs/emergency-faults.js";
import { join, resolve } from "node:path";
import { SETTINGS_CATALOG } from "../../../models/config/catalog.js";
import type { RuntimeIsolation } from "../../../models/config/define-runtime-isolation.js";
import { systemClock, type Clock } from "../../../rules/time/clock.js";
import { OfflineSpanRootRepairService, type SpanRootRepairReport } from "../../runs/recovery/span-root-repair.js";
import { findRunHolder, PERSON_STORE_SIGN_IN_REQUIRED, selectPersonStores } from "../../transports/cli/person-stores.js";
import { createNativeBrowserProbe } from "../../runtime/browser/native-browser.js";
import { requireRuntimeAdmission } from "../../storage/admission/admission-identity.js";
import { RuntimeAdmission as StorageAdmission, type RuntimeAdmission } from "../../storage/admission/admission.js";
import type { AuthorityDatabase } from "../../storage/sqlite/authority-database.js";
import { doctorAuthorityStorage, summarizeSpanAuthorityReconciliation } from "../../storage/sqlite/index.js";
import type { StorageDoctorReport } from "../../storage/sqlite/recovery-contracts.js";

export interface StorageCommandOutcome {
  readonly output: string;
  readonly exitCode: number;
}

export async function withStoppedMachineStorage<Result>(workspace: string, lifetime: RuntimeLifetimeLock,
  work: (machine: RuntimeAdmission, owned: RuntimeAdmission[]) => Promise<Result>): Promise<Result> {
  const machine = StorageAdmission.acquireStoppedMachineControlMaintenance(workspace, lifetime), owned: RuntimeAdmission[] = [];
  let outcome: { value: Result } | undefined, primary: { error: unknown } | undefined;
  try {
    await machine.upgradeBrowserRoots(createNativeBrowserProbe, systemClock);
    outcome = { value: await work(machine, owned) };
  }
  catch (error) { primary = { error }; }
  if (primary !== undefined && hasUnprovedSourceClosure(primary.error)) {
    machine.retainSourceClosure(primary.error);
    throw retainAuthoritySourceClosure([primary.error], { admission: { machine, owned } });
  }
  const failures: unknown[] = [];
  for (const child of owned) try { child.release(); } catch (error) { failures.push(error); }
  if (failures.length === 0) try { machine.release(); } catch (error) { failures.push(error); }
  if (failures.length !== 0) {
    const failure = retainAuthoritySourceClosure(primary === undefined ? failures : [primary.error, ...failures], { admission: { machine, owned } });
    lifetime.retainSourceClosure(failure); throw failure;
  }
  if (primary !== undefined) throw primary.error;
  if (outcome === undefined) throw new Error("storage-startup-result-missing");
  return outcome.value;
}

const SLOW_READ_REPORT_INTERVAL_MS = 60_000;

export function createSlowOperationEvents(category: "boot" | "http" | "worker", clock: Clock) {
  type Sample = Readonly<{ name: string; durationMs: number; omitted?: number }>;
  const pending: Sample[] = [];
  let lastReadReport = -Infinity, omittedReads = 0, worstReadMs = 0;
  type TimingEvent = Omit<DebugEvent, "build" | "pid" | "pinned">;
  let emit: ((input: TimingEvent) => unknown) | undefined;
  const deliver = (operation: Sample): void => {
    try {
      emit?.({ category, phase: "settled", area: "storage", reason: "slow-operation", code: operation.name,
        durationMs: operation.durationMs, ...(operation.omitted === undefined ? {} : { omitted: operation.omitted }), correlationId: randomUUID() });
    } catch { /* a debug row never changes the storage operation */ }
  };
  return Object.freeze({
    hook(operation: Readonly<{ name: string; durationMs: number }>) {
      let sample: Sample = operation;
      if (operation.name === "read-snapshot") {
        const now = clock.monotonicMs();
        worstReadMs = Math.max(worstReadMs, operation.durationMs);
        if (now - lastReadReport < SLOW_READ_REPORT_INTERVAL_MS) { omittedReads++; return; }
        sample = { ...operation, durationMs: worstReadMs, omitted: omittedReads || undefined };
        lastReadReport = now;
        worstReadMs = 0;
        omittedReads = 0;
      }
      if (emit === undefined) pending.push(sample);
      else deliver(sample);
    },
    attach(debugEvents: { emit(input: TimingEvent): unknown }) {
      emit = input => debugEvents.emit(input);
      for (const operation of pending.splice(0)) deliver(operation);
    },
  });
}

export function attachStorageSlowOperations(slow: ReturnType<typeof createSlowOperationEvents>, database: AuthorityDatabase, clock: Clock, stateRoot: string): void {
  const build = buildVersion();
  slow.attach(createDebugEventWriter({ repository: withEmergencyTimelineWriter(database.authority.timelineEvents, { stateRoot, clock, build }), clock, build }));
}

const STORAGE_USAGE = [
  "usage: storage doctor [--json]",
  "       storage upgrade [--plan] [--machine-control] [--timeline-from <verified-copy-directory>] [--json]",
  "       storage cancel-queued-runs --plan [--json]",
  "       storage cancel-queued-runs --capture <digest> --apply [--json]",
  "       storage repair-span-root --run <run-id> [--person <profile-id>] [--json]",
  "  doctor   read-only authority + span reconciliation + backup report (ref dashboard-surfaces); exit 0 only when",
  "           authority, recovery inspection, credentials and span reconciliation are healthy; backup is reported, not gated",
  "  backup   write ONE verified authority backup + manifest under the state root's backups/authority;",
  "           this command is the only backup writer — the dashboard runs no cadence",
  "           rebuilding projections against the staged copy first; the runtime must be",
  "           stopped and the manifest is never chosen for you",
  "  repair-span-root  append one marked SQLite run.queued root reconstructed from exact",
  "           run/session/start-plan authority; existing span bytes stay unchanged and",
  "           the runtime must be stopped; on an installation the repair runs in the store",
  "           of the signed-in person, which must hold the run, and --person must name them",
].join("\n");

function formatAge(ageMs: number): string {
  const minutes = Math.floor(ageMs / 60_000);
  if (minutes < 60) return `${String(minutes)}m`;
  return `${String(Math.floor(minutes / 60))}h${String(minutes % 60)}m`;
}

function formatReport(report: StorageDoctorReport): string {
  const lines: string[] = [];
  lines.push(`authority storage doctor — ${report.mode} — checked ${report.checkedAt}`);
  if (report.authority.state === "healthy") {
    const { schemaVersion, authorityGeneration, pageCount } = report.authority.inspection;
    lines.push(
      `authority: healthy (schema v${String(schemaVersion)}, generation ${String(authorityGeneration)}, `
      + `${String(pageCount)} pages, quick_check ok)`,
    );
  } else {
    lines.push(`authority: DEGRADED — ${report.authority.cause.code}: ${report.authority.cause.summary}`);
  }
  lines.push(report.recovery.state === "clear" ? "recovery: clear (no interruption markers; not runtime admission)"
    : `recovery: ${report.recovery.state.toUpperCase()}${report.recovery.state === "unavailable" ? ` — ${report.recovery.cause.summary}` : " — preserve evidence and settle the exact interrupted operation"}`);
  if (report.recovery.state !== "clear") for (const finding of report.recovery.findings) {
    lines.push(`  ${finding.marker}: ${finding.state}`);
  }
  lines.push(report.protectedSettings.state === "available"
    ? `protected settings: ${report.protectedSettings.entries.map(({ name, present }) => `${name}=${present ? "present" : "absent"}`).join(" · ")}`
    : `protected settings: unavailable — ${report.protectedSettings.cause.summary}`);
  lines.push(report.authorityUpgrades.state === "available"
    ? `authority upgrades: ${report.authorityUpgrades.phases.map(({ phase, fromSchemaVersion, toSchemaVersion }) => `${phase} v${String(fromSchemaVersion)} → v${String(toSchemaVersion)}`).join(" · ")}`
    : `authority upgrades: ${report.authorityUpgrades.state}`);
  if (report.counts.state === "available") {
    const values = report.counts.values;
    lines.push(
      `pending: commands ${String(values.pendingCommands)} · write intents ${String(values.unresolvedWriteIntents)} `
      + `· provider reservations ${String(values.providerReservations)} `
      + `· artifact outbox ${String(values.artifactOutbox)}`,
    );
  } else {
    lines.push(`pending: unavailable — ${report.counts.cause.code}: ${report.counts.cause.summary}`);
  }
  if (report.spanAuthority.state === "reconciled") {
    lines.push(
      `span authority: reconciled (${String(report.spanAuthority.streamRunCount)} stream runs; `
      + `${String(report.spanAuthority.deleted.length)} deleted)`,
    );
  } else if (report.spanAuthority.state === "degraded") {
    const problemSummary = report.spanAuthority.problems.map((problem) => {
      switch (problem.state) {
        case "missing": return `${problem.runId} missing authority${problem.possibleExternalWrite === true ? "; possibleExternalWrite=true" : ""}`;
        case "restore-loss": return `${problem.runId} newer preserved authority evidence${problem.possibleExternalWrite === true ? "; possibleExternalWrite=true" : ""}`;
        case "missing-span": return `${problem.runId} missing span root`;
        case "malformed": return `${problem.runId} malformed in ${problem.table}`;
        case "malformed-authority": return `${problem.recordKey} malformed in ${problem.source} authority`;
      }
    }).join(", ");
    lines.push(`span authority: DEGRADED — ${problemSummary}`);
  } else {
    lines.push(
      `span authority: unavailable — ${report.spanAuthority.cause.code}: ${report.spanAuthority.cause.summary}`,
    );
  }
  if (report.tombstoneOrdinals.state === "available") {
    for (const finding of report.tombstoneOrdinals.findings) {
      lines.push(`tombstone-ordinal-unknown: ${finding.runId} missing ${finding.missingFields.join(", ")}`);
    }
  } else {
    lines.push("tombstone ordinals: unavailable");
  }
  if (report.backup.state === "current") {
    const latest = report.backup.latest;
    const gap = latest.generationGap.state === "known"
      ? `generation gap ${String(latest.generationGap.value)}`
      : `generation gap unknown (${latest.generationGap.reason})`;
    lines.push(`backup: current — ${latest.backupFileName} (age ${formatAge(latest.ageMs)}, ${gap})`);
  } else {
    lines.push(`backup: ${report.backup.state.toUpperCase()} — ${report.backup.cause.code}: ${report.backup.cause.summary}`);
  }
  const reconciliation = summarizeSpanAuthorityReconciliation(report.spanAuthority);
  lines.push(`span/authority: ${reconciliation.state === "healthy" ? "healthy" : "DEGRADED"} — ${reconciliation.summary}`);
  if (report.spanAuthority.state !== "unavailable") {
    for (const deleted of report.spanAuthority.deleted) {
      lines.push(
        `  deleted: ${deleted.runId} — ${deleted.workflow} · trace ${deleted.traceId} `
        + `· ${deleted.origin} · ${deleted.deletedAt}`,
      );
    }
  }
  if (report.spanAuthority.state === "degraded") {
    for (const problem of report.spanAuthority.problems) {
      lines.push(`  ${problem.state}: ${"runId" in problem ? problem.runId : problem.recordKey}`);
    }
  }
  lines.push(`restore candidates (${String(report.restoreCandidates.length)}):`);
  for (const candidate of report.restoreCandidates) {
    if (candidate.state === "verified-compatible") {
      lines.push(
        `  verified bytes ${candidate.manifestFileName} — ${candidate.selection}; restore ${candidate.restoreEligibility.state}; created ${candidate.createdAt}, `
        + `generation ${String(candidate.authorityGeneration)}, age ${formatAge(candidate.ageMs)}`,
      );
    } else {
      lines.push(`  INVALID ${candidate.manifestFileName} — ${candidate.cause.code}: ${candidate.cause.summary}`);
    }
  }
  return lines.join("\n");
}

function formatSpanRootRepairReport(report: SpanRootRepairReport): string {
  return [
    `span root repair — ${report.state} ${report.repairedAt}`,
    `run: ${report.runId}`,
    `timeline event: ${report.eventId}`,
    `authority: generation ${String(report.sourceAuthorityGeneration)} · ${report.sourceAuthorityFingerprint}`,
    `prior ingestion cursor: ${String(report.priorCursor)}`,
  ].join("\n");
}

/** The whole `cause` chain, so a refusal names the condition and not just its wrapper. */
function messageChain(error: unknown): string {
  const parts: string[] = [];
  let current: unknown = error;
  while (current instanceof Error) {
    parts.push(current.message);
    current = current.cause;
  }
  if (parts.length === 0) parts.push(String(error));
  return parts.join(" ← ");
}

async function repairSpanRootCommand(
  isolation: RuntimeIsolation,
  rest: readonly string[],
  clock: Clock,
  _repoRoot: string,
  admission: RuntimeAdmission,
): Promise<StorageCommandOutcome> {
  const value = (flag: string): string | undefined => {
    const found = rest.includes(flag) ? rest[rest.indexOf(flag) + 1] : undefined;
    return found === undefined || found.startsWith("--") ? undefined : found;
  };
  const runId = value("--run"), person = value("--person"), json = rest.includes("--json");
  if (runId === undefined) {
    return {
      output: `storage repair-span-root requires one exact run id: --run <run-id>\n${STORAGE_USAGE}`,
      exitCode: 2,
    };
  }
  if (rest.includes("--person") && (person === undefined || !admission.isInstallation())) {
    return {
      output: `storage repair-span-root --person names one person of an installation: --person <profile-id>\n${STORAGE_USAGE}`,
      exitCode: 2,
    };
  }
  const refused = (error: unknown): StorageCommandOutcome => ({
    output: [
      `span root repair REFUSED — ${messageChain(error)}`,
      "rerun doctor before deciding the next action; an exact repeat reuses the retained marked event without another append",
    ].join("\n"),
    exitCode: 1,
  });
  // Each person keeps their own store under the machine root, so the machine admission repairs under the admission of the person who holds the run.
  let holder: string | undefined;
  if (admission.isInstallation()) {
    try { holder = findRunHolder(admission, runId, person); }
    catch (error) {
      if (hasUnprovedSourceClosure(error)) throw error;
      return refused(error);
    }
  }
  const operation = admission.acquireOfflineMaintenance();
  let owner: RuntimeAdmission | undefined;
  try {
    owner = holder === undefined ? admission : admission.admitStoppedProfile(holder, operation);
    const stateRoot = owner.stateRoot;
    const authorityPath = join(stateRoot, "state.db");
    const processLockRoot = join(offlineMaintenanceWorkspace(operation), isolation.processLockRoot);
    const service = new OfflineSpanRootRepairService(profileBrowserClosure, owner, {
      stateRoot,
      authorityPath,
      processLockRoot,
      busyTimeoutMs: 5000,
    }, clock);
    const report = await service.repair({ runId }, operation);
    if (owner !== admission) owner.release();
    return {
      output: holder === undefined
        ? json ? JSON.stringify(report, null, 2) : formatSpanRootRepairReport(report)
        : json ? JSON.stringify({ profileId: holder, report }, null, 2) : `person ${holder}\n${formatSpanRootRepairReport(report)}`,
      exitCode: 0,
    };
  } catch (error) {
    const custody = { admission: owner ?? admission, restore: operation };
    if (hasUnprovedSourceClosure(error)) throw retainAuthoritySourceClosure([error], custody);
    try {
      if (isOfflineMaintenanceOperationActive(operation)) operation.release();
      if (owner !== admission) owner?.release();
    } catch (cleanup) { throw retainAuthoritySourceClosure([error, cleanup], custody); }
    return refused(error);
  }
}

export async function composeStorageCommand(
  isolation: RuntimeIsolation,
  args: readonly string[],
  clock: Clock = systemClock,
  repoRoot: string = process.cwd(),
  admissionInput?: RuntimeAdmission,
  credentials?: CredentialStore,
): Promise<StorageCommandOutcome> {
  const admission = requireRuntimeAdmission(admissionInput);
  const [subcommand, ...rest] = args;
  if (subcommand === "upgrade") {
    for (let index = 0; index < rest.length; index += 1) {
      const argument = rest[index];
      if (argument === "--plan" || argument === "--json" || argument === "--machine-control") continue;
      return { output: `unsupported storage upgrade argument: ${argument ?? "missing"}\n${STORAGE_USAGE}`, exitCode: 2 };
    }
    const operation = admission.acquireOfflineMaintenance();
    try {
      if (rest.includes("--machine-control")) {
        const allowed = new Set(["--machine-control", "--plan", "--json"]);
        if (rest.some((argument) => !allowed.has(argument)) || new Set(rest).size !== rest.length) {
          operation.release();
          return { output: `unsupported storage upgrade argument: ${rest.find((argument) => !allowed.has(argument)) ?? "duplicate"}\n${STORAGE_USAGE}`, exitCode: 2 };
        }
        const { upgradeStoppedMachineControl } = await import("../../storage/maintenance/upgrade.js");
        const { composeStoppedControlCredentialInventory } = await import("./profile-credential-inventory.js");
        const { hostConfigFacts } = await import("../../../models/config/host-display.js");
        const { workerBootstrapEnvironment } = await import("../../../models/config/secrets.js");
        const report = await upgradeStoppedMachineControl(admission, { plan: rest.includes("--plan"), hostFacts: hostConfigFacts(workerBootstrapEnvironment()) }, clock, composeStoppedControlCredentialInventory, createNativeBrowserProbe);
        operation.release();
        return { output: rest.includes("--json") ? JSON.stringify(report) : `storage upgrade: machine-control ${report.state} (${String(report.profileCount)} profiles)\nruntime access: ${report.runtimeAccess}${report.state === "planned" ? "\nBrowser closure will be checked when the upgrade runs." : ""}`, exitCode: 0 };
      }
      const { upgradeStorage } = await import("../../storage/maintenance/upgrade.js");
      const report = await upgradeStorage(profileBrowserClosure, admission,{ stateRoot: admission.stateRoot,
        processLockRoot: join(offlineMaintenanceWorkspace(operation), isolation.processLockRoot), plan: rest.includes("--plan") }, clock, operation);
      operation.release();
      return { output: rest.includes("--json") ? JSON.stringify(report, null, 2) : [
        `storage upgrade: ${report.state} (v${String(report.fromSchemaVersion)} → v${String(report.toSchemaVersion)})`,
        "credentials: unchanged",
        ...(report.compaction === "failed" ? ["compaction: failed; the store is upgraded but larger than needed"] : []),
        ...(report.diagnostics === undefined ? [] : [
          `diagnostic stages: ${String(report.diagnostics.reclaimedStages)} reclaimed, ${String(report.diagnostics.retainedStages)} retained${report.diagnostics.capacityWarning ? "; retained evidence remains budget-accounted" : ""}`,
        ]),
      ].join("\n"), exitCode: 0 };
    } catch (error) {
      if (error instanceof OfflineMaintenanceOperationUnavailableError && error.reason === "offline-maintenance-already-consumed") throw error;
      if (hasUnprovedSourceClosure(error)) throw retainAuthoritySourceClosure([error], { admission, restore: operation });
      operation.release();
      // Unvalidated parser/OS error text can contain input. Emit only a named outcome.
      const unavailable = error instanceof StorageMaintenanceCustodyUnavailableError
        && error.constructor === StorageMaintenanceCustodyUnavailableError && error.cause === undefined;
      const code = unavailable ? "STORAGE_MAINTENANCE_CUSTODY_UNAVAILABLE"
        : error instanceof Error ? /^([a-z]+(?:-[a-z]+)+)(?:[: {]|$)/u.exec(error.message)?.[1] : undefined;
      const candidateKey = error instanceof Error ? /\{ key: ([A-Za-z0-9.*_-]+) \}/u.exec(error.message)?.[1] : undefined;
      const key = candidateKey !== undefined && SETTINGS_CATALOG.some((row) => row.key === candidateKey
        || (row.key.startsWith("urls.") && candidateKey.startsWith(`${row.key}.`))) ? candidateKey : undefined;
      const report = { state: "refused-or-incomplete", code: code ?? "upgrade-validation-failed", ...(key === undefined ? {} : { key }) };
      return { output: rest.includes("--json") ? JSON.stringify(report) : unavailable
        ? `storage upgrade: ${report.code} — ${ERROR_CATALOG.STORAGE_MAINTENANCE_CUSTODY_UNAVAILABLE.text}`
        : `storage upgrade: ${report.code}${key === undefined ? "" : ` { key: ${key} }`}; inspect state before retrying`, exitCode: 1 };
    }
  }
  if (subcommand === "repair-span-root") return repairSpanRootCommand(isolation, rest, clock, repoRoot, admission);
  if (subcommand !== "doctor") {
    return { output: STORAGE_USAGE, exitCode: subcommand === undefined ? 1 : 2 };
  }
  const json = rest.includes("--json");
  const doctor = (owner: RuntimeAdmission, store: CredentialStore | undefined) => doctorAuthorityStorage(owner, {
    stateRootTrustAnchor: resolve(owner.stateRoot, ".."),
    stateRoot: owner.stateRoot,
    authorityPath: join(owner.stateRoot, "state.db"),
    backupDirectory: join(owner.stateRoot, "backups", "authority"),
    busyTimeoutMs: 5000,
  }, clock, store);
  const healthy = (report: StorageDoctorReport) => report.authority.state === "healthy"
    && report.recovery.state === "clear"
    && report.spanAuthority.state === "reconciled"
    && report.protectedSettings.state === "available";
  if (!admission.isInstallation()) {
    const report = await doctor(admission, credentials);
    return { output: json ? JSON.stringify(report, null, 2) : formatReport(report), exitCode: healthy(report) ? 0 : 1 };
  }
  const { ready, signedIn, notChecked } = selectPersonStores(admission);
  if (signedIn === null) {
    return { output: `storage doctor REFUSED — ${PERSON_STORE_SIGN_IN_REQUIRED}`, exitCode: 1 };
  }
  const profiles: Array<{ profileId: string; report: StorageDoctorReport }> = [];
  for (const profileId of [signedIn]) {
    const owner = admission.admitProfile(profileId);
    try { profiles.push({ profileId, report: await doctor(owner, createCredentialStore({ admission: owner, stateRoot: owner.stateRoot })) }); }
    finally { owner.release(); }
  }
  return {
    output: json ? JSON.stringify({ profiles, ...(ready.length > 1 ? { notChecked } : {}) }, null, 2)
      : [...profiles.map(({ profileId, report }) => `person ${profileId}\n${formatReport(report)}`),
        ...(ready.length > 1 ? notChecked.map(({ profileId }) => `person ${profileId}: not checked, signed out`) : [])].join("\n\n"),
    exitCode: profiles.every(({ report }) => healthy(report)) ? 0 : 1,
  };
}
