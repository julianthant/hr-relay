import { join } from "node:path";
import { initialSettingsFileRecord } from "../../../../models/config/settings.js";
import { LogoutOperationSchema, type LogoutOperation } from "../../../../models/profiles/profile.js";
import type { Clock } from "../../../../rules/time/clock.js";
import { canonicalJsonStringify } from "../../../../rules/validation/canonical-json.js";
import type { RuntimeAdmission } from "../../admission/admission.js";
import type { OfflineMaintenanceOperation } from "../../admission/lifetime-lock.js";
import { fileIdentityObservation, sameDirectory, type DirectoryIdentity } from "../../configuration/credential-safe-file.js";
import { fileStatus } from "../../file-identity.js";
import { assertLogoutResourcesClosed, savesWithoutProof } from "../../maintenance/profile-custody.js";
import type { ProfileBrowserClosure } from "../../maintenance/profile-inventory.js";
import { privatePathRejects } from "../../private-path.js";
import { hasUnprovedSourceClosure, retainAuthoritySourceClosure, retainUnprovedSourceOwners } from "../../source-closure.js";
import type { AuthorityDatabase } from "../authority-database.js";
import { inspectNativeAuthority } from "../authority-inspection.js";
import { CURRENT_AUTHORITY_SCHEMA_VERSION } from "../migrations.js";
import { withReadonlyAuthoritySnapshot } from "../readonly-authority-snapshot.js";

export type LogoutInspection = ReturnType<RuntimeAdmission["logout"]["capturePendingLogoutSnapshot"]>;

export type LogoutCustody = {
  cold?: Readonly<{
    machine: RuntimeAdmission;
    operationId: string;
    admission: RuntimeAdmission;
    restore: OfflineMaintenanceOperation;
    sourcePath: string;
    owner: RuntimeAdmission;
    inspection: LogoutInspection;
  }>;
  completion?: Readonly<{
    admission: RuntimeAdmission;
    operation: LogoutOperation;
    path: string;
    binding: Readonly<{ installationId: string; profileId: string }>;
  }>;
  publication: Readonly<{ admission: RuntimeAdmission; operation: LogoutOperation }> | undefined;
  batch: Readonly<{ admission: RuntimeAdmission }> | undefined;
};

type LogoutInventory = typeof AuthorityDatabase.stopped.readProfileMaintenanceInventory;

type LogoutCompletionSource = Readonly<{
  custody: LogoutCustody;
  database: AuthorityDatabase;
  readInventory: LogoutInventory;
  openInspection(admission: RuntimeAdmission, path: string, clock: Clock): Readonly<{ database: AuthorityDatabase }>;
  clock: Clock;
}>;

type SaveProof = Pick<ReturnType<AuthorityDatabase["custody"]["readProfileResourceCustody"]>,
  "failedReadBackWriteAttempts" | "provedAbsentWriteAttempts">;

export type LogoutContext = Readonly<{
  admission: RuntimeAdmission;
  restore: OfflineMaintenanceOperation;
  facts: ReturnType<LogoutInventory> & SaveProof;
  complete(): Promise<void>;
  dispose(): void;
}>;

export function capturePendingLogoutSource(
  admission: RuntimeAdmission, path: string, openedFileIdentity: DirectoryIdentity | undefined,
) {
  admission.assertProfileRuntime();
  if (openedFileIdentity === undefined) throw new Error("profile-logout-native-source-required");
  const identity = fileStatus(path);
  if (!identity.isFile() || (identity.nlink !== 1 && identity.nlink !== 1n) || privatePathRejects(path, identity, "owner")
    || identity.dev !== openedFileIdentity.device || identity.ino !== openedFileIdentity.inode) throw new Error("profile-logout-native-source-changed");
  admission.assertProfileRuntime();
  return Object.freeze({ database: fileIdentityObservation(openedFileIdentity, { preserveSafeNumbers: true }) });
}

export function assertPendingLogoutCompletion(
  state: LogoutCustody["completion"], closed: boolean, admission: RuntimeAdmission, operation: LogoutOperation,
): void {
  if (!closed || state?.admission !== admission || canonicalJsonStringify(state.operation) !== canonicalJsonStringify(operation)) throw new Error("profile-logout-native-completion-required");
  const file = fileStatus(state.path);
  if (!file.isFile() || (file.nlink !== 1 && file.nlink !== 1n) || privatePathRejects(state.path, file, "owner")
    || !sameDirectory({ device: file.dev, inode: file.ino }, operation.source.database)) throw new Error("profile-logout-completion-source-changed");
  const observed = withReadonlyAuthoritySnapshot(state.path, native => inspectNativeAuthority(native, CURRENT_AUTHORITY_SCHEMA_VERSION));
  if (observed.installationId !== state.binding.installationId || observed.profileId !== state.binding.profileId
    || observed.authorityContentFingerprint !== operation.settlement?.after) throw new Error("profile-logout-completion-source-changed");
}

function readSaveProof(source: LogoutCompletionSource, admission: RuntimeAdmission): SaveProof {
  const inspection = admission.logout.capturePendingLogoutSnapshot();
  let database: AuthorityDatabase | undefined;
  try {
    database = source.openInspection(inspection.admission, inspection.snapshot.path, source.clock).database;
    const { failedReadBackWriteAttempts, provedAbsentWriteAttempts } = database.custody.readProfileResourceCustody();
    database.close();
    inspection.snapshot.assertUnchanged();
    inspection.dispose();
    return { ...(failedReadBackWriteAttempts === undefined ? {} : { failedReadBackWriteAttempts }),
      ...(provedAbsentWriteAttempts === undefined ? {} : { provedAbsentWriteAttempts }) };
  } catch (error) {
    if (hasUnprovedSourceClosure(error)) throw error;
    throw retainAuthoritySourceClosure([error], { database, admission: { admission, copy: inspection.admission }, snapshot: inspection.snapshot });
  }
}

function readLogoutFacts(source: LogoutCompletionSource, admission: RuntimeAdmission): LogoutContext["facts"] {
  const inventory = source.readInventory(admission);
  return savesWithoutProof(inventory).length === 0 ? inventory : { ...inventory, ...readSaveProof(source, admission) };
}

async function completePendingLogout(
  source: LogoutCompletionSource, admission: RuntimeAdmission, profileBrowserClosure: ProfileBrowserClosure,
): Promise<void> {
  const { custody, database, clock } = source;
  try {
    if (custody.completion === undefined) {
      const path = join(admission.stateRoot, "state.db"), operation = admission.logout.assertPendingLogoutSettlementDatabase(path);
      if (operation.settlement?.phase !== "done") throw new Error("profile-logout-settlement-incomplete");
      const { probeStoppedProfileBrowsersClosed, enumerateProfileCredentialMembership } = await import("../../maintenance/profile-inventory.js");
      assertLogoutResourcesClosed(readLogoutFacts(source, admission));
      await probeStoppedProfileBrowsersClosed(admission, clock, profileBrowserClosure);
      const facts = readLogoutFacts(source, admission);
      assertLogoutResourcesClosed(facts);
      const settings = facts.settingsAuthority.state === "never-initialized" ? initialSettingsFileRecord().settings
        : facts.settingsAuthority.record.saved?.settings ?? facts.settingsAuthority.record.initialization.settings.settings;
      const { resolveConfigWithProvenance } = await import("../../../app/config/resolve.js");
      const config = resolveConfigWithProvenance(settings, { primaryDisplay: null }, clock,
        { stateRoot: admission.stateRoot, artifactRoot: admission.artifactRoot }).config;
      enumerateProfileCredentialMembership(admission, facts, config.paths.browserProfileRoot, profileBrowserClosure);
      custody.completion = { admission, operation, path, binding: { ...admission.profileBinding } };
    }
    database.logout.assertPendingLogoutCompletion(admission, custody.completion.operation);
    admission.logout.completePendingLogout(database);
  } catch (error) {
    const failure = hasUnprovedSourceClosure(error) ? error : retainAuthoritySourceClosure([error], { database, admission });
    admission.retainSourceClosure(failure); retainUnprovedSourceOwners(failure, { database, admission });
    throw failure;
  }
}

export function createLogoutContext(
  source: LogoutCompletionSource, admission: RuntimeAdmission, restore: OfflineMaintenanceOperation, profileBrowserClosure: ProfileBrowserClosure,
): LogoutContext {
  const { custody, database } = source;
  let disposed = false;
  return Object.freeze({ admission, restore, facts: readLogoutFacts(source, admission),
    complete: async (): Promise<void> => {
      if (disposed) throw new Error("profile-logout-context-released");
      await completePendingLogout(source, admission, profileBrowserClosure);
    },
    dispose: (): void => {
      if (disposed) return;
      try {
        admission.release(); custody.cold?.owner.release(); restore.release(); disposed = true;
      } catch (error) {
        const failure = hasUnprovedSourceClosure(error) ? error : retainAuthoritySourceClosure([error], { database, admission, restore });
        admission.retainSourceClosure(failure); retainUnprovedSourceOwners(failure, { database, admission, restore }); throw failure;
      }
    },
  });
}

export function assertPendingLogoutPublication(
  publication: LogoutCustody["publication"], admission: RuntimeAdmission, input: LogoutOperation,
): void {
  if (publication?.admission !== admission || canonicalJsonStringify(publication.operation) !== canonicalJsonStringify(input)) throw new Error("profile-logout-native-publication-required");
}

export function publishPendingLogout(custody: Pick<LogoutCustody, "publication">, database: AuthorityDatabase, admission: RuntimeAdmission, operation: LogoutOperation): void {
  custody.publication = { admission, operation };
  try { admission.logout.commitPendingLogoutSettlement(operation, database); }
  finally { custody.publication = undefined; }
}

export function assertLogoutBatchPreimage(batch: NonNullable<LogoutCustody["batch"]>, path: string, fingerprint: () => string): void {
  const operation = batch.admission.logout.assertPendingLogoutSettlementDatabase(path), settlement = operation.settlement;
  const before = fingerprint();
  if (settlement === undefined || (before !== settlement.before && !(settlement.phase === "commit-intent" && before === settlement.after))) throw new Error("profile-logout-settlement-source-changed");
}

export function publishLogoutBatchPostimage(
  source: Readonly<{ custody: LogoutCustody; database: AuthorityDatabase; path: string }>,
  batch: NonNullable<LogoutCustody["batch"]>,
  fingerprint: () => string,
): void {
  const { admission } = batch, operation = admission.logout.assertPendingLogoutSettlementDatabase(source.path), settlement = operation.settlement;
  if (settlement === undefined) throw new Error("profile-logout-settlement-unprepared");
  const after = fingerprint();
  if (settlement.phase === "prepared") publishPendingLogout(source.custody, source.database, admission, LogoutOperationSchema.parse({ ...operation, settlement: { ...settlement, phase: "commit-intent", after } }));
  else if (settlement.phase !== "commit-intent" || settlement.after !== after) throw new Error("profile-logout-settlement-postimage-changed");
}
