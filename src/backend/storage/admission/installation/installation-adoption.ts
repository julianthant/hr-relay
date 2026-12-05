import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, readdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { ProfileRegistryDocumentSchema } from "../../../../models/profiles/profile.js";
import { isPreviewStateRoot } from "../../../app/config/runtime-isolation.js";
import { canonicalJsonStringify } from "../../../../rules/validation/canonical-json.js";
import { noSymlinkAncestry, readPrivateFile } from "../../configuration/credential-safe-file.js";
import { hash as backupHash } from "../../maintenance/existing-data-backup-files.js";
import type { FlatStartCleanIntent } from "../../maintenance/flat-start-clean.js";
import { createPrivateDirectory, fsyncPath, privatePathRejects } from "../../private-path.js";
import { BrowserRootsSchema } from "../../browser-root-contract.js";
import { assertNoSymlinkComponents, lstatMaybe } from "../process-root.js";
import { JournalSchema } from "./authority-restore-evidence.js";
import { atomicJson, fail, privateDirectory, readStrict } from "./control-files.js";
import type { InstallationMode } from "./installation-types.js";
import { InstallationSchema, LocatorSchema, RuntimeLocatorSchema, type InstallationLocator } from "./locator-records.js";
import { profileRegistryWitness } from "./profile-registry-evidence.js";
import { assertKnownDefaults, assertNoDefaultWitness, checkMarker, defaultEmpty, fixedLockRoot, installMarker, preflightPair, type RuntimePair } from "./root-ownership.js";

export type ExistingAuthorityEvidence = Readonly<{ kind: "verified-existing"; pair: RuntimePair; authorityGeneration: number; databaseIdentity: string }>;
export type AuthorityVerifier = (pair: RuntimePair) => ExistingAuthorityEvidence;
export type FreshInitializationWitness = Readonly<{ installationId: string; pair: RuntimePair; assertHeld(): void }>;
export type FreshInitializer = (witness: FreshInitializationWitness) => void;

type AdoptionOptions = Readonly<{
  defaultPair?: RuntimePair; verifyExisting?: AuthorityVerifier; initializeFresh?: FreshInitializer; machine?: true;
}>;

export function prepareInstallationControl(control: string, workspace: string, mode: InstallationMode, options?: AdoptionOptions): void {
  if (!existsSync(control)) {
    if (mode !== "exclusive" || !options?.defaultPair) fail("installation locator missing");
    assertKnownDefaults(workspace, options.defaultPair);
    preflightPair(options.defaultPair);
    assertNoDefaultWitness(options.defaultPair);
    if (defaultEmpty(options.defaultPair) && !options.machine && (!options.initializeFresh || !options.verifyExisting)) {
      fail("fresh authority requires initializer and verifier");
    }
    const parent = dirname(control);
    if (lstatMaybe(parent) === undefined) { createPrivateDirectory(parent, { mode: 0o700 }); fsyncPath(workspace); }
    privateDirectory(parent);
    createPrivateDirectory(control, { mode: 0o700 }); fsyncPath(parent);
  }
  privateDirectory(control);
}

export function flatStartCleanPepper(control: string, locator: InstallationLocator, intent: FlatStartCleanIntent) {
  const stage = join(control, `.flat-start-clean-${intent.operationId}.pepper`), target = join(locator.stateRoot, "machine", "profile-pepper");
  noSymlinkAncestry(dirname(stage), new Map()); noSymlinkAncestry(dirname(target), new Map());
  const prepared = readPrivateFile(stage, { label: "lock", maxBytes: 32 }), published = readPrivateFile(target, { label: "lock", maxBytes: 32 });
  const pepper = prepared ?? published;
  if (pepper?.bytes.length !== 32 || backupHash(pepper.bytes) !== intent.pepperDigest || prepared !== undefined && published !== undefined
    || intent.phase === "erasing" && prepared === undefined) fail("flat-start-clean-pepper-changed");
  return { stage, target };
}

export function initializeMachineRegistry(control: string, locator: InstallationLocator, flat?: FlatStartCleanIntent): void {
  const directory = join(locator.stateRoot, "machine");
  if (!lstatMaybe(directory)) { createPrivateDirectory(directory, { mode: 0o700 }); fsyncPath(locator.stateRoot); }
  privateDirectory(directory);
  const allowed = ["browser-roots.json", "profile-registry-version.json", "profiles.json", "profile-verifiers.json", "profile-pepper"];
  if (readdirSync(directory).some(name => !allowed.includes(name))) fail("profile-machine-initialization-membership-refused");
  const publish = (path: string, value: unknown) => {
    if (!lstatMaybe(path)) atomicJson(path, value);
    else if (canonicalJsonStringify(readStrict(path, z.unknown())) !== canonicalJsonStringify(value)) fail("profile-machine-initialization-changed");
  };
  const document = ProfileRegistryDocumentSchema.parse({ schemaVersion: 5, installationId: locator.installationId, revision: 0, profiles: [], activeProfileId: null, sessionGeneration: 0 });
  publish(join(directory, "browser-roots.json"), BrowserRootsSchema.parse({ schemaVersion: 3, installationId: locator.installationId, revision: 0, nextHandle: 1, nextGeneration: 1, roots: [] }));
  publish(join(directory, "profile-registry-version.json"), { schemaVersion: 10 });
  publish(join(directory, "profiles.json"), document);
  if (!isPreviewStateRoot(locator.stateRoot)) {
    publish(join(directory, "profile-verifiers.json"), { schemaVersion: 1, profiles: [] });
    initializeMachinePepper(control, locator, flat);
  }
  publish(join(control, "profile-registry.json"), profileRegistryWitness(locator.installationId, join(directory, "profiles.json"), document));
}

function initializeMachinePepper(control: string, locator: InstallationLocator, flat?: FlatStartCleanIntent): void {
  const directory = join(locator.stateRoot, "machine"), pepperPath = join(directory, "profile-pepper");
  if (flat !== undefined) {
    const { stage, target } = flatStartCleanPepper(control, locator, flat);
    if (!lstatMaybe(target)) { renameSync(stage, target); fsyncPath(control); fsyncPath(directory); }
  } else if (!lstatMaybe(pepperPath)) writeFileSync(pepperPath, randomBytes(32), { mode: 0o600, flag: "wx" });
  const pepper = readPrivateFile(pepperPath, { label: "lock", maxBytes: 32 });
  if (pepper?.bytes.length !== 32) fail("profile-machine-pepper-invalid");
  fsyncPath(pepperPath); fsyncPath(directory);
}

export function adoptInstallation(control: string, workspace: string, { defaultPair, verifyExisting: verifier,
  initializeFresh, machine }: AdoptionOptions & { defaultPair: RuntimePair }): InstallationLocator {
  const pair = Object.freeze({ stateRoot: defaultPair.stateRoot, artifactRoot: defaultPair.artifactRoot });
  assertKnownDefaults(workspace, pair);
  preflightPair(pair);
  assertAdoptionAvailable(control, pair);
  const fresh = defaultEmpty(pair);
  if (!fresh && machine) fail("profile-stopped-conversion-required");
  if (fresh && !machine && (!verifier || !initializeFresh)) fail("fresh authority requires initializer and verifier");
  if (!fresh) verifyExistingAuthority(pair, verifier);
  preflightPair(pair);
  assertNoDefaultWitness(pair);
  const installationId = randomUUID();
  atomicJson(join(control, "installation.json"), { schemaVersion: 1, installationId, workspace });
  atomicJson(join(control, "journal.json"), { schemaVersion: 1, phase: "adopting", installationId });
  installMarker(pair.stateRoot, { installationId, workspace, role: "state", generation: 0 });
  installMarker(pair.artifactRoot, { installationId, workspace, role: "artifact", generation: 0 });
  if (fresh && machine) {
    const processLockRoot = fixedLockRoot(workspace);
    assertNoSymlinkComponents(processLockRoot);
    createPrivateDirectory(processLockRoot, { mode: 0o700 });
    privateDirectory(processLockRoot);
    fsyncPath(dirname(processLockRoot));
    initializeMachineRegistry(control, { schemaVersion: 3, installationId, generation: 0, ...pair });
  }
  if (fresh && !machine) initializeLocalAuthority({ control, workspace, pair, installationId, initializeFresh: initializeFresh!, verifier: verifier! });
  const persisted = LocatorSchema.parse({ schemaVersion: 3, installationId, generation: 0 });
  const locator = RuntimeLocatorSchema.parse({ ...persisted, ...pair });
  atomicJson(join(control, "locator.json"), persisted);
  unlinkSync(join(control, "journal.json")); fsyncPath(control);
  return locator;
}

function assertAdoptionAvailable(control: string, pair: RuntimePair): void {
  if (existsSync(join(control, "installation.json")) || existsSync(join(control, "locator.json")) || existsSync(join(control, "journal.json"))) fail("incomplete adoption; offline recovery required");
  assertNoDefaultWitness(pair);
}

function verifyExistingAuthority(pair: RuntimePair, verifier: AuthorityVerifier | undefined): void {
  if (!verifier) fail("existing authority requires verifier");
  const evidence = verifier(Object.freeze({ ...pair }));
  if (evidence.kind !== "verified-existing" || evidence.pair.stateRoot !== pair.stateRoot || evidence.pair.artifactRoot !== pair.artifactRoot
    || !Number.isSafeInteger(evidence.authorityGeneration) || evidence.authorityGeneration < 0 || !evidence.databaseIdentity) fail("invalid authority evidence");
}

function initializeLocalAuthority({ control, workspace, pair, installationId, initializeFresh, verifier }: Readonly<{
  control: string; workspace: string; pair: RuntimePair; installationId: string;
  initializeFresh: FreshInitializer; verifier: AuthorityVerifier;
}>): void {
  let active = true;
  const witness: FreshInitializationWitness = Object.freeze({ installationId, pair,
    assertHeld() {
      if (!active) fail("fresh initialization capability expired");
      const pending = readStrict(join(control, "journal.json"), JournalSchema);
      if (pending.phase !== "adopting" || pending.installationId !== installationId) fail("fresh initialization journal changed");
      if (readStrict(join(control, "installation.json"), InstallationSchema).installationId !== installationId) {
        fail("fresh initialization installation changed");
      }
      if (lstatMaybe(join(control, "locator.json"))) fail("fresh initialization locator already published");
      checkMarker(pair.stateRoot, { installationId, workspace, role: "state", generation: 0 });
      checkMarker(pair.artifactRoot, { installationId, workspace, role: "artifact", generation: 0 });
    },
  });
  try {
    const completed: unknown = initializeFresh(witness);
    if (completed !== undefined) fail("fresh initializer must complete synchronously");
  }
  finally { active = false; }
  const database = lstatMaybe(join(pair.stateRoot, "state.db"));
  if (!database || !database.isFile() || database.isSymbolicLink() || database.nlink !== 1
    || privatePathRejects(join(pair.stateRoot, "state.db"), database, "group-write")) {
    fail("fresh authority database missing or unsafe");
  }
  const evidence = verifier(Object.freeze({ ...pair }));
  if (evidence.kind !== "verified-existing" || evidence.pair.stateRoot !== pair.stateRoot
    || evidence.pair.artifactRoot !== pair.artifactRoot || !Number.isSafeInteger(evidence.authorityGeneration)
    || evidence.authorityGeneration < 0 || !evidence.databaseIdentity) fail("invalid fresh authority evidence");
}
