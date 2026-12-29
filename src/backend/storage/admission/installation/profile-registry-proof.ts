import { lstatSync } from "node:fs";
import { join } from "node:path";
import { ProfileOperationSchema, ProfileRegistryDocumentSchema, type ProfileOperation, type ProfileRegistryDocument } from "../../../../models/profiles/profile.js";
import { deepFreeze } from "../../../../rules/validation/immutability.js";
import { outermostOperationProof, PROFILE_CUSTODY_PROOF, withOperationProof } from "../../configuration/credential-safe-file.js";
import { lstatMaybe } from "../process-root.js";
import { fail, readProfileEvidence } from "./control-files.js";
import type { InstallationMutation } from "./installation-types.js";
import { hasDefaultLayoutSource, type InstallationLocator } from "./locator-records.js";
import { readProfileOperations } from "./profile-registry-evidence.js";
import { asyncRegistryWitness, captureProfileRegistryWitness, observeDashboardReadCustody, profileObservation, profileRegistryStatWitness } from "./registry-file-witness.js";

const PROFILE_REGISTRY_PROOF = "profile-registry";

export function captureProfileRegistryCheck(control: string, locator: InstallationLocator): () => boolean {
  const before = profileObservation(control, locator);
  return () => profileObservation(control, locator) === before;
}

function profileRegistryProofKey(control: string, locator: InstallationLocator): string {
  return `${PROFILE_REGISTRY_PROOF}\0${control}\0${locator.installationId}\0${String(locator.generation)}\0${locator.stateRoot}`;
}

class ProfileRegistryProof {
  constructor(readonly paths: readonly string[], readonly witness: string, readonly document: ProfileRegistryDocument, readonly assertUnchanged: () => void) {}
}

function provenProfileRegistry(control: string, locator: InstallationLocator): ProfileRegistryDocument | undefined {
  const proof = outermostOperationProof()?.witnesses.get(profileRegistryProofKey(control, locator));
  return proof instanceof ProfileRegistryProof
    && proof.witness === profileRegistryStatWitness(control, locator, proof.paths) ? proof.document : undefined;
}

function rememberProfileRegistry(control: string, locator: InstallationLocator, capture: { paths: readonly string[]; witness: string }, document: ProfileRegistryDocument): void {
  const { paths, witness } = capture, proof = outermostOperationProof(), key = profileRegistryProofKey(control, locator);
  if (proof === undefined || locator.generation !== 0 || proof.witnesses.has(key)) return;
  proof.witnesses.set(key, new ProfileRegistryProof(paths, witness, document, () => {
    if (witness !== profileRegistryStatWitness(control, locator, paths)) {
      readProfileEvidence(join(locator.stateRoot, "machine", "profiles.json"), ProfileRegistryDocumentSchema);
      fail("profile-registry-observation-changed");
    }
  }));
}

export function dropProfileRegistryProof(control: string, locator: InstallationLocator): void {
  const proof = outermostOperationProof();
  proof?.witnesses.delete(profileRegistryProofKey(control, locator));
  proof?.slots.delete(PROFILE_CUSTODY_PROOF);
}

type RegistryProofPorts = Readonly<{
  control: string;
  workspace: string;
  resolvedLocator: InstallationLocator;
  assertHeld(): void;
  assertCurrentLocator(): void;
  readMachineRegistry(recoverPublication: boolean): ProfileRegistryDocument;
  readStoppedRegistry(): ProfileRegistryDocument | undefined;
  stoppedControlForward(): boolean;
  readonlyControl(): boolean;
  retainSourceClosure(error: unknown): void;
  mutate: InstallationMutation;
}>;

type DashboardProof = Readonly<{ evidence: ReturnType<typeof captureProfileRegistryWitness>;
  security: string; document: ProfileRegistryDocument; operations: readonly ProfileOperation[] }>;
type KeptRegistry = Readonly<{ capture: Readonly<{ paths: readonly string[]; witness: string }>;
  document: ProfileRegistryDocument; authority: string }>;

function authorityWitness(locator: InstallationLocator, document: ProfileRegistryDocument): string {
  const id = document.activeProfileId;
  if (id === null) return "none";
  const database = join(locator.stateRoot, "profiles", id, "state.db");
  return [database, `${database}-wal`, `${database}-shm`].map(path => {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    return stat === undefined ? "absent" : [stat.dev, stat.ino, stat.size, stat.mtimeMs].join(":");
  }).join("|");
}

class RegistryReadProof {
  readonly #dashboardProofKey: string;
  #dashboardProof: DashboardProof | undefined;
  #dashboardProofEpoch = 0;
  #kept: KeptRegistry | undefined;
  #custodySample: (() => boolean) | undefined;
  #custodyConfirmed = false;

  constructor(readonly ports: RegistryProofPorts) {
    this.#dashboardProofKey = profileRegistryProofKey(ports.control, ports.resolvedLocator);
  }

  invalidateBefore = (): void => {
    const { control, resolvedLocator: locator } = this.ports;
    dropProfileRegistryProof(control, locator);
    this.#dashboardProof = undefined;
    this.#kept = undefined;
    this.#custodySample = undefined;
    this.#custodyConfirmed = false;
    this.#dashboardProofEpoch += 1;
  };

  invalidateAfter = (): void => {
    const { control, resolvedLocator: locator } = this.ports;
    this.#dashboardProof = undefined;
    this.#kept = undefined;
    this.#custodySample = undefined;
    this.#custodyConfirmed = false;
    dropProfileRegistryProof(control, locator);
  };

  #currentDashboardProof(): DashboardProof | undefined {
    return this.#dashboardProof !== undefined
      && outermostOperationProof()?.slots.get(this.#dashboardProofKey) === this.#dashboardProof ? this.#dashboardProof : undefined;
  }

  #readOperations(): readonly ProfileOperation[] {
    return readProfileOperations(this.ports.resolvedLocator.stateRoot, ProfileOperationSchema);
  }

  async #observeDashboardRegistry(evidence: DashboardProof["evidence"]) {
    const { control, resolvedLocator: locator, retainSourceClosure } = this.ports;
    try { return await asyncRegistryWitness(control, locator, evidence); }
    catch (error) { retainSourceClosure(error); throw error; }
  }

  #readDashboardRegistry(evidence: DashboardProof["evidence"], readRegistry: () => ProfileRegistryDocument) {
    const { control, resolvedLocator: locator, assertHeld } = this.ports;
    return withOperationProof(() => {
      assertHeld();
      if (lstatMaybe(join(control, "profile-publication.json"))) return undefined;
      const document = readRegistry();
      const operations = this.#readOperations();
      outermostOperationProof()?.slots.delete("symlink-free");
      if (evidence.witness !== profileRegistryStatWitness(control, locator, evidence.paths, evidence.ancestry)) fail("profile-registry-observation-changed");
      return { document: deepFreeze(document), operations: deepFreeze(operations) };
    });
  }

  #assertDashboardWitness(observed: DashboardWitness, witness: string, security: string, epoch: number): void {
    if (observed.metadata !== witness || observed.security !== security || epoch !== this.#dashboardProofEpoch) fail("profile-registry-observation-changed");
  }

  observeCustody = (path: string): (() => boolean) | undefined => {
    const { control, workspace, resolvedLocator: locator, assertHeld, stoppedControlForward } = this.ports;
    assertHeld();
    if (stoppedControlForward() || hasDefaultLayoutSource(workspace)) return undefined;
    const previous = this.#custodySample;
    const sampled = observeDashboardReadCustody(control, locator, path);
    const held = this.#custodyConfirmed && previous?.() === true && sampled !== undefined;
    if (!held) {
      this.#kept = undefined;
      dropProfileRegistryProof(control, locator);
      this.#custodyConfirmed = false;
    }
    this.#custodySample = sampled;
    if (sampled === undefined) return undefined;
    return () => {
      assertHeld();
      const same = !hasDefaultLayoutSource(workspace) && sampled();
      if (same) this.#custodyConfirmed = true;
      return same;
    };
  };

  #keptRegistry(): ProfileRegistryDocument | undefined {
    const { control, resolvedLocator: locator } = this.ports, kept = this.#kept;
    if (kept === undefined || kept.capture.witness !== profileRegistryStatWitness(control, locator, kept.capture.paths)
      || kept.authority !== authorityWitness(locator, kept.document)) return undefined;
    rememberProfileRegistry(control, locator, kept.capture, kept.document);
    this.#custodyConfirmed = false;
    return kept.document;
  }

  readOperations = (): readonly ProfileOperation[] => {
    this.ports.assertHeld();
    return this.#currentDashboardProof()?.operations ?? this.#readOperations();
  };

  async withDashboardProof<T>(check: () => T, readRegistry: () => ProfileRegistryDocument): Promise<T> {
    const { control, workspace, resolvedLocator: locator, assertHeld, stoppedControlForward } = this.ports;
    assertHeld();
    if (outermostOperationProof() !== undefined || stoppedControlForward() || hasDefaultLayoutSource(workspace)) return withOperationProof(check);
    let proof = this.#dashboardProof;
    const observed = proof === undefined ? undefined : await this.#observeDashboardRegistry(proof.evidence);
    if (proof === undefined || !matchesDashboardWitness(proof, observed) || proof !== this.#dashboardProof) {
      this.#dashboardProof = undefined;
      const epoch = this.#dashboardProofEpoch;
      const evidence = withOperationProof(() => captureProfileRegistryWitness(control, locator, true));
      const before = evidence.nativePaths === undefined ? undefined : await this.#observeDashboardRegistry(evidence);
      if (before !== undefined && before.metadata !== evidence.witness) fail("profile-registry-observation-changed");
      const admitted = this.#readDashboardRegistry(evidence, readRegistry);
      if (admitted === undefined) return withOperationProof(check);
      if (before !== undefined) {
        const after = await this.#observeDashboardRegistry(evidence);
        this.#assertDashboardWitness(after, evidence.witness, before.security, epoch);
      }
      proof = { evidence, security: before?.security ?? "", ...admitted };
      this.#dashboardProof = proof;
    }
    assertHeld();
    const admitted = proof, key = this.#dashboardProofKey;
    return withOperationProof(() => {
      const slots = outermostOperationProof()?.slots;
      if (slots === undefined) fail("profile-registry-proof-scope-unavailable");
      slots.set(key, admitted);
      try { return check(); }
      finally { slots.delete(key); }
    });
  }

  readRegistry = (): ProfileRegistryDocument => {
    const { control, resolvedLocator: locator, assertHeld, assertCurrentLocator, readMachineRegistry, readStoppedRegistry, readonlyControl, mutate } = this.ports;
    assertHeld();
    const dashboard = this.#currentDashboardProof();
    if (dashboard !== undefined) return dashboard.document;
    const stopped = readStoppedRegistry();
    if (stopped !== undefined) return stopped;
    if (lstatMaybe(join(control, "profile-publication.json"))) {
      if (readonlyControl()) return readMachineRegistry(false);
      return mutate(() => { assertHeld(); assertCurrentLocator(); return readMachineRegistry(true); });
    }
    return withOperationProof(() => {
      const proven = provenProfileRegistry(control, locator) ?? this.#keptRegistry();
      if (proven !== undefined) return proven;
      this.#kept = undefined;
      const capture = captureProfileRegistryWitness(control, locator);
      assertCurrentLocator();
      const document = readMachineRegistry(false);
      assertHeld();
      outermostOperationProof()?.slots.delete("symlink-free");
      if (capture.witness !== profileRegistryStatWitness(control, locator, capture.paths)
        || lstatMaybe(join(control, "profile-publication.json"))) fail("profile-registry-observation-changed");
      if (locator.generation !== 0) {
        assertCurrentLocator();
        return document;
      }
      const kept = deepFreeze(document);
      rememberProfileRegistry(control, locator, capture, kept);
      this.#kept = { capture, document: kept, authority: authorityWitness(locator, kept) };
      this.#custodyConfirmed = false;
      return kept;
    });
  };
}

type DashboardWitness = Awaited<ReturnType<typeof asyncRegistryWitness>>;
function matchesDashboardWitness(proof: DashboardProof, observed: DashboardWitness | undefined): boolean {
  return observed?.metadata === proof.evidence.witness && observed.security === proof.security;
}

export function createProfileRegistryProof(ports: RegistryProofPorts) {
  const proof = new RegistryReadProof(ports);
  return {
    proofInvalidation: { before: proof.invalidateBefore, after: proof.invalidateAfter },
    reads: {
      observeDashboardReadCustody: proof.observeCustody,
      readProfileOperations: proof.readOperations,
      withDashboardRegistryProof<T>(check: () => T): Promise<T> {
        return proof.withDashboardProof(check, () => this.readProfileRegistry());
      },
      readProfileRegistry: proof.readRegistry,
    },
  };
}
