import { readdirSync } from "node:fs";
import { join } from "node:path";
import { canonicalJsonStringify } from "../../../../rules/validation/canonical-json.js";
import { noSymlinkAncestry, type DirectoryIdentity } from "../../configuration/credential-safe-file.js";
import { readFixedLayoutIntent } from "../../maintenance/fixed-layout.js";
import { fixedLayoutUnfinished } from "../../maintenance/fixed-layout-plan.js";
import { assertLocatorRootOwnership, CONTROL, equalLocator, readLocator } from "../installation-locator.js";
import type { ExclusiveInstallationLease, RuntimeLocator } from "../installation.js";
import type { OfflineMaintenanceOperation, RuntimeLifetimeLock } from "../lifetime-lock.js";
import { lstatMaybe } from "../process-root.js";
import type { StoppedLoginPlan } from "../stopped-login-plan.js";
import { createAuthorityRestore, isPredecessorRestoreFormat } from "./authority-restore-lease.js";
import { BROWSER_ROOTS_STAGE, controlUpgradeFile, fail } from "./control-files.js";
import { assertRestoreHeld, issueInstallationLease, openLeaseCustody } from "./lease-custody.js";
import { matchesProfileRegistryContinuity, stoppedOperations, stoppedPublicationSource } from "./profile-registry-evidence.js";

export type PredecessorRestoreClaim = Readonly<{
  workspace: string; lifetime: RuntimeLifetimeLock; restore: OfflineMaintenanceOperation; plan: StoppedLoginPlan;
}>;

type PredecessorRestoreLease = Pick<ExclusiveInstallationLease, "assertHeld" | "assertOfflineMaintenance" | "offlineMaintenanceOperation" |
  "assertFixedProcessLockRoot" | "readInstallationContext" | "retainSourceClosure" | "release" | "readStartupProfileIds" |
  "captureProfileRestore" | "assertProfileRestoreHeld" | "readAuthorityRestore" | "beginAuthorityRestore" | "settleAuthorityRestore"> & Readonly<{
  locator: RuntimeLocator; lifetime: RuntimeLifetimeLock; mode: "exclusive"; assertBeforeJournal(): void; generation: number;
}>;

function stoppedSource(control: string, locator: StoppedLoginPlan["locator"]) {
  const source = stoppedPublicationSource(control, locator);
  if (!matchesProfileRegistryContinuity(locator, source)) fail("profile-restore-control-changed");
  if (stoppedOperations(locator.stateRoot).some(operation => operation.kind !== "logout" || operation.phase !== "complete")) {
    fail("profile-restore-operation-busy");
  }
  return source;
}

function predecessorSourceGuard({ workspace, lifetime, restore, plan }: PredecessorRestoreClaim): Readonly<{
  control: string; locator: RuntimeLocator; assertSource(): void; initial(): ReturnType<typeof stoppedSource>;
}> {
  const control = join(workspace, CONTROL), { locator } = plan, machine = join(locator.stateRoot, "machine");
  const pepper = join(machine, "profile-pepper"), ancestry = new Map<string, DirectoryIdentity>();
  const seal = canonicalJsonStringify(controlUpgradeFile(pepper, 32));
  const assertSource = () => {
    assertRestoreHeld(workspace, restore);
    lifetime.assertOfflineMaintenance(restore, workspace);
    assertLocatorRootOwnership(workspace, locator, { control, mismatch: "profile-restore-control-changed" });
    if (fixedLayoutUnfinished(readFixedLayoutIntent(workspace)?.phase ?? "absent")) fail("profile-restore-operation-busy");
    if (!isPredecessorRestoreFormat(locator) || lstatMaybe(join(machine, "authority-seal-key"))
      || ![control, ...plan.roots].every(root => noSymlinkAncestry(root, ancestry))
      || canonicalJsonStringify(controlUpgradeFile(pepper, 32)) !== seal) fail("profile-restore-control-changed");
    const conflicts = ["profile-publication.json", "account-deletion.json", "device-recertification.json",
      "profile-control-upgrade.json", "browser-root-upgrade.json", "restore-control-upgrade.json", "registry-initials-upgrade.json",
      "security-key-only-upgrade.json", "login-removal.json", ".login-removal.stage", "flat-start-clean.json"];
    if (conflicts.some(name => lstatMaybe(join(control, name)))) fail("profile-login-upgrade-conflicting-journals");
  };
  const initial = () => {
    plan.assertCurrent();
    assertSource();
    if (!equalLocator(readLocator(control, workspace), locator)) fail("profile-restore-control-changed");
    if (readdirSync(machine).some(name => BROWSER_ROOTS_STAGE.test(name))) fail("profile-restore-operation-busy");
    return stoppedSource(control, locator);
  };
  return { control, locator, assertSource, initial };
}

export function openPredecessorRestore(claim: PredecessorRestoreClaim, initialize: () => void): PredecessorRestoreLease {
  const { workspace, lifetime, restore } = claim;
  const { control, locator, assertSource, initial } = predecessorSourceGuard(claim);
  const source = initial();
  restore.assertAvailable();
  initialize();
  assertSource();
  const assertHeld = () => {
    custody.assertHeld();
    assertSource();
  };
  const assertBeforeJournal = () => {
    assertHeld();
    if (lstatMaybe(join(control, "journal.json"))
      || canonicalJsonStringify(stoppedSource(control, locator).witness) !== canonicalJsonStringify(source.witness)) fail("profile-restore-control-changed");
  };
  const profileIds = Object.freeze(source.document.profiles.filter(row => row.lifecycle === "ready" && row.credentialState === "saved").map(row => row.profileId));
  const methods = createAuthorityRestore({ control, workspace, resolvedLocator: locator, assertHeld, assertBeforeJournal,
    assertRestoreHeld(operation) {
      custody.assertOfflineMaintenance(operation);
      custody.assertLocalRestoreHeld(operation);
    },
    mutate: callback => custody.mutate(callback, { before() {}, after() {} }),
    recoveryId: undefined, recovers: () => false,
    readRegistry: () => fail("profile-restore-current-registry-required"),
    publishInvalidatedRegistry: () => fail("profile-restore-current-registry-required") });
  const custody = openLeaseCustody({ control, workspace, lifetime, mode: "exclusive", options: { offlineOperation: restore } }, () => {
    initial();
    return locator;
  });
  return issueInstallationLease(Object.freeze({
    locator, lifetime, mode: "exclusive" as const, assertHeld, assertBeforeJournal,
    assertOfflineMaintenance: custody.assertOfflineMaintenance, offlineMaintenanceOperation: custody.offlineMaintenanceOperation,
    assertFixedProcessLockRoot: custody.assertFixedProcessLockRoot, readInstallationContext: custody.readInstallationContext,
    retainSourceClosure: custody.retainSourceClosure, release: custody.release,
    readStartupProfileIds: () => profileIds,
    generation: source.witness.generation,
    ...methods,
  }));
}
