import { createHash } from "node:crypto";
import { unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import type { z } from "zod";
import { advanceProfileRegistryDocument, LogoutOperationSchema, type ProfileRegistryDocument } from "../../../../models/profiles/profile.js";
import { canonicalJsonStringify } from "../../../../rules/validation/canonical-json.js";
import { fileIdentityObservation, readPrivateFile } from "../../configuration/credential-safe-file.js";
import { fsyncPath } from "../../private-path.js";
import { AuthorityDatabase } from "../../sqlite/authority-database.js";
import { requireRuntimeAdmission } from "../admission-identity.js";
import type { RuntimeAdmission } from "../admission.js";
import { RuntimeLifetimeLock, type OfflineMaintenanceOperation, type WorkerRuntimeLifetimeLock } from "../lifetime-lock.js";
import { lstatMaybe } from "../process-root.js";
import { atomicJson, fail, readProfileEvidence, readStrict } from "./control-files.js";
import type { InstallationMutation } from "./installation-types.js";
import { assertIssuedInstallationLease } from "./lease-custody.js";
import { equalLocator, type InstallationLocator } from "./locator-records.js";
import { readProfilePublicationRegistry, type createMachineRegistry, type ProfilePublicationRead } from "./machine-registry.js";
import { ProfileContinuitySchema } from "./profile-control-formats.js";
import { ProfilePublicationSchema, profileRegistryWitness, readProfilePublicationSource } from "./profile-registry-evidence.js";
import { assertNativeLogoutSource, profileObservation } from "./registry-file-witness.js";
import { prepareProfileRegistryPublication } from "./registry-publication.js";
import { CONTROL } from "./root-ownership.js";

type LogoutLease = Parameters<RuntimeAdmission["logout"]["assertPendingLogoutCompletionOwner"]>[0];
type LogoutOperation = z.infer<typeof LogoutOperationSchema>;
type LocatorReader = (control: string, workspace: string) => InstallationLocator;
type LogoutMutation = Readonly<{ admission: RuntimeAdmission; input: LogoutOperation; restore: OfflineMaintenanceOperation; source: AuthorityDatabase }>;
type LogoutPorts = Readonly<{
  control: string;
  workspace: string;
  resolvedLocator: InstallationLocator;
  lifetime: RuntimeLifetimeLock | WorkerRuntimeLifetimeLock;
  assertHeld(): void;
  assertCurrentLocator(): void;
  readLocator: LocatorReader;
  readRegistry(recoverPublication: false): ProfileRegistryDocument;
  openProfilePublicationRead: ReturnType<typeof createMachineRegistry>["openProfilePublicationRead"];
  coldLogoutObservations: ReturnType<typeof observeColdLogoutLifetime>;
  mutate: InstallationMutation;
}>;

function assertStoppedLogoutMaintenance(lease: LogoutLease, operation: OfflineMaintenanceOperation, readLocator: LocatorReader): void {
  assertIssuedInstallationLease(lease);
  const lifetime = lease.lifetime, workspace = lease.readInstallationContext().workspace;
  if (!(lifetime instanceof RuntimeLifetimeLock)) fail("profile-logout-controller-required");
  lifetime.assertOfflineMaintenance(operation, workspace);
  if (!equalLocator(readLocator(join(workspace, CONTROL), workspace), lease.locator)) fail("profile-logout-locator-changed");
}

const startupLogoutObservations = new WeakMap<RuntimeLifetimeLock | WorkerRuntimeLifetimeLock, Map<string, string>>();

function logoutIdentity(operation: z.infer<typeof LogoutOperationSchema>): string {
  const { phase: _phase, settlement: _settlement, ...identity } = operation;
  return canonicalJsonStringify(identity);
}

export function observeColdLogoutLifetime(lifetime: RuntimeLifetimeLock | WorkerRuntimeLifetimeLock) {
  const observations = startupLogoutObservations.get(lifetime) ?? new Map<string, string>();
  startupLogoutObservations.set(lifetime, observations);
  return {
    record(locator: InstallationLocator, operation: LogoutOperation, assertStartupWorkspace: () => void): void {
      assertNativeLogoutSource(locator, operation);
      assertStartupWorkspace();
      observations.set(operation.operationId, logoutIdentity(operation));
    },
    matches(operation: LogoutOperation): boolean {
      return observations.get(operation.operationId) === logoutIdentity(operation);
    },
  };
}

type LogoutPublicationPaths = Readonly<{ control: string; resolvedLocator: InstallationLocator; publicationPath: string }>;

function replayCompletionPublication({ control, resolvedLocator: locator, publicationPath }: LogoutPublicationPaths, operationId: string, guard: () => void): void {
  const pending = readStrict(publicationPath, ProfilePublicationSchema);
  if (pending.kind !== "profile" || pending.operation !== undefined && (pending.operation.kind !== "delete" || pending.operation.operationId !== operationId)) fail("profile-logout-completion-publication-foreign");
  const current = readProfilePublicationSource(control, locator);
  guard(); prepareProfileRegistryPublication({ control, resolvedLocator: locator, ...current, intent: pending })();
}

function readCompletionDocument(paths: LogoutPublicationPaths & Readonly<{ operationPath: string }>,
  readRegistry: LogoutPorts["readRegistry"], operation: LogoutOperation, guard: () => void): ProfileRegistryDocument | undefined {
  const { operationPath, publicationPath } = paths;
  const document = readRegistry(false);
  const row = document.profiles.find(profile => profile.profileId === operation.profileId);
  if (document.activeProfileId !== null || document.sessionGeneration !== operation.sessionGeneration + 1
    || row === undefined || row.lifecycle !== "ready" && row.lifecycle !== "cancelling" || operation.settlement?.phase !== "done") fail("profile-logout-completion-epoch-changed");
  if (lstatMaybe(operationPath) === undefined) {
    if (row.lifecycle !== "ready" || lstatMaybe(publicationPath)) fail("profile-logout-completion-prefix-uncertain");
    return undefined;
  }
  if (canonicalJsonStringify(readProfileEvidence(operationPath, LogoutOperationSchema)) !== canonicalJsonStringify(operation)) fail("profile-logout-completion-operation-changed");
  if (lstatMaybe(publicationPath)) {
    replayCompletionPublication(paths, operation.operationId, guard);
    return readRegistry(false);
  }
  return document;
}

function publishReadyProfile({ control, resolvedLocator: locator, publicationPath }: LogoutPublicationPaths,
  document: ProfileRegistryDocument, operation: LogoutOperation, guard: () => void): ProfileRegistryDocument {
  if (document.profiles.find(profile => profile.profileId === operation.profileId)?.lifecycle !== "ready") {
    const next = advanceProfileRegistryDocument(document, { profiles: document.profiles.map(profile => profile.profileId === operation.profileId ? { ...profile, lifecycle: "ready" } : profile) });
    const prior = readStrict(join(control, "profile-registry.json"), ProfileContinuitySchema);
    const intent = ProfilePublicationSchema.parse({ kind: "profile", schemaVersion: 1, installationId: locator.installationId, prior, document: next });
    if (intent.kind !== "profile") fail("profile-logout-completion-publication-foreign");
    if (Buffer.byteLength(JSON.stringify(intent)) > 1_048_576) fail("profile-logout-settlement-evidence-too-large");
    guard(); atomicJson(publicationPath, intent);
    guard(); atomicJson(join(locator.stateRoot, "machine", "profiles.json"), next);
    guard(); atomicJson(join(control, "profile-registry.json"), profileRegistryWitness(locator.installationId, join(locator.stateRoot, "machine", "profiles.json"), next));
    guard(); unlinkSync(publicationPath); fsyncPath(control);
    return next;
  }
  return document;
}

function assertSettlementInputsUnchanged(before: NonNullable<LogoutOperation["settlement"]>, after: NonNullable<LogoutOperation["settlement"]>): void {
  const { phase: _beforePhase, after: beforeAfter, ...beforeInputs } = before;
  const { phase: _afterPhase, after: afterAfter, ...afterInputs } = after;
  if (canonicalJsonStringify(beforeInputs) !== canonicalJsonStringify(afterInputs)
    || beforeAfter !== undefined && beforeAfter !== afterAfter) fail("profile-logout-settlement-input-changed");
}

function assertSettlementTransition(path: string, expected: LogoutOperation, next: LogoutOperation): void {
  const { settlement: beforeSettlement, ...beforeIdentity } = expected, { settlement: afterSettlement, ...afterIdentity } = next;
  if (canonicalJsonStringify(readProfileEvidence(path, LogoutOperationSchema)) !== canonicalJsonStringify(expected)
    || canonicalJsonStringify(afterIdentity) !== canonicalJsonStringify(beforeIdentity)) fail("profile-logout-settlement-operation-changed");
  const beforePhase = expected.settlement?.phase, afterPhase = next.settlement?.phase;
  if (!(beforePhase === undefined && afterPhase === "prepared" || beforePhase === "prepared" && afterPhase === "commit-intent"
    || beforePhase === "commit-intent" && afterPhase === "done")) fail("profile-logout-settlement-transition-refused");
  if (beforeSettlement !== undefined && afterSettlement !== undefined) {
    assertSettlementInputsUnchanged(beforeSettlement, afterSettlement);
  }
}

class StoppedProfileLogout {
  constructor(readonly ports: LogoutPorts) {}

  completeStoppedLogout = (owner: LogoutLease, { admission, input, restore, source }: LogoutMutation): void => {
    const { control, resolvedLocator: locator, mutate, readLocator, readRegistry } = this.ports;
    mutate(() => {
      assertStoppedLogoutMaintenance(owner, restore, readLocator);
      const operation = LogoutOperationSchema.parse(input);
      admission.logout.assertPendingLogoutCompletionOwner(owner, operation, restore);
      if (!(source instanceof AuthorityDatabase)) fail("profile-logout-native-completion-required");
      const operationPath = join(locator.stateRoot, "machine", "operations", `${operation.operationId}.json`), publicationPath = join(control, "profile-publication.json");
      let removed = lstatMaybe(operationPath) === undefined;
      const guard = () => {
        assertStoppedLogoutMaintenance(owner, restore, readLocator); source.logout.assertPendingLogoutCompletion(admission, operation);
        if (removed ? lstatMaybe(operationPath) !== undefined : canonicalJsonStringify(readProfileEvidence(operationPath, LogoutOperationSchema)) !== canonicalJsonStringify(operation)) fail("profile-logout-completion-operation-changed");
      };
      guard();
      const document = readCompletionDocument({ control, resolvedLocator: locator, operationPath, publicationPath }, readRegistry, operation, guard);
      if (document === undefined) return;
      const completed = publishReadyProfile({ control, resolvedLocator: locator, publicationPath }, document, operation, guard);
      const prior = readStrict(join(control, "profile-registry.json"), ProfileContinuitySchema);
      const intent = ProfilePublicationSchema.parse({ kind: "profile", schemaVersion: 1, installationId: locator.installationId, prior, document: completed,
        operation: { kind: "delete", operationId: operation.operationId } });
      if (Buffer.byteLength(JSON.stringify(intent)) > 1_048_576) fail("profile-logout-settlement-evidence-too-large");
      guard(); atomicJson(publicationPath, intent);
      guard(); unlinkSync(operationPath); removed = true; fsyncPath(dirname(operationPath));
      guard(); atomicJson(join(control, "profile-registry.json"), profileRegistryWitness(locator.installationId, join(locator.stateRoot, "machine", "profiles.json"), completed));
      guard(); unlinkSync(publicationPath); fsyncPath(control);
    });
  };

  assertColdPendingLogout = (input: LogoutOperation): void => {
    const { assertHeld, lifetime, coldLogoutObservations, resolvedLocator: locator } = this.ports;
    assertHeld();
    if (!(lifetime instanceof RuntimeLifetimeLock)) fail("profile-logout-cold-controller-required");
    const operation = LogoutOperationSchema.parse(input);
    if (!coldLogoutObservations.matches(operation)) fail("profile-logout-cold-source-unobserved");
    const current = readProfileEvidence(join(locator.stateRoot, "machine", "operations", `${operation.operationId}.json`), LogoutOperationSchema);
    if (logoutIdentity(current) !== logoutIdentity(operation)) fail("profile-logout-cold-source-changed");
    assertNativeLogoutSource(locator, operation);
  };

  publishStoppedLogoutSettlement = (owner: LogoutLease, { admission, expected, input, restore, source }: LogoutMutation & { expected: LogoutOperation }): void => {
    const { control, resolvedLocator: locator, mutate, openProfilePublicationRead, assertHeld, assertCurrentLocator, readLocator, readRegistry } = this.ports;
    mutate(held => {
      const scope = openProfilePublicationRead({ control, resolvedLocator: locator, operationId: expected.operationId, held, assertLease: assertHeld, assertCurrentLocator });
      try {
        assertStoppedLogoutMaintenance(owner, restore, readLocator);
        requireRuntimeAdmission(admission, scope).logout.assertPendingLogoutPublicationOwner(owner, restore, scope);
        if (!(source instanceof AuthorityDatabase)) fail("profile-logout-native-publication-owner-required");
        const next = LogoutOperationSchema.parse(input);
        if (Buffer.byteLength(JSON.stringify(next)) > 1_048_576) fail("profile-logout-settlement-evidence-too-large");
        source.logout.assertPendingLogoutPublication(admission, next);
        const path = join(locator.stateRoot, "machine", "operations", `${expected.operationId}.json`);
        assertSettlementTransition(path, expected, next);
        const document = readRegistry(false), row = document.profiles.find(profile => profile.profileId === expected.profileId);
        if (document.activeProfileId !== null || document.sessionGeneration !== expected.sessionGeneration + 1 || row?.lifecycle !== "cancelling") fail("profile-logout-settlement-epoch-changed");
        const prior = readStrict(join(control, "profile-registry.json"), ProfileContinuitySchema);
        const intent = ProfilePublicationSchema.parse({ kind: "profile", schemaVersion: 1, installationId: locator.installationId, prior, document,
          operation: { kind: "write", operation: next } });
        if (intent.kind !== "profile") fail("profile-logout-settlement-transition-refused");
        if (Buffer.byteLength(JSON.stringify(intent)) > 1_048_576) fail("profile-logout-settlement-evidence-too-large");
        if (lstatMaybe(join(control, "profile-publication.json"))) fail("profile-publication-pending");
        atomicJson(join(control, "profile-publication.json"), intent);
        atomicJson(path, next);
        prepareProfileRegistryPublication({ control, resolvedLocator: locator, path: join(locator.stateRoot, "machine", "profiles.json"), document, witness: prior, intent })();
      } finally { scope.expire(); }
    });
  };

  capturePendingProfileLogout = (input: LogoutOperation) => {
    const { control, workspace, resolvedLocator: locator, assertHeld, readLocator, readRegistry, mutate } = this.ports;
    const operation = LogoutOperationSchema.parse(input);
    const observe = (document: ProfileRegistryDocument) => {
      assertHeld();
      if (!equalLocator(readLocator(control, workspace), locator)) fail("profile-pending-logout-locator-changed");
      const row = document.profiles.find(entry => entry.profileId === operation.profileId);
      if (document.activeProfileId !== null || document.sessionGeneration !== operation.sessionGeneration + 1 || (row?.lifecycle !== "cancelling" && !(row?.lifecycle === "ready" && operation.settlement?.phase === "done")) || operation.phase === "complete") {
        fail("profile-pending-logout-unavailable");
      }
      const file = readPrivateFile(join(locator.stateRoot, "machine", "operations", `${operation.operationId}.json`), { label: "lock", maxBytes: 1_048_576 });
      if (file === undefined) fail("profile-pending-logout-operation-changed");
      const current = LogoutOperationSchema.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(file.bytes)));
      if (canonicalJsonStringify(current) !== canonicalJsonStringify(operation)) fail("profile-pending-logout-operation-changed");
      const observation = profileObservation(control, locator);
      const publication = readPrivateFile(join(control, "profile-publication.json"), { label: "lock", maxBytes: 1_048_576 });
      const pending = publication === undefined ? { absent: true } : { ...fileIdentityObservation(publication.identity),
        digest: createHash("sha256").update(publication.bytes).digest("hex") };
      assertHeld();
      return canonicalJsonStringify({ document, observation, pending, operationIdentity: fileIdentityObservation(file.identity) });
    };
    const read = (publication?: ProfilePublicationRead) => {
      if (publication === undefined) return mutate(() => observe(readRegistry(false)));
      const document = readProfilePublicationRegistry(publication);
      publication.assertOperation(locator.stateRoot, operation.operationId);
      return observe(document);
    };
    const original = read();
    return Object.freeze({ assertHeld(publication?: ProfilePublicationRead) {
      if (read(publication) !== original) fail("profile-pending-logout-authority-changed");
    } });
  };
}

export function createStoppedProfileLogout(ports: LogoutPorts) {
  const logout = new StoppedProfileLogout(ports);
  return {
    completeStoppedLogout: logout.completeStoppedLogout,
    assertColdPendingLogout: logout.assertColdPendingLogout,
    publishStoppedLogoutSettlement: logout.publishStoppedLogoutSettlement,
    capturePendingProfileLogout: logout.capturePendingProfileLogout,
  };
}
