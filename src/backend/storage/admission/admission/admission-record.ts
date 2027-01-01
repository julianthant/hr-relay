import { isAbsolute, relative } from "node:path";
import type { LogoutOperation, ProfileDatabaseBinding } from "../../../../models/profiles/profile.js";
import type { MaintenanceAuthoritySchemaVersion, OpenableAuthoritySchemaVersion } from "../../../../models/config/authority-schema-versions.js";
import type { captureStoppedCanonicalCredentialHead } from "../../configuration/canonical-credential-store.js";
import type { FixedLayoutProfileClaim } from "../../maintenance/fixed-layout.js";
import type { RuntimeAdmission } from "../admission.js";
import type { AuthorityRestoreInput, AuthorityRestoreVerifier, InstallationLease, ProfilePublicationRead, ProfileRestoreContext, RuntimeLocator,
  StoppedControlInspection, StoppedControlProfileInventory, requireStoppedControlProfileInventory } from "../installation.js";
import type { OfflineMaintenanceOperation } from "../lifetime-lock.js";

export type AdmissionAuthority = Readonly<{
  retainSourceClosure?(error: unknown): void;
  assertHeld(publication?: ProfilePublicationRead): void;
  captureRestoreContext?(credentials: ReturnType<typeof captureStoppedCanonicalCredentialHead>): ProfileRestoreContext;
  beginAuthorityRestore?(input: AuthorityRestoreInput, restore: OfflineMaintenanceOperation): void;
  settleAuthorityRestore?(input: AuthorityRestoreInput, verify: AuthorityRestoreVerifier, restore: OfflineMaintenanceOperation): void;
  readAuthorityRestore?(operationId: string): AuthorityRestoreInput;
  assertAuthorityRestoreCurrent?(input: AuthorityRestoreInput, restore: OfflineMaintenanceOperation): void;
  assertProfileRuntime?(publication?: ProfilePublicationRead): void;
  observeDashboardReadCustody?(path: string): (() => boolean) | undefined;
  assertPendingLogoutCustody?(operationId: string): void;
  readInstallationContext?(): Readonly<{ workspace: string; locator: RuntimeLocator }> | undefined;
  release(): void;
}>;

export type AdmissionScope = "profile-layout" | "profile-maintenance" | "flat-backup" | "profile-restore" | "installation" | "adoption-inspection" | "stopped-staged" | "stopped-projection" | "synthetic-stopped-staged"
  | "verified-copy" | "synthetic-verified-copy" | "synthetic"
  | "adoption-initialization" | "profile-initialization" | "profile-upgrade" | "profile-ready-upgrade" | "profile" | "profile-settlement" | "profile-pending-logout-inventory" | "stopped-control-inventory" | "stopped-incomplete-profile-inventory"
  | "read-lane" | "stopped-control-inspection";

export type ReadyProfileUpgrade = Readonly<{ purpose: "manual" | "startup" | "layout"; sourcePath: string; processLockRoot: string; sourceSchemaVersion: MaintenanceAuthoritySchemaVersion; copyPath?: string;
  capture: ReturnType<InstallationLease["captureStoppedProfileUpgrade"]>;
  qualification: { current: Readonly<{ kind: "inspection" }> | Readonly<{ kind: "qualified"; sourceFingerprint: string }> | Readonly<{ kind: "revoked" }> } }>;

type PendingLogoutSource = Readonly<{ owner: RuntimeAdmission; operation: string; copyPath?: string }>;
type FlatBackupSource = Readonly<{ sourcePath: string; processLockRoot: string }>;
type PredecessorRestoreProof = Readonly<{ generation: number; assertCurrent(): void; recordBrowserClosure(digest: string): void }>;

export interface AdmissionRecord {
  readonly authority: AdmissionAuthority;
  readonly stateRoot: string;
  readonly artifactRoot: string;
  readonly authorityDatabasePaths: ReadonlySet<string>;
  readonly locator?: RuntimeLocator;
  readonly scope: AdmissionScope;
  readonly mode: "shared" | "exclusive" | "synthetic";
  released: boolean;
  readonly sourceFailures: Set<unknown>;
  stoppedControlInventory: Readonly<{ claim: StoppedControlProfileInventory; source: ReturnType<typeof requireStoppedControlProfileInventory> }> | undefined;
  readonly predecessorBackup?: true;
  layoutClaim: FixedLayoutProfileClaim | undefined;
  readLaneCheckpoint: boolean;
  stoppedLogout: { operation: LogoutOperation; restore: OfflineMaintenanceOperation; witness: ReturnType<InstallationLease["capturePendingProfileLogout"]> } | undefined;
  readonly profileBinding: ProfileDatabaseBinding | undefined;
  readonly profileParent: RuntimeAdmission | undefined;
  readonly pendingLogout: PendingLogoutSource | undefined;
  automaticRestore: AuthorityRestoreInput | undefined;
  readonly predecessorRestore: PredecessorRestoreProof | undefined;
  repairSchemaVersion: OpenableAuthoritySchemaVersion | undefined;
  readonly readyUpgrade: ReadyProfileUpgrade | undefined;
  protectedSettingsUpgrade: { readonly kind: "inspection" } | { readonly kind: "backed"; readonly assertCurrent: () => Readonly<{ sourceFingerprint: string; backupSha256: string }> } | { readonly kind: "revoked" } | undefined;
  readonly flatBackup: FlatBackupSource | undefined;
}

export type IssueAdmissionInput = Readonly<{
  authority: AdmissionAuthority; stateRoot: string; artifactRoot: string; authorityDatabasePaths: readonly string[];
  scope: AdmissionScope; mode: AdmissionRecord["mode"]; locator?: RuntimeLocator; binding?: ProfileDatabaseBinding; profileParent?: RuntimeAdmission;
  inspection?: StoppedControlInspection;
  predecessorBackup?: true; pendingLogout?: PendingLogoutSource; readyUpgrade?: ReadyProfileUpgrade; flatBackup?: FlatBackupSource;
  predecessorRestore?: PredecessorRestoreProof;
}>;
export type IssueAdmission = (input: IssueAdmissionInput) => RuntimeAdmission;

const records = new WeakMap<RuntimeAdmission, AdmissionRecord>();

export function bindRecord(admission: RuntimeAdmission, record: AdmissionRecord): void {
  if (records.has(admission)) throw new Error("runtime-admission: record already bound");
  records.set(admission, record);
}

export function recordOf(admission: RuntimeAdmission): AdmissionRecord {
  const record = records.get(admission);
  if (record === undefined) throw new Error("runtime-admission: missing or released admission");
  return record;
}

export function within(parent: string, child: string): boolean {
  const part = relative(parent, child);
  return part === "" || (part !== ".." && !part.startsWith("../") && !part.startsWith("..\\") && !isAbsolute(part));
}

export const AuthorityBackupWriteName = /^(?:\.authority-[0-9a-f-]{36}\.(?:sqlite|manifest\.json)\.tmp|authority-g\d+-\d+-[0-9a-f-]{36}(?:\.shutdown)?\.sqlite(?:\.manifest\.json|\.(?:timeline|dashboard)\.db)?)$/u;
