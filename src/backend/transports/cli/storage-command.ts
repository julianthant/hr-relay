import { StorageMaintenanceCustodyUnavailableError } from "../../storage/maintenance/custody-availability.js";
import type { CredentialStore } from "../../../models/config/credential-store.js";
import { ERROR_CATALOG } from "../../../models/failures/error-catalog.js";
import { profileBrowserClosure } from "../../runtime/browser/profile-browser-closure.js";
import { isOfflineMaintenanceOperationActive, OfflineMaintenanceOperationUnavailableError, offlineMaintenanceWorkspace } from "../../storage/admission/lifetime-lock.js";
import { createCredentialStore } from "../../storage/configuration/credential-store.js";
import { hasUnprovedSourceClosure, retainAuthoritySourceClosure } from "../../storage/source-closure.js";
import { join, resolve } from "node:path";
import { SETTINGS_CATALOG } from "../../../models/config/catalog.js";
import type { RuntimeIsolation } from "../../../models/config/define-runtime-isolation.js";
import { systemClock, type Clock } from "../../../rules/time/clock.js";
import { OfflineSpanRootRepairService } from "../../runs/recovery/span-root-repair.js";
import { findRunHolder, PERSON_STORE_SIGN_IN_REQUIRED, selectPersonStores } from "./person-stores.js";
import { createNativeBrowserProbe } from "../../runtime/browser/native-browser.js";
import { requireRuntimeAdmission } from "../../storage/admission/admission-identity.js";
import type { RuntimeAdmission } from "../../storage/admission/admission.js";
import { doctorAuthorityStorage } from "../../storage/sqlite/index.js";
import type { StorageDoctorReport } from "../../storage/sqlite/recovery-contracts.js";

import { formatReport, repairOutput } from "./storage-report.js";

interface StorageCommandOutcome {
  readonly output: string;
  readonly exitCode: number;
}

const STORAGE_USAGE = [
  "usage: storage doctor [--json]",
  "       storage upgrade [--plan] [--machine-control] [--timeline-from <verified-copy-directory>] [--json]\n       storage upgrade --shutdown-markers --confirm-backend-and-launchers-stopped",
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
  if (rest.includes("--person") && (person === undefined || !admission.checks.isInstallation())) {
    return {
      output: `storage repair-span-root --person names one person of an installation: --person <profile-id>\n${STORAGE_USAGE}`,
      exitCode: 2,
    };
  }
  return repairRun({ isolation, clock, admission, runId, person, json });
}

const refused = (error: unknown): StorageCommandOutcome => ({
  output: [
    `span root repair REFUSED — ${messageChain(error)}`,
    "rerun doctor before deciding the next action; an exact repeat reuses the retained marked event without another append",
  ].join("\n"),
  exitCode: 1,
});

async function repairRun(input: {
  isolation: RuntimeIsolation; clock: Clock; admission: RuntimeAdmission; runId: string; person: string | undefined; json: boolean;
}): Promise<StorageCommandOutcome> {
  const { isolation, clock, admission, runId, person, json } = input;
  let holder: string | undefined;
  if (admission.checks.isInstallation()) {
    try { holder = findRunHolder(admission, runId, person); }
    catch (error) {
      if (hasUnprovedSourceClosure(error)) throw error;
      return refused(error);
    }
  }
  const operation = admission.machine.acquireOfflineMaintenance();
  let owner: RuntimeAdmission | undefined;
  try {
    owner = holder === undefined ? admission : admission.profiles.admitStoppedProfile(holder, operation);
    const stateRoot = owner.stateRoot;
    const authorityPath = join(stateRoot, "state.db");
    const processLockRoot = join(offlineMaintenanceWorkspace(operation), isolation.processLockRoot);
    const service = new OfflineSpanRootRepairService(profileBrowserClosure, owner, {
      stateRoot,
      authorityPath,
      processLockRoot,
      busyTimeoutMs: 5000,
    }, { clock });
    const report = await service.repair({ runId }, operation);
    if (owner !== admission) owner.release();
    return { output: repairOutput(report, holder, json), exitCode: 0 };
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

const STORAGE_UPGRADE_FLAGS = ["--machine-control", "--plan", "--json"];
export function parseMachineControlFlags(flags: readonly string[]) {
  if (!flags.includes("--machine-control")) return undefined;
  const invalid = flags.find(flag => !STORAGE_UPGRADE_FLAGS.includes(flag));
  if (invalid !== undefined || new Set(flags).size !== flags.length) {
    return { refusal: { output: `unsupported storage upgrade argument: ${invalid ?? "duplicate"}\n${STORAGE_USAGE}`, exitCode: 2 } };
  }
  return { plan: flags.includes("--plan"), json: flags.includes("--json") };
}

function settingKey(error: unknown): string | undefined {
  const candidateKey = error instanceof Error ? /\{ key: ([A-Za-z0-9.*_-]+) \}/u.exec(error.message)?.[1] : undefined;
  return candidateKey !== undefined && SETTINGS_CATALOG.some((row) => row.key === candidateKey
    || (row.key.startsWith("urls.") && candidateKey.startsWith(`${row.key}.`))) ? candidateKey : undefined;
}

function upgradeFailure(error: unknown, json: boolean): StorageCommandOutcome {
  const unavailable = error instanceof StorageMaintenanceCustodyUnavailableError
    && error.constructor === StorageMaintenanceCustodyUnavailableError && error.cause === undefined;
  const code = unavailable ? "STORAGE_MAINTENANCE_CUSTODY_UNAVAILABLE"
    : error instanceof Error ? /^([a-z]+(?:-[a-z]+)+)(?:[: {]|$)/u.exec(error.message)?.[1] : undefined;
  const key = settingKey(error);
  const report = { state: "refused-or-incomplete", code: code ?? "upgrade-validation-failed", ...(key === undefined ? {} : { key }) };
  return { output: json ? JSON.stringify(report) : unavailable
    ? `storage upgrade: ${report.code} — ${ERROR_CATALOG.STORAGE_MAINTENANCE_CUSTODY_UNAVAILABLE.text}`
    : `storage upgrade: ${report.code}${key === undefined ? "" : ` { key: ${key} }`}; inspect state before retrying`, exitCode: 1 };
}

async function upgradeCommand(isolation: RuntimeIsolation, rest: readonly string[], clock: Clock, admission: RuntimeAdmission): Promise<StorageCommandOutcome> {
  const machine = parseMachineControlFlags(rest);
  if (machine?.refusal !== undefined) return machine.refusal;
  for (let index = 0; index < rest.length; index += 1) {
    const argument = rest[index];
    if (STORAGE_UPGRADE_FLAGS.some(flag => flag === argument)) continue;
    return { output: `unsupported storage upgrade argument: ${argument ?? "missing"}\n${STORAGE_USAGE}`, exitCode: 2 };
  }
  const operation = admission.machine.acquireOfflineMaintenance();
  try {
    if (machine !== undefined) {
      const outcome = await upgradeMachine(machine, admission, clock);
      operation.release();
      return outcome;
    }
    const { upgradeStorage } = await import("../../storage/maintenance/upgrade.js");
    const report = await upgradeStorage(profileBrowserClosure, admission,{ stateRoot: admission.stateRoot,
      processLockRoot: join(offlineMaintenanceWorkspace(operation), isolation.processLockRoot), plan: rest.includes("--plan") }, { clock, restore: operation });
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
    return upgradeFailure(error, rest.includes("--json"));
  }
}

async function upgradeMachine({ plan, json }: Readonly<{ plan: boolean; json: boolean }>, admission: RuntimeAdmission, clock: Clock): Promise<StorageCommandOutcome> {
  const { upgradeStoppedMachineControl } = await import("../../storage/maintenance/upgrade.js");
  const { composeStoppedControlCredentialInventory } = await import("../../app/composition/profile-credential-inventory.js");
  const { hostConfigFacts } = await import("../../../models/config/host-display.js");
  const { workerBootstrapEnvironment } = await import("../../../models/config/secrets.js");
  const report = await upgradeStoppedMachineControl(admission, { plan, hostFacts: hostConfigFacts(workerBootstrapEnvironment()) },
    { clock, composeInventory: composeStoppedControlCredentialInventory, createProbe: createNativeBrowserProbe });
  return { output: json ? JSON.stringify(report) : `storage upgrade: machine-control ${report.state} (${String(report.profileCount)} profiles)\nruntime access: ${report.runtimeAccess}${report.state === "planned" ? "\nBrowser closure will be checked when the upgrade runs." : ""}`, exitCode: 0 };
}

export async function composeStorageCommand(
  isolation: RuntimeIsolation,
  args: readonly string[],
  clock: Clock = systemClock,
  options: { admission?: RuntimeAdmission; credentials?: CredentialStore | undefined } = {}
): Promise<StorageCommandOutcome> {
  const admission = requireRuntimeAdmission(options.admission);
  const [subcommand, ...rest] = args;
  if (subcommand === "upgrade") return upgradeCommand(isolation, rest, clock, admission);
  if (subcommand === "repair-span-root") return repairSpanRootCommand(isolation, rest, clock, admission);
  if (subcommand !== "doctor") {
    return { output: STORAGE_USAGE, exitCode: subcommand === undefined ? 1 : 2 };
  }
  return doctorCommand(admission, clock, options.credentials, rest.includes("--json"));
}

async function doctorCommand(admission: RuntimeAdmission, clock: Clock, credentials: CredentialStore | undefined, json: boolean): Promise<StorageCommandOutcome> {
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
  if (!admission.checks.isInstallation()) {
    const report = await doctor(admission, credentials);
    return { output: json ? JSON.stringify(report, null, 2) : formatReport(report), exitCode: healthy(report) ? 0 : 1 };
  }
  const { ready, signedIn, notChecked } = selectPersonStores(admission);
  if (signedIn === null) {
    return { output: `storage doctor REFUSED — ${PERSON_STORE_SIGN_IN_REQUIRED}`, exitCode: 1 };
  }
  const profiles: Array<{ profileId: string; report: StorageDoctorReport }> = [];
  for (const profileId of [signedIn]) {
    const owner = admission.profiles.admitProfile(profileId);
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
