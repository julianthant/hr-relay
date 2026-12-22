import { createHash } from "node:crypto";
import { lstatSync, readdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import type { z } from "zod";
import type { ProfileOperation, SignUpOperation } from "../../../models/profiles/profile.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { PROFILE_LOG_FILES } from "../events/log-mutations.js";
import { fileIdentityObservation } from "../file-identity.js";
import { FlatStartCleanIntentSchema, readFlatStartCleanSource } from "../maintenance/flat-start-clean.js";
import { privatePathRejects } from "../private-path.js";
import { requireRuntimeAdmission } from "./admission-identity.js";
import type { RuntimeAdmission } from "./admission.js";
import type { RuntimeLocator } from "./installation.js";
import { assertNoSymlinkComponents, lstatMaybe } from "./process-root.js";
import { assertPredecessorBackupSource } from "./profile-restore-custody.js";
import { assertConversionStoreWitness, bindConversionStoreWitness, StoreWitnessRefused } from "./stopped-store-witness.js";

export type LoginPersonBackup = Readonly<{ profileId: string; manifestName: string; manifestDigest: string; sourceIdentity: string }>;
export type VerifiedLoginPersonBackup = Readonly<{ backup: LoginPersonBackup; admission: RuntimeAdmission; assertSource(): void }>;
export type StoppedLoginPlan = Readonly<{
  locator: RuntimeLocator;
  roots: readonly string[];
  profileIds: readonly string[];
  backups: readonly LoginPersonBackup[] | undefined;
  assertCurrent(): void;
  backupDirectory(stateRoot: string): string;
  manifestDigest(path: string): string;
  publish(backups: readonly VerifiedLoginPersonBackup[]): void;
}>;

export class LoginAuthorityBackupRequiredError extends Error {
  constructor(readonly prepare: () => StoppedLoginPlan) {
    super("runtime-control: profile-login-upgrade-verified-authority-backup-required");
  }
}

export const loginControlDigest = (value: unknown) => createHash("sha256").update(canonicalJsonStringify(value)).digest("hex");

export const sameLoginEvidence = (left: unknown, right: unknown) => canonicalJsonStringify(left) === canonicalJsonStringify(right);

const flatDatabaseNames = ["state.db", "state.db-wal", "state.db-shm", "state.db-journal", ...PROFILE_LOG_FILES];
type PathChecks = Readonly<{ fail: (reason: string) => never }>;
type ErasedDraftChecks = PathChecks & Readonly<{ erasedDraftHead: (locator: RuntimeLocator, operation: SignUpOperation) => unknown }>;

function directoryIdentity(path: string, { fail }: PathChecks) {
  assertNoSymlinkComponents(path);
  const stat = lstatSync(path, { bigint: true });
  if (!stat.isDirectory() || privatePathRejects(path, stat, "directory-0700")) fail(`unsafe directory ${path}`);
  return fileIdentityObservation({ device: stat.dev, inode: stat.ino });
}

function draftMember(root: string, name: string, checks: PathChecks) {
  const path = join(root, name);
  if (name === "credentials" || name === "artifacts") {
    const identity = directoryIdentity(path, checks);
    if (readdirSync(path).length) checks.fail("profile-login-upgrade-draft-membership-changed");
    return [name, identity];
  }
  if (!flatDatabaseNames.includes(name)) checks.fail("profile-login-upgrade-draft-membership-changed");
  const stat = lstatSync(path, { bigint: true });
  if (!stat.isFile() || stat.nlink !== 1n || privatePathRejects(path, stat, "group-write")) checks.fail("profile-login-upgrade-draft-membership-changed");
  return [name, fileIdentityObservation({ device: stat.dev, inode: stat.ino }), String(stat.size), String(stat.ctimeNs), String(stat.mtimeNs)];
}

function settledDraftNamespace(machine: string, profileId: string, checks: PathChecks) {
  return ["credential-keys", "credential-operations", "duo-credentials"].map(name => {
    const directory = join(machine, name);
    const identity = directoryIdentity(directory, checks);
    const target = `${profileId}.json`;
    if (readdirSync(directory).some(entry => entry.includes(profileId) && !(name === "credential-keys" && entry === target))) {
      checks.fail("profile-login-upgrade-draft-credentials-pending");
    }
    return identity;
  });
}

function observeErasedLoginDraft(input: Readonly<{ control: string; locator: RuntimeLocator }>, operation: SignUpOperation, checks: ErasedDraftChecks) {
  const { locator, control } = input, { profileId } = operation;
  if (["flat-start-clean.json", "flat-start-clean-complete.json", "profile-publication.json", "browser-root-upgrade.json",
    "restore-control-upgrade.json", "registry-initials-upgrade.json", "security-key-only-upgrade.json"].some(name => lstatMaybe(join(control, name)))
    || flatDatabaseNames.some(name => lstatMaybe(join(locator.stateRoot, name)))) checks.fail("profile-login-upgrade-draft-authority-ambiguous");
  const profiles = join(locator.stateRoot, "profiles"), root = join(profiles, profileId);
  const identity = [directoryIdentity(profiles, checks), directoryIdentity(root, checks)];
  if (!sameLoginEvidence(readdirSync(profiles), [profileId])) checks.fail("profile-login-upgrade-draft-membership-changed");
  const backups = join(root, "backups");
  if (lstatMaybe(backups)) {
    directoryIdentity(backups, checks);
    if (readdirSync(backups).some(name => name !== "authority")) checks.fail("profile-login-upgrade-draft-membership-changed");
  }
  const names = readdirSync(root).filter(name => name !== "backups").sort();
  if (!["state.db", "credentials", "artifacts"].every(name => names.includes(name))) checks.fail("profile-login-upgrade-draft-source-missing");
  const credentialDirectories = settledDraftNamespace(join(locator.stateRoot, "machine"), profileId, checks);
  return loginControlDigest([identity, names.map(name => draftMember(root, name, checks)), credentialDirectories, checks.erasedDraftHead(locator, operation)]);
}

export function prepareLoginBackupOwners(input: Readonly<{ control: string; locator: RuntimeLocator }>,
  before: Readonly<{ document: { profiles: readonly { profileId: string }[]; activeProfileId: string | null }; operations: readonly ProfileOperation[]; publication?: unknown }>,
  custody: Readonly<{ rootIdentity: string; assertStopped: () => void }>, checks: ErasedDraftChecks) {
  const { rootIdentity, assertStopped } = custody;
  const binding = [input.locator, rootIdentity];
  const profileIds = before.document.profiles.map(row => row.profileId);
  if (profileIds.length) return { profileIds, locatorDigest: loginControlDigest(binding), held: assertStopped };
  const [operation] = before.operations;
  if (before.document.activeProfileId !== null || before.operations.length !== 1 || operation?.kind !== "sign-up"
    || operation.onboarding?.abort === undefined || before.publication !== undefined) {
    return checks.fail("profile-login-upgrade-verified-authority-backup-required");
  }
  const evidence = observeErasedLoginDraft(input, operation, checks);
  return { profileIds: [operation.profileId], locatorDigest: loginControlDigest([...binding, evidence]), held() {
    assertStopped();
    if (observeErasedLoginDraft(input, operation, checks) !== evidence) checks.fail("profile-login-upgrade-source-changed");
  } };
}

export function assertCompletedFlatBackup(paths: Readonly<{control: string; root: string}>, workspace: string,
  backup: Readonly<{operations: readonly unknown[]; document: {installationId: string}; sealFile: {digest: string}}>,
  { fail, privateDirectory, readStrict, backupRequired }: Readonly<{ fail: (reason: string) => never; privateDirectory: (path: string) => void; backupRequired: () => never;
    readStrict: <T>(path: string, schema: z.ZodType<T>) => T }>): void {
  const receipt = join(paths.control, "flat-start-clean-complete.json");
  const flatSourcePresent = () => flatDatabaseNames.some(name => lstatMaybe(join(paths.root, name)));
  if (!lstatMaybe(receipt)) {
    const profiles = join(paths.root, "profiles");
    if (lstatMaybe(profiles)) privateDirectory(profiles);
    if (backup.operations.length || flatSourcePresent()
      || lstatMaybe(profiles) && readdirSync(profiles).length) {
      backupRequired();
    }
    return;
  }
  if (backup.operations.length) fail("profile-login-upgrade-flat-backup-binding-changed");
  const completed = readStrict(receipt, FlatStartCleanIntentSchema);
  if (completed.phase !== "complete" || completed.result?.registryDigest !== loginControlDigest(backup.document)
    || completed.pepperDigest !== backup.sealFile.digest) fail("profile-login-upgrade-flat-backup-binding-changed");
  readFlatStartCleanSource(workspace, backup.document.installationId, completed);
  if (flatSourcePresent()) fail("profile-login-upgrade-flat-backup-binding-changed");
}


export function stoppedLoginBackupPaths(locator: RuntimeLocator,
  checks: PathChecks) {
  const { fail } = checks, directories = new Map<string, string>();
  const roots = [locator.stateRoot, locator.artifactRoot];
  return { roots,
    rootEvidence: () => JSON.stringify(roots.map(path => {
      const stat = lstatSync(path, { bigint: true });
      if (!stat.isDirectory() || realpathSync(path) !== path) fail("profile-login-upgrade-root-changed");
      return fileIdentityObservation({ device: stat.dev, inode: stat.ino });
    })),
    backupDirectory(stateRoot: string): string {
      const directory = join(stateRoot, "backups", "authority");
      assertNoSymlinkComponents(directory);
      for (const path of [stateRoot, join(stateRoot, "backups"), directory]) {
        const observed = lstatMaybe(path) && canonicalJsonStringify(directoryIdentity(path, checks));
        const prior = directories.get(path);
        if (prior !== undefined && observed !== prior) fail("profile-login-upgrade-backup-directory-changed");
        if (observed !== undefined) directories.set(path, observed);
      }
      return directory;
    },
  };
}

type LoginStore = Parameters<typeof assertConversionStoreWitness>[0];

export function readLoginStoreWitnesses(paths: Readonly<{ control: string; root: string }>,
  document: Readonly<{ installationId: string; profiles: readonly { profileId: string }[] }>, key: Buffer, allowInitial: boolean) {
  if (document.profiles.length && [paths.control, join(paths.root, "machine")].some(root =>
    readdirSync(root).some(name => name.startsWith(".stopped-store.") && name.endsWith(".tmp")))) throw new StoreWitnessRefused("transition");
  return document.profiles.map(({ profileId }) => {
    if (lstatMaybe(join(paths.control, `stopped-store-${profileId}.lock`))) throw new StoreWitnessRefused("transition");
    const store: LoginStore = { control: paths.control, stateRoot: paths.root, binding: { installationId: document.installationId, profileId } };
    return { store, witness: assertConversionStoreWitness(store, key, allowInitial) };
  });
}

export function loginStoreWitnessDigests(witnesses: ReturnType<typeof readLoginStoreWitnesses>) {
  return witnesses.map(({ witness }) => witness === null ? null : loginControlDigest(witness));
}

export function bindLoginStoreWitnesses(witnesses: ReturnType<typeof readLoginStoreWitnesses>,
  verified: readonly VerifiedLoginPersonBackup[], key: Buffer, assertCurrent: () => void) {
  return witnesses.map(({ store, witness }) => {
    const match = verified.find(({ backup }) => backup.profileId === store.binding.profileId);
    if (match === undefined) throw new Error("runtime-control: profile-login-upgrade-backup-membership-changed");
    const admission = requireRuntimeAdmission(match.admission);
    assertPredecessorBackupSource(admission, store.binding, join(store.stateRoot, "profiles", store.binding.profileId, "state.db"));
    const bound = bindConversionStoreWitness(store, key, witness, () => {
      requireRuntimeAdmission(admission);
      assertCurrent();
      match.assertSource();
    });
    return loginControlDigest(bound);
  });
}
