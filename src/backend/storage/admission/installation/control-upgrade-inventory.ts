import { join } from "node:path";
import { z } from "zod";
import { isOpenableAuthoritySchemaVersion, type OpenableAuthoritySchemaVersion } from "../../../../models/config/authority-schema-versions.js";
import { ProfileDatabaseBindingSchema, type ProfileRegistryRow } from "../../../../models/profiles/profile.js";
import { canonicalJsonStringify } from "../../../../rules/validation/canonical-json.js";
import type { CanonicalCredentialConversionPlan } from "../../configuration/canonical-credential-store.js";
import {
  readStoppedCredentialConversion, releaseStoppedCredentialConversion,
  type StoppedControlCredentialAttestation, type StoppedCredentialErasureHeadSchema, type StoppedCredentialKeyWitnessSchema, type StoppedDuoContinuityRow,
} from "../../configuration/credential-conversion.js";
import { assertCanonicalProfileBinding, captureCanonicalProfileBinding, readProfileDatabaseBinding } from "../../sqlite/profile-local-databases.js";
import { createReadonlyAuthoritySnapshot } from "../../sqlite/readonly-authority-snapshot.js";
import { parseStoppedBrowserRootUpgradeSource, type StoppedBrowserRootsDocument } from "../../browser-root-contract.js";
import type { RuntimeLocator } from "../installation.js";
import type { RuntimeLifetimeLock } from "../lifetime-lock.js";
import { lstatMaybe } from "../process-root.js";
import { fail, readProfileEvidence } from "./control-files.js";
import { controlUpgradeFile, sameControlUpgradeFile } from "./control-upgrade-files.js";
import { controlUpgradeRuns, readControlUpgradeReceipt, StoppedControlUpgradeReceiptSchema, writeControlUpgradeReceipt, type StoppedControlUpgradeReceipt } from "./control-upgrade-receipt.js";
import type { priorControlUpgradeEvidence } from "./control-upgrade-source.js";
import { withInstallationControl } from "./lease-custody.js";
import type { InstallationLocator } from "./locator-records.js";
import { StoppedProfileContinuitySchema, StoppedProfileRegistryDocumentSchema } from "./profile-control-formats.js";

export interface StoppedControlProfileInventory { readonly profileId: string }

type CredentialSource = Readonly<{ credentialFormat: "legacy"; key: z.infer<typeof StoppedCredentialKeyWitnessSchema>;
  head: z.infer<typeof StoppedCredentialErasureHeadSchema>; duo: StoppedDuoContinuityRow } | { credentialFormat: "canonical" }>;
type IssuedInventory = Readonly<{
  binding: z.infer<typeof ProfileDatabaseBindingSchema>; stateRoot: string; artifactRoot: string; machineRoot: string; locator: RuntimeLocator;
  schemaVersion: OpenableAuthoritySchemaVersion; conversionOperationId: string; backupDirectory: string;
  pendingPlan(): CanonicalCredentialConversionPlan | undefined;
  assertCanonicalConversion(operationId: string, digest: string): void;
  assertCanonicalPublication(operationId: string, digest: string): void;
  lifetime: RuntimeLifetimeLock;
  sessionGeneration: number;
  browserPlan(): StoppedBrowserRootsDocument | undefined;
  publishBrowserPlan(expected: StoppedBrowserRootsDocument, document: StoppedBrowserRootsDocument): void;
  assertHeld(): void; revalidateSource(): void; retainSourceClosure(error: unknown): void;
  readInstallationContext(): Readonly<{ workspace: string; locator: RuntimeLocator }>;
} & CredentialSource>;

const stoppedControlInventories = new WeakMap<StoppedControlProfileInventory, IssuedInventory>();

export function requireStoppedControlProfileInventory(value: StoppedControlProfileInventory): IssuedInventory {
  const issued = stoppedControlInventories.get(value);
  if (issued === undefined) fail("profile-control-upgrade-inventory-unissued");
  issued.assertHeld();
  return issued;
}

type InventoryPorts = Readonly<{
  control: string; registryPath: string; controlPath: string; markerPath: string; intentPath: string; backupDirectory: string;
  resolvedLocator: InstallationLocator; lifetime: RuntimeLifetimeLock; conversionOperationId: string;
  held(): void;
  controlEvidence(prior: z.infer<typeof StoppedProfileContinuitySchema>, document?: z.infer<typeof StoppedProfileRegistryDocumentSchema>,
    plans?: Parameters<typeof priorControlUpgradeEvidence>[0]["plans"], browsers?: StoppedBrowserRootsDocument): string;
  validateControl(receipt: StoppedControlUpgradeReceipt): void;
  retainSourceClosure: IssuedInventory["retainSourceClosure"];
  readInstallationContext: IssuedInventory["readInstallationContext"];
}>;

function assertPublicationPrefix({ registryPath, controlPath, markerPath }: InventoryPorts, pending: StoppedControlUpgradeReceipt): void {
  if ((!sameControlUpgradeFile(registryPath, pending.priorRegistry) && !sameControlUpgradeFile(registryPath, pending.registryStage))
    || (!sameControlUpgradeFile(controlPath, pending.priorControl) && !sameControlUpgradeFile(controlPath, pending.controlStage))
    || (!sameControlUpgradeFile(markerPath, pending.priorMarker) && !sameControlUpgradeFile(markerPath, pending.markerStage))) fail("profile-control-upgrade-publication-uncertain");
}

function credentialSourceOf(prior: z.infer<typeof StoppedProfileContinuitySchema>, profileId: string): CredentialSource {
  if (prior.schemaVersion === 5 || prior.schemaVersion === 6) return { credentialFormat: "canonical" };
  const credential = prior.erasures.find(row => row.profileId === profileId);
  if (credential?.credentialKey === undefined) fail("profile-control-upgrade-credential-conversion-required");
  return { credentialFormat: "legacy", key: credential.credentialKey, head: credential.head,
    duo: prior.schemaVersion === 1 ? { state: "never-initialized", profileId, revision: 0 }
      : prior.duo.find(row => row.profileId === profileId) ?? fail("duo-profile-membership-mismatch") };
}

function captureSource(ports: InventoryPorts, profileId: string, inventorySnapshots: Set<Readonly<{ dispose(): void }>>) {
  const { intentPath, controlPath, markerPath, registryPath, resolvedLocator: locator, held, conversionOperationId, controlEvidence, validateControl } = ports;
  const pending = lstatMaybe(intentPath) ? readControlUpgradeReceipt(intentPath) : undefined;
  const prior = pending?.prior ?? readProfileEvidence(controlPath, StoppedProfileContinuitySchema);
  if (pending === undefined) readProfileEvidence(markerPath, z.strictObject({ schemaVersion: z.literal(prior.schemaVersion + 1) }));
  else assertPublicationPrefix(ports, pending);
  const priorDocument = pending?.priorDocument ?? readProfileEvidence(registryPath, StoppedProfileRegistryDocumentSchema);
  const id = z.uuid().parse(profileId);
  if (!priorDocument.profiles.some(row => row.profileId === id)) fail("profile-control-upgrade-profile-unavailable");
  const evidence = controlEvidence(prior, priorDocument, pending?.credentials, pending?.browsers), controlIdentity = controlUpgradeFile(controlPath), markerIdentity = controlUpgradeFile(markerPath);
  const snapshot = createReadonlyAuthoritySnapshot(join(locator.stateRoot, "profiles", profileId, "state.db"));
  inventorySnapshots.add(snapshot);
  function revalidateSource(): void {
    held(); snapshot.assertUnchanged();
    const receipt = lstatMaybe(intentPath) ? readControlUpgradeReceipt(intentPath) : undefined;
    if (controlEvidence(prior, priorDocument, receipt?.credentials, receipt?.browsers) !== evidence) fail("profile-control-upgrade-inventory-source-changed");
  }
  function checkedReceipt(): StoppedControlUpgradeReceipt | undefined {
    held(); snapshot.assertUnchanged();
    if (lstatMaybe(intentPath)) {
      const receipt = readControlUpgradeReceipt(intentPath);
      if (receipt.operationId !== conversionOperationId) fail("profile-control-upgrade-inventory-expired");
      validateControl(receipt);
      if (receipt.sourceEvidence !== evidence) fail("profile-control-upgrade-inventory-source-changed");
      return receipt;
    }
    if (!sameControlUpgradeFile(controlPath, controlIdentity) || !sameControlUpgradeFile(markerPath, markerIdentity)) fail("profile-control-upgrade-inventory-expired");
    if (controlEvidence(prior, priorDocument) !== evidence) fail("profile-control-upgrade-inventory-source-changed");
    return undefined;
  }
  return { prior, priorDocument, checkedReceipt, revalidateSource, snapshot };
}

function conversionProof({ held, intentPath, conversionOperationId }: InventoryPorts, profileId: string, assertUnchanged: () => void) {
  function pendingReceipt() {
    held();
    const receipt = lstatMaybe(intentPath) ? readControlUpgradeReceipt(intentPath) : undefined;
    if (receipt !== undefined && receipt.operationId !== conversionOperationId) fail("profile-control-upgrade-inventory-expired");
    return receipt;
  }
  function profilePlan(receipt: StoppedControlUpgradeReceipt | undefined) {
    return receipt?.credentials.find(row => row.profileId === profileId)?.plan;
  }
  function conversionReceipt(operationId: string, digest: string) {
    held(); assertUnchanged();
    const receipt = pendingReceipt();
    const plan = profilePlan(receipt);
    if (receipt === undefined || plan === undefined || operationId !== conversionOperationId || plan.operation.operationId !== operationId || plan.digest !== digest) fail("profile-control-upgrade-conversion-owner-mismatch");
    return receipt;
  }
  return {
    pendingPlan: () => profilePlan(pendingReceipt()),
    assertCanonicalConversion(operationId: string, digest: string) { conversionReceipt(operationId, digest); },
    assertCanonicalPublication(operationId: string, digest: string) {
      const receipt = conversionReceipt(operationId, digest);
      if (!controlUpgradeRuns(receipt, "publish-credentials") || receipt.backups.length !== receipt.document.profiles.length) fail("profile-control-upgrade-verified-backup-required");
    },
  };
}

function browserEvidence({ control, intentPath, resolvedLocator: locator }: InventoryPorts, checkedReceipt: () => StoppedControlUpgradeReceipt | undefined) {
  return {
    browserPlan: () => checkedReceipt()?.browsers,
    publishBrowserPlan(expected: StoppedBrowserRootsDocument, document: StoppedBrowserRootsDocument): void {
      withInstallationControl(control, () => {
        const receipt = checkedReceipt() ?? fail("profile-control-upgrade-evidence-missing");
        if (!controlUpgradeRuns(receipt, "plan-browsers") || receipt.browserStageDigest !== undefined || canonicalJsonStringify(receipt.browsers) !== canonicalJsonStringify(expected)) fail("profile-control-upgrade-browser-plan-changed");
        const next = parseStoppedBrowserRootUpgradeSource(document);
        if (next.schemaVersion !== expected.schemaVersion || next.installationId !== locator.installationId || next.revision !== expected.revision + 1
          || next.nextGeneration !== expected.nextGeneration || next.roots.length !== expected.roots.length) fail("profile-control-upgrade-browser-plan-changed");
        writeControlUpgradeReceipt(intentPath, StoppedControlUpgradeReceiptSchema.parse({ ...receipt, browsers: next }));
        if (canonicalJsonStringify(readControlUpgradeReceipt(intentPath).browsers) !== canonicalJsonStringify(next)) fail("profile-control-upgrade-browser-plan-readback");
      });
    },
  };
}

function createInventorySource(ports: InventoryPorts, profileId: string, inventorySnapshots: Set<Readonly<{ dispose(): void }>>): IssuedInventory {
  const { resolvedLocator: locator, lifetime, conversionOperationId, backupDirectory, retainSourceClosure, readInstallationContext } = ports;
  const { prior, priorDocument, checkedReceipt, revalidateSource, snapshot } = captureSource(ports, profileId, inventorySnapshots);
  const binding = ProfileDatabaseBindingSchema.parse({ installationId: locator.installationId, profileId });
  const databaseBinding = readProfileDatabaseBinding(join(locator.stateRoot, "profiles", profileId, "state.db"));
  if (databaseBinding.state !== "bound" || !isOpenableAuthoritySchemaVersion(databaseBinding.schemaVersion)
    || canonicalJsonStringify(databaseBinding.binding) !== canonicalJsonStringify(binding)) fail("profile-control-upgrade-database-schema-unsupported");
  const schemaVersion = databaseBinding.schemaVersion;
  const conversion = conversionProof(ports, profileId, () => snapshot.assertUnchanged());
  const stateRoot = join(locator.stateRoot, "profiles", profileId);
  return Object.freeze({ binding: Object.freeze(binding), stateRoot, artifactRoot: join(stateRoot, "artifacts"), machineRoot: locator.stateRoot,
    ...credentialSourceOf(prior, profileId), lifetime, sessionGeneration: priorDocument.sessionGeneration, ...browserEvidence(ports, checkedReceipt),
    schemaVersion, conversionOperationId, backupDirectory: join(backupDirectory, `${conversionOperationId}.${profileId}.authority`), ...conversion,
    locator: Object.freeze({ ...locator }), assertHeld() { checkedReceipt(); }, revalidateSource,
    retainSourceClosure, readInstallationContext: () => { checkedReceipt(); return readInstallationContext(); } });
}

type InventoryProof = Readonly<{ claim: StoppedControlProfileInventory; proof: StoppedControlCredentialAttestation }>;

function publicationProofs(profiles: readonly ProfileRegistryRow[], requireProof: (profileId: string) => InventoryProof): (() => void)[] {
  return profiles.map(profile => {
    const entry = requireProof(profile.profileId);
    const inventory = readStoppedCredentialConversion(entry.proof, entry.claim);
    return () => { inventory.revalidate(); };
  });
}

export function createControlUpgradeInventory(held: () => void) {
  const inventoryClaims = new Map<string, StoppedControlProfileInventory>();
  const inventorySnapshots = new Set<Readonly<{ dispose(): void }>>();
  const bindingProofs = new Map<string, ReturnType<typeof captureCanonicalProfileBinding>>();
  const issuedInventoryClaims = new Set<StoppedControlProfileInventory>();
  const inventoryProofs = new Map<string, InventoryProof>();
  const assertBinding: typeof assertCanonicalProfileBinding = (path, expected) => {
    const key = canonicalJsonStringify([path, expected]);
    let proof = bindingProofs.get(key);
    if (proof === undefined) {
      proof = captureCanonicalProfileBinding(path, expected);
      inventorySnapshots.add(proof); bindingProofs.set(key, proof);
    }
    proof.assertUnchanged();
  };
  function profileInventory(ports: InventoryPorts, profileId: string): StoppedControlProfileInventory {
    held();
    const existing = inventoryClaims.get(profileId);
    if (existing !== undefined) {
      const source = requireStoppedControlProfileInventory(existing);
      const issued = Object.freeze({ profileId: existing.profileId });
      stoppedControlInventories.set(issued, source); issuedInventoryClaims.add(issued);
      return issued;
    }
    const source = createInventorySource(ports, profileId, inventorySnapshots);
    const issued = Object.freeze({ profileId });
    stoppedControlInventories.set(issued, source);
    source.assertHeld(); issuedInventoryClaims.add(issued); inventoryClaims.set(profileId, issued);
    return issued;
  }
  function recordProfileInventory(claim: StoppedControlProfileInventory, proof: StoppedControlCredentialAttestation): void {
    held();
    if (!issuedInventoryClaims.has(claim) || inventoryProofs.has(claim.profileId)) fail("profile-control-upgrade-attestation-owner-mismatch");
    readStoppedCredentialConversion(proof, claim);
    inventoryProofs.set(claim.profileId, { claim, proof });
  }
  function requireProof(profileId: string) {
    return inventoryProofs.get(profileId) ?? fail("profile-control-upgrade-inventory-required");
  }
  function release(): void {
    for (const snapshot of inventorySnapshots) {
      snapshot.dispose();
      inventorySnapshots.delete(snapshot);
    }
    for (const entry of inventoryProofs.values()) releaseStoppedCredentialConversion(entry.proof);
    inventoryProofs.clear(); issuedInventoryClaims.clear(); bindingProofs.clear();
  }
  return { profileInventory, recordProfileInventory, assertBinding, publicationProofs: (profiles: readonly ProfileRegistryRow[]) =>
    publicationProofs(profiles, requireProof), requireProof, release, retention: { inventorySnapshots, inventoryProofs } };
}
