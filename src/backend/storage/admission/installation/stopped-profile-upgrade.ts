import { createHash } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import { logoutContinuationRow, LogoutOperationSchema, ProfileOperationSchema, type ProfileRegistryDocument, type SignUpOperationSchema } from "../../../../models/profiles/profile.js";
import { credentialHeadStateOf } from "../../../../rules/storage/credential-head.js";
import { canonicalJsonStringify } from "../../../../rules/validation/canonical-json.js";
import { CanonicalCredentialHeadSchema, CanonicalCredentialOperationSchema } from "../../configuration/canonical-credential-store.js";
import { credentialKeyCustody } from "../../configuration/credential-key-custody.js";
import { fileIdentityObservation, readPrivateFile } from "../../configuration/credential-safe-file.js";
import { fileStatus, privateFileNumber } from "../../file-identity.js";
import { assertMaintenanceCustodyAvailable } from "../../maintenance/custody-availability.js";
import { AuthorityDatabase } from "../../sqlite/authority-database.js";
import type { StartupLogoutConversion } from "../../sqlite/authority-upgrades.js";
import { lstatMaybe } from "../process-root.js";
import { atomicJson, fail, privateDirectory, readProfileEvidence, readStrict } from "./control-files.js";
import type { InstallationMode, InstallationMutation } from "./installation-types.js";
import type { InstallationLocator } from "./locator-records.js";
import { ProfileContinuitySchema, StoppedOperationV5Schema } from "./profile-control-formats.js";
import { matchesProfileRegistryContinuity, readProfilePublicationSource, ProfilePublicationSchema, profileOperationInventory, readProfileOperations } from "./profile-registry-evidence.js";
import { assertNativeLogoutSource, profileObservation } from "./registry-file-witness.js";
import { prepareProfileRegistryPublication } from "./registry-publication.js";

type UpgradeLease = Parameters<typeof AuthorityDatabase.stopped.consumeStartupLogoutConversion>[1];
type UpgradePurpose = "manual" | "startup" | "layout";
type UpgradePorts = Readonly<{
  control: string;
  resolvedLocator: InstallationLocator;
  mode: InstallationMode;
  assertHeld(): void;
  locatorCurrent(): boolean;
  readStartupRegistry(): ProfileRegistryDocument | undefined;
  readRegistry(recoverPublication: false): ProfileRegistryDocument;
  mutate: InstallationMutation;
}>;

function assertUpgradeCredentialHead(locator: InstallationLocator, id: string, key: string, signup: z.infer<typeof SignUpOperationSchema> | undefined): void {
  const headFile = readPrivateFile(key, { label: "lock", maxBytes: 25 * 1024 * 1024 });
  if (headFile === undefined) {
    if (signup?.credentials.phase !== "planned") fail("profile-stopped-upgrade-key-required");
  } else {
    const head = CanonicalCredentialHeadSchema.parse(JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(headFile.bytes)));
    if (head.installationId !== locator.installationId || head.profileId !== id) fail("profile-stopped-upgrade-key-required");
    if (credentialHeadStateOf(head, "unread") === "active") {
      if (head.key.installationId !== head.installationId || head.key.profileId !== head.profileId) fail("profile-stopped-upgrade-key-required");
      credentialKeyCustody.read(head.key);
    } else if (signup?.onboarding?.abort === undefined) fail("profile-stopped-upgrade-key-required");
  }
}

function readUpgradeCredentials(locator: InstallationLocator, id: string, signup: z.infer<typeof SignUpOperationSchema> | undefined) {
  const key = join(locator.stateRoot, "machine", "credential-keys", `${id}.json`);
  assertUpgradeCredentialHead(locator, id, key, signup);
  const pending = join(locator.stateRoot, "machine", "credential-operations", `${id}.json`);
  const credentialOperation = readPrivateFile(pending, { label: "lock", maxBytes: 100 * 1024 * 1024 });
  if (credentialOperation !== undefined) {
    if (signup === undefined) fail("profile-stopped-upgrade-credential-operation-pending");
    const operation = CanonicalCredentialOperationSchema.parse(JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(credentialOperation.bytes)));
    if (operation.installationId !== locator.installationId || operation.profileId !== id
      || operation.operationId !== (operation.kind === "create" ? signup.credentials.operationId : signup.onboarding?.abort?.operationId)) fail("profile-stopped-upgrade-credential-operation-pending");
  }
  return { key, pending, credentialOperation };
}

function readProfileUpgradeAuthority({ control, resolvedLocator: locator, assertHeld, locatorCurrent, readRegistry }: UpgradePorts,
  id: string, purpose: UpgradePurpose): string {
  assertHeld();
  if (!locatorCurrent()) fail("profile-stopped-upgrade-locator-changed");
  const before = profileObservation(control, locator);
  const document = readRegistry(false);
  const row = document.profiles.find(entry => entry.profileId === id);
  const signups = purpose !== "manual" ? profileOperationInventory(locator.stateRoot).map(entry =>
    readProfileEvidence(join(locator.stateRoot, "machine", "operations", `${entry.operationId}.json`), ProfileOperationSchema))
    .filter((operation): operation is z.infer<typeof SignUpOperationSchema> => operation.kind === "sign-up" && operation.profileId === id) : [];
  const signup = signups[0];
  if (purpose === "manual" ? row?.lifecycle !== "ready" || row.credentialState !== "saved"
    : signups.length > 1 || row === undefined && signup === undefined || row !== undefined && row.credentialState !== "saved" && signup === undefined) fail("profile-stopped-upgrade-ready-required");
  const { key, pending, credentialOperation } = readUpgradeCredentials(locator, id, signup);
  const files = [key, join(locator.stateRoot, "profiles", id, "credentials", "protected.json"),
    join(locator.stateRoot, "profiles", id, "credentials", "chatgpt-account.json"), join(locator.stateRoot, "machine", "duo-credentials", `${id}.json`), ...(purpose !== "manual" ? [pending] : [])].map(path => {
      const file = path === pending ? credentialOperation : readPrivateFile(path, { label: "protected.json", maxBytes: 25 * 1024 * 1024 });
      if (file === undefined) {
        if (path !== pending && signup?.credentials.phase !== "planned" && signup?.onboarding?.abort === undefined) fail("profile-stopped-upgrade-evidence-required");
        return { path, state: "absent" };
      }
      return { path, identity: fileIdentityObservation(file.identity), digest: createHash("sha256").update(file.bytes).digest("hex") };
    });
  if (profileObservation(control, locator) !== before || lstatMaybe(join(control, "profile-publication.json"))) fail("profile-stopped-upgrade-observation-changed");
  assertHeld();
  const directories = [control, join(locator.stateRoot, "machine"), join(locator.stateRoot, "machine", "credential-keys"),
    join(locator.stateRoot, "machine", "credential-operations"), join(locator.stateRoot, "machine", "operations")].map(path => {
      privateDirectory(path);
      const info = fileStatus(path);
      return { path, ...fileIdentityObservation({ device: info.dev, inode: info.ino }, { preserveSafeNumbers: true }), mode: privateFileNumber(info.mode), owner: privateFileNumber(info.uid) };
    });
  return canonicalJsonStringify({ document, observation: before, files, directories });
}


function startupIds(stateRoot: string, document: ProfileRegistryDocument,
  pending: readonly (z.infer<typeof ProfileOperationSchema> | z.infer<typeof StoppedOperationV5Schema>)[]) {
  return [...new Set([...document.profiles.map(row => row.profileId), ...pending.filter(operation => operation.kind === "sign-up"
    && (operation.credentials.phase !== "planned" || lstatMaybe(join(stateRoot, "profiles", operation.profileId, "state.db")) !== undefined
      || lstatMaybe(join(stateRoot, "machine", "credential-keys", `${operation.profileId}.json`)) !== undefined)).map(operation => operation.profileId)])];
}

type LayoutRegistryRead = Readonly<{
  readMachineRegistry(control: string, locator: InstallationLocator, recover: false): ProfileRegistryDocument;
  matchesLayoutDeletion(control: string, locator: InstallationLocator, document: ProfileRegistryDocument): boolean;
}>;

function readLaterRegistry(reads: LayoutRegistryRead, control: string, locator: InstallationLocator) {
  const path = join(control, "profile-publication.json");
  const intent = lstatMaybe(path) && readProfileEvidence(path, ProfilePublicationSchema);
  if (intent && intent.kind !== "profile") return reads.readMachineRegistry(control, locator, false);
  const source = readProfilePublicationSource(control, locator);
  if (!intent && matchesProfileRegistryContinuity(locator, source)) return source.document;
  if (reads.matchesLayoutDeletion(control, locator, source.document)) return source.document;
  if (!intent) fail("fixed-layout-registry-changed");
  prepareProfileRegistryPublication({ control, resolvedLocator: locator, ...source, intent });
  return source.document;
}

type LayoutPlans = readonly { profileId: string; logout?: z.infer<typeof LogoutOperationSchema> | undefined }[];

export function movingProfileIds(stateRoot: string, control: string, installationId: string, plans: LayoutPlans | LayoutRegistryRead) {
  const locator: InstallationLocator = { schemaVersion: 3, generation: 0, installationId, stateRoot, artifactRoot: join(stateRoot, "artifacts") };
  if ("readMachineRegistry" in plans) return startupIds(stateRoot, readLaterRegistry(plans, control, locator), readProfileOperations(stateRoot, ProfileOperationSchema));
  const registry = readProfilePublicationSource(control, locator);
  if (lstatMaybe(join(control, "profile-publication.json")) || !matchesProfileRegistryContinuity(locator, registry)) fail("fixed-layout-registry-changed");
  const operations = readProfileOperations(stateRoot, ProfileOperationSchema);
  const logouts = operations.filter(row => row.kind === "logout" && row.phase !== "complete");
  if (logouts.length !== plans.filter(plan => plan.logout).length) fail("fixed-layout-logout-changed");
  for (const plan of plans) {
    const pending = logouts.filter(row => row.profileId === plan.profileId);
    if (canonicalJsonStringify(pending) !== canonicalJsonStringify(plan.logout ? [plan.logout] : [])) fail("fixed-layout-logout-changed");
    if (!plan.logout) continue;
    if (!logoutContinuationRow(registry.document, plan.logout)) fail("fixed-layout-logout-session-changed");
    assertNativeLogoutSource(locator, plan.logout);
  }
  return startupIds(stateRoot, registry.document, operations);
}

export function createStoppedProfileUpgrade(ports: UpgradePorts) {
  const { control, resolvedLocator: locator, mode, assertHeld, readRegistry, mutate } = ports;
  return {
    readStartupProfileIds() {
      if (mode !== "exclusive") fail("profile-stopped-upgrade-exclusive-required");
      assertHeld();
      const prior = ports.readStartupRegistry();
      const document = prior ?? readRegistry(false);
      const pending = prior ? readProfileOperations(locator.stateRoot, StoppedOperationV5Schema)
        : readProfileOperations(locator.stateRoot, ProfileOperationSchema);
      return startupIds(locator.stateRoot, document, pending);
    },
    captureStoppedProfileUpgrade(this: UpgradeLease, profileId: string, purpose: UpgradePurpose) {
      if (mode !== "exclusive") fail("profile-stopped-upgrade-exclusive-required");
      const id = z.uuid().parse(profileId);
      assertHeld();
      const read = () => readProfileUpgradeAuthority(ports, id, purpose);
      const logout = purpose !== "manual" ? profileOperationInventory(locator.stateRoot).map(entry =>
        readProfileEvidence(join(locator.stateRoot, "machine", "operations", `${entry.operationId}.json`), ProfileOperationSchema))
        .find((operation): operation is z.infer<typeof LogoutOperationSchema> => operation.kind === "logout" && operation.profileId === id && operation.phase !== "complete") : undefined;
      if (purpose === "startup" && logout?.settlement !== undefined) assertMaintenanceCustodyAvailable("schema-upgrade");
      let original = read();
      const guard = () => {
        if (read() !== original) fail("profile-stopped-upgrade-authority-changed");
      };
      return Object.freeze({ assertHeld: guard, ...(logout === undefined ? {} : { logout }), settleLogout: (conversion: StartupLogoutConversion) => {
        if (purpose !== "startup" || logout === undefined) fail("profile-startup-logout-required");
        mutate(held => {
          guard(); held.assertHeld();
          const { expected, next } = AuthorityDatabase.stopped.consumeStartupLogoutConversion(conversion, this);
          if (canonicalJsonStringify(expected) !== canonicalJsonStringify(logout)
            || canonicalJsonStringify(readProfileEvidence(join(locator.stateRoot, "machine", "operations", `${logout.operationId}.json`), LogoutOperationSchema)) !== canonicalJsonStringify(expected)) fail("profile-startup-logout-source-changed");
          const { settlement: _before, ...beforeIdentity } = logout, { settlement: _after, ...afterIdentity } = next;
          if (canonicalJsonStringify(beforeIdentity) !== canonicalJsonStringify(afterIdentity)) fail("profile-startup-logout-identity-changed");
          const document = readRegistry(false), prior = readStrict(join(control, "profile-registry.json"), ProfileContinuitySchema);
          const intent = ProfilePublicationSchema.parse({ kind: "profile", schemaVersion: 1, installationId: locator.installationId, prior, document,
            operation: { kind: "write", operation: LogoutOperationSchema.parse(next) } });
          if (intent.kind !== "profile" || Buffer.byteLength(JSON.stringify(intent)) > 1_048_576) fail("profile-startup-logout-publication-refused");
          atomicJson(join(control, "profile-publication.json"), intent);
          atomicJson(join(locator.stateRoot, "machine", "operations", `${next.operationId}.json`), next);
          prepareProfileRegistryPublication({ control, resolvedLocator: locator, path: join(locator.stateRoot, "machine", "profiles.json"), document, witness: prior, intent })();
          original = read();
        });
      } });
    },
  };
}
