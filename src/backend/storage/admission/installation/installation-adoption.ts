import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, readdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { ProfileRegistryDocumentSchema } from "../../../../models/profiles/profile.js";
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
import { StoppedRegistryV5Schema } from "../../stopped-login-formats.js";
import { profileRegistryWitness, stoppedPublicationSource } from "./profile-registry-evidence.js";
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
  const stage = join(control, `.flat-start-clean-${intent.operationId}.pepper`), machine = join(locator.stateRoot, "machine");
  noSymlinkAncestry(control, new Map());
  noSymlinkAncestry(machine, new Map());
  const prior = join(machine, "profile-pepper"), seal = join(machine, "authority-seal-key");
  const present = [stage, prior, seal].filter(path => lstatMaybe(path));
  const [path] = present;
  if (present.length !== 1 || !path || (intent.phase === "erasing" && path !== stage)
    || (intent.phase === "complete" && path === stage)) fail("flat-start-clean-pepper-changed");
  const pepper = readPrivateFile(path, { label: "lock", maxBytes: 32 });
  if (pepper?.bytes.length !== 32 || backupHash(pepper.bytes) !== intent.pepperDigest) fail("flat-start-clean-pepper-changed");
  return stage;
}

function registryPlan(directory: string, installationId: string, flat?: FlatStartCleanIntent) {
  const marker = join(directory, "profile-registry-version.json");
  const prior = flat !== undefined && !!lstatMaybe(marker)
    && z.strictObject({ schemaVersion: z.literal(10) }).safeParse(readStrict(marker, z.unknown())).success;
  const empty = { installationId, revision: 0, profiles: [], activeProfileId: null, sessionGeneration: 0 };
  const document = prior ? StoppedRegistryV5Schema.parse({ schemaVersion: 5, ...empty }) : ProfileRegistryDocumentSchema.parse({ schemaVersion: 6, ...empty });
  const entries: [string, unknown][] = [
    ["browser-roots.json", BrowserRootsSchema.parse({ schemaVersion: 3, installationId, revision: 0, nextHandle: 1, nextGeneration: 1, roots: [] })],
    ["profile-registry-version.json", { schemaVersion: prior ? 10 : 11 }],
    ["profiles.json", document],
  ];
  if (prior) entries.push(["profile-verifiers.json", { schemaVersion: 1, profiles: [] }]);
  return { entries, document, key: prior ? "profile-pepper" : "authority-seal-key" };
}

function assertRegistryPrefix(directory: string, witness: string, names: readonly string[], complete: boolean) {
  if (readdirSync(directory).some(name => !names.includes(name))) fail("profile-machine-initialization-membership-refused");
  const order = [...names.map(name => join(directory, name)), witness];
  const missing = order.findIndex(path => !lstatMaybe(path));
  if (missing >= 0 && (complete || order.slice(missing).some(path => lstatMaybe(path)))) fail("profile-machine-initialization-changed");
}

function admitMachineDirectory(directory: string, witness: string, stateRoot: string, flat: FlatStartCleanIntent | undefined): void {
  if (!lstatMaybe(directory)) {
    if (lstatMaybe(witness) || flat?.phase === "complete") fail("profile-machine-initialization-changed");
    createPrivateDirectory(directory, { mode: 0o700 });
    fsyncPath(stateRoot);
  }
  privateDirectory(directory);
}

function publishExact(path: string, value: unknown): void {
  if (!lstatMaybe(path)) atomicJson(path, value);
  if (canonicalJsonStringify(readStrict(path, z.unknown())) !== canonicalJsonStringify(value)) fail("profile-machine-initialization-changed");
}

function installMachinePepper(control: string, pepperPath: string, stage: string | undefined, flat: FlatStartCleanIntent | undefined): void {
  if (!lstatMaybe(pepperPath)) {
    if (stage) {
      renameSync(stage, pepperPath);
      fsyncPath(control);
    } else writeFileSync(pepperPath, randomBytes(32), { mode: 0o600, flag: "wx" });
  }
  const pepper = readPrivateFile(pepperPath, { label: "lock", maxBytes: 32 });
  if (pepper?.bytes.length !== 32 || (flat && backupHash(pepper.bytes) !== flat.pepperDigest)) fail("profile-machine-pepper-invalid");
}

export function initializeMachineRegistry(control: string, locator: InstallationLocator, flat?: FlatStartCleanIntent) {
  const directory = join(locator.stateRoot, "machine"), witness = join(control, "profile-registry.json");
  admitMachineDirectory(directory, witness, locator.stateRoot, flat);
  const { entries, document, key } = registryPlan(directory, locator.installationId, flat);
  assertRegistryPrefix(directory, witness, [...entries.map(([name]) => name), key], flat?.phase === "complete");
  const stage = flat && flatStartCleanPepper(control, locator, flat);
  for (const [name, value] of entries) publishExact(join(directory, name), value);
  const pepperPath = join(directory, key);
  installMachinePepper(control, pepperPath, stage, flat);
  fsyncPath(pepperPath); fsyncPath(directory);
  const expected = profileRegistryWitness(locator.installationId, join(directory, "profiles.json"), document);
  publishExact(witness, expected);
  if (document.schemaVersion === 6) return document;
  const observed = stoppedPublicationSource(control, locator);
  if (canonicalJsonStringify(observed.document) !== canonicalJsonStringify(document)
    || canonicalJsonStringify(observed.witness) !== canonicalJsonStringify(expected)) fail("profile-machine-initialization-changed");
  return observed.document;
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
