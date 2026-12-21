import { readdirSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { ProfileRegistryDocumentSchema, type ProfileRegistryDocument } from "../../../../models/profiles/profile.js";
import { CredentialMaintenanceHold } from "../../configuration/canonical-credential-store.js";
import { canonicalJsonStringify } from "../../../../rules/validation/canonical-json.js";
import { readPrivateFile } from "../../configuration/credential-safe-file.js";
import { assertNoSymlinkComponents, lstatMaybe } from "../process-root.js";
import type { RuntimeLocator } from "../installation.js";

export type Recovery = Readonly<{
  restoreOperationId: string | undefined;
  assertStopped: () => void;
  settle: (locator: RuntimeLocator) => void;
}>;

type RecoveryPorts = Readonly<{
  privateDirectory: (path: string) => void;
  fail: (reason: string) => never;
  hasLocalAdmission: (control: string) => boolean;
  assertLoginUpgradeCustody: (control: string) => void;
  checkPriorRestore: (control: string, locator: RuntimeLocator, operationId: string) => void;
  hasRegisteredProfiles: (control: string, locator: RuntimeLocator) => boolean;
  readStrict: <T>(path: string, schema: z.ZodType<T>) => T;
  readProfileEvidence: <T>(path: string, schema: z.ZodType<T>) => T;
}>;

function recoverLoginControl(paths: ProfileControlPaths, recovery: Recovery, stopped: boolean, ports: RecoveryPorts) {
  const { fail, hasLocalAdmission, assertLoginUpgradeCustody, checkPriorRestore, hasRegisteredProfiles } = ports;
  const { control, machine, resolvedLocator: locator } = paths;
  const exists = (name: string) => !!lstatMaybe(join(control, name));
  const pending = ["journal.json", "account-deletion.json", "profile-publication.json"].filter(exists);
  if (pending.length === 0) return false;
  assertRecoveryPaths(paths, pending.length, exists, ports);
  if (stopped && recovery.restoreOperationId === undefined && pending[0] === "profile-publication.json"
    && (exists("login-removal.json") || hasRegisteredProfiles(control, locator))) return false;
  assertRecoveryKey(machine, exists, () => hasLocalAdmission(control), fail);
  if (recovery.restoreOperationId !== undefined) {
    checkPriorRestore(control, locator, recovery.restoreOperationId);
    return true;
  }
  if (!stopped || pending[0] === "journal.json") fail("profile-login-upgrade-restore-recovery-required");
  assertLoginUpgradeCustody(control);
  recovery.assertStopped();
  recovery.settle(locator);
  return false;
}

function assertRecoveryPaths({ control, machine }: ProfileControlPaths, pending: number, exists: (name: string) => boolean,
  { privateDirectory, fail }: RecoveryPorts): void {
  assertNoSymlinkComponents(control);
  privateDirectory(control);
  assertNoSymlinkComponents(machine);
  privateDirectory(machine);
  if (pending !== 1 || ["device-recertification.json", "profile-control-upgrade.json",
    "browser-root-upgrade.json", "restore-control-upgrade.json", "registry-initials-upgrade.json", "security-key-only-upgrade.json"].some(exists)) {
    fail("profile-login-upgrade-conflicting-journals");
  }
}

function assertRecoveryKey(machine: string, exists: (name: string) => boolean, admissionBusy: () => boolean,
  fail: RecoveryPorts["fail"]): void {
  if (exists("login-removal.json") || exists(".login-removal.stage")) fail("profile-login-upgrade-conflicting-journals");
  if (admissionBusy()) fail("profile-login-upgrade-admission-busy");
  if (lstatMaybe(join(machine, "authority-seal-key")) || readPrivateFile(join(machine, "profile-pepper"), { label: "lock", maxBytes: 32 })?.bytes.length !== 32) {
    fail("profile-login-upgrade-key-ambiguous");
  }
}

export function checkLoginStage(control: string, machine: string, { fail, readStrict }: RecoveryPorts) {
  if (lstatMaybe(join(control, ".login-removal.stage"))) {
    if (["flat-start-clean.json", "login-removal.json", "journal.json", "account-deletion.json",
      "device-recertification.json", "profile-control-upgrade.json", "browser-root-upgrade.json", "restore-control-upgrade.json",
      "registry-initials-upgrade.json", "security-key-only-upgrade.json"].some(name => lstatMaybe(join(control, name)))) {
      fail("profile-login-upgrade-conflicting-journals");
    }
    assertNoSymlinkComponents(machine);
    readStrict(join(machine, "profile-registry-version.json"), z.strictObject({ schemaVersion: z.literal(10) }));
  }
}

export function recoverCheckedLoginControl(paths: ProfileControlPaths, recovery: Recovery, stopped: boolean, ports: RecoveryPorts): boolean {
  try { return recoverLoginControl(paths, recovery, stopped, ports); }
  catch (cause) {
    if (cause instanceof SyntaxError || cause instanceof z.ZodError) ports.fail("profile-login-upgrade-evidence-invalid");
    throw cause;
  }
}

export type ProfileControlPaths = Readonly<{ control: string; machine: string; resolvedLocator: RuntimeLocator }>;

export function assertInspectionLoginFiles(machine: string, fail: RecoveryPorts["fail"]): void {
  if (["profile-pepper", "profile-verifiers.json"].some(name => lstatMaybe(join(machine, name)))) fail("profile-login-upgrade-obsolete-files");
  if (readPrivateFile(join(machine, "authority-seal-key"), { label: "lock", maxBytes: 32 })?.bytes.length !== 32) fail("profile-authority-seal-key-invalid");
}

export function assertProfileOperationFormats(machine: string, { fail, privateDirectory }: RecoveryPorts): void {
  const operationDirectory = join(machine, "operations");
  if (lstatMaybe(operationDirectory) !== undefined) {
    assertNoSymlinkComponents(operationDirectory); privateDirectory(operationDirectory);
    for (const name of readdirSync(operationDirectory)) {
      if (!/^[0-9a-f-]{36}\.json$/u.test(name)) fail("profile-operation-identity-mismatch");
      const file = readPrivateFile(join(operationDirectory, name), { label: "lock", maxBytes: 1_048_576 });
      if (file === undefined) return fail("profile-operation-identity-mismatch");
      const version = z.looseObject({ schemaVersion: z.number().int(), kind: z.string(), phase: z.string().optional() })
        .refine(value => value.kind === "duo-reenrol" || value.phase !== undefined, "profile-operation-phase-required").parse(JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(file.bytes)));
      if (version.kind === "logout" && version.schemaVersion !== 3) throw new CredentialMaintenanceHold("CREDENTIAL_CONVERSION_UNSUPPORTED", {
        cause: new Error(version.phase === "complete" ? "profile-control-upgrade-legacy-logout-completion-unproved" : "profile-control-upgrade-legacy-logout-epoch-unproved") });
    }
  }
}

export function assertPriorRestoreInvalidation(invalidation: Readonly<{ continuity: unknown; document: unknown }>,
  prior: Readonly<{ revision: number; sessionGeneration: number }>, continuity: unknown, evidence: Readonly<{ stagedPath: string; fail(reason: string): never }>): void {
  if (canonicalJsonStringify(invalidation.continuity) !== canonicalJsonStringify(continuity)
    || canonicalJsonStringify(invalidation.document) !== canonicalJsonStringify({ ...prior, revision: prior.revision + 1, sessionGeneration: prior.sessionGeneration + 1 })
    || lstatMaybe(evidence.stagedPath)) evidence.fail("profile-restore-invalidation-uncertain");
}


type CurrentFormatChecks = Pick<RecoveryPorts, "fail" | "readProfileEvidence"> & Readonly<{
  witnessSchema: z.ZodType<{ installationId: string }>;
  profileRegistryWitness: (installationId: string, path: string, document: ProfileRegistryDocument) => unknown;
  assertPublication: (control: string, locator: RuntimeLocator, value: unknown) => void;
  assertJournal: (value: unknown) => void;
}>;

export function assertCurrentProfileFormats({ control, machine, resolvedLocator: locator }: ProfileControlPaths,
  { fail, readProfileEvidence, witnessSchema, profileRegistryWitness, assertPublication, assertJournal }: CurrentFormatChecks): void {
  const document = readProfileEvidence(join(machine, "profiles.json"), ProfileRegistryDocumentSchema);
  const continuity = readProfileEvidence(join(control, "profile-registry.json"), witnessSchema);
  if (document.installationId !== locator.installationId || continuity.installationId !== locator.installationId) fail("profile-registry-installation-mismatch");
  if (lstatMaybe(join(control, "profile-publication.json"))) {
    assertPublication(control, locator, readPendingControl(join(control, "profile-publication.json"), fail));
  }
  if (lstatMaybe(join(control, "journal.json"))) assertJournal(readPendingControl(join(control, "journal.json"), fail));
  if (!lstatMaybe(join(control, "profile-publication.json")) && !lstatMaybe(join(control, "journal.json")) && !lstatMaybe(join(control, "account-deletion.json"))
    && canonicalJsonStringify(profileRegistryWitness(locator.installationId, join(machine, "profiles.json"), document)) !== canonicalJsonStringify(continuity)) fail("profile-registry-continuity-mismatch");
}

function readPendingControl(path: string, fail: RecoveryPorts["fail"]): unknown {
  const file = readPrivateFile(path, { label: "lock", maxBytes: 1_048_576 });
  if (file === undefined) return fail("profile-control-upgrade-pending-conversion-unsupported");
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(file.bytes));
}
