import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";
import { LogoutOperationSchema, type LogoutOperation } from "../../../../models/profiles/profile.js";
import { FingerprintSchema } from "../../../../rules/identity/ids.js";
import { canonicalJsonStringify } from "../../../../rules/validation/canonical-json.js";
import { sha256Hex } from "../../../../rules/validation/sha256.js";
import type { RuntimeAdmission } from "../../admission/admission.js";
import { readPrivateFile } from "../../configuration/credential-safe-file.js";
import { readFixedLayoutIntent } from "../../maintenance/fixed-layout.js";
import { fsyncPath, replacePrivateFile, writePrivateStage } from "../../private-path.js";
import { hasUnprovedSourceClosure } from "../../source-closure.js";
import { upgradeInspections } from "../authority-inspection.js";
import { readonlyAuthorityImage, withReadonlyAuthoritySnapshot } from "../readonly-authority-snapshot.js";
import { CURRENT_AUTHORITY_SCHEMA_VERSION } from "../migrations.js";
import { AuthorityCopyInspectionSchema, type AuthorityCopyInspection } from "../recovery-contracts.js";
import { readStartupFile, type StartupFile } from "../startup-file-proof.js";
import { evidencePlanInputs } from "./evidence-schema-inspection.js";

const ReceiptSchema = z.strictObject({
  version: z.literal(2),
  operationVersion: z.literal(1),
  build: FingerprintSchema,
  sourceFingerprint: FingerprintSchema,
  digest: FingerprintSchema,
  inspection: AuthorityCopyInspectionSchema,
  evidencePlan: z.strictObject({ descriptors: FingerprintSchema, inputs: FingerprintSchema }).optional(),
});
const SealedReceiptSchema = z.strictObject({ receipt: ReceiptSchema, mac: FingerprintSchema });
type Receipt = z.infer<typeof ReceiptSchema>;
type ReceiptOwner = Readonly<{ machine: RuntimeAdmission; databasePath: string; profileId: string; build: string }>;
type ExactImage = Readonly<{ file: StartupFile; digest: string }>;
export type EvidencePlanClaim = Readonly<{ descriptors: string; inputs: string }>;
type ReceiptRead = { state: "accepted"; inspection: AuthorityCopyInspection; evidencePlan?: EvidencePlanClaim } | { state: "absent" | "mismatched" }
  | { state: "unreadable"; error: unknown };
type EvidencePlanProof = { digest: string; claim?: EvidencePlanClaim; sealed: boolean; accepted: boolean };

const evidencePlanProofs = new WeakMap<object, Map<string, EvidencePlanProof>>();

function evidencePlanProofsFor(lifetime: object): Map<string, EvidencePlanProof> {
  let proofs = evidencePlanProofs.get(lifetime);
  if (proofs === undefined) { proofs = new Map(); evidencePlanProofs.set(lifetime, proofs); }
  return proofs;
}

export function admitStartupReceipt(lifetime: object, databasePath: string, receipt?: Readonly<{ digest: string; claim?: EvidencePlanClaim; accepted: boolean }>): void {
  const proofs = evidencePlanProofsFor(lifetime), path = resolve(databasePath);
  if (receipt === undefined) proofs.delete(path);
  else proofs.set(path, { digest: receipt.digest, claim: receipt.claim, sealed: true, accepted: receipt.accepted });
}

export function startupReceiptAccepted(lifetime: object, databasePath: string, digest: string): boolean {
  const proof = evidencePlanProofsFor(lifetime).get(resolve(databasePath));
  return proof?.accepted === true && proof.digest === digest;
}

export function startupEvidencePlanProved(lifetime: object, databasePath: string, digest: string, descriptors: string): boolean {
  const proof = evidencePlanProofsFor(lifetime).get(resolve(databasePath));
  return proof?.digest === digest && proof.claim?.descriptors === descriptors;
}

export function noteStartupEvidencePlan(lifetime: object, databasePath: string, digest: string, claim: EvidencePlanClaim): void {
  const proofs = evidencePlanProofsFor(lifetime), path = resolve(databasePath), proof = proofs.get(path);
  if (proof?.digest === digest) proofs.set(path, { ...proof, claim, sealed: false });
}

function receiptPath({ machine, databasePath }: Pick<ReceiptOwner, "machine" | "databasePath">): string {
  machine.machine.assertOfflineMaintenance(machine.machine.maintenanceOperation());
  const path = join(dirname(databasePath), ".startup-inspection.json");
  machine.checks.assertStateRoot(path);
  return path;
}

function receiptMac(owner: ReceiptOwner, receipt: Receipt): Buffer | undefined {
  const path = join(owner.machine.stateRoot, "machine", "authority-seal-key");
  owner.machine.checks.assertStateRoot(path);
  const key = readPrivateFile(path, { label: "lock", maxBytes: 32 });
  if (key?.bytes.length !== 32) return undefined;
  return createHmac("sha256", key.bytes).update("relay:registered-person-startup-receipt\0")
    .update(canonicalJsonStringify(receipt)).digest();
}

function imageBinding(owner: ReceiptOwner, image: ExactImage) {
  return { build: owner.build, digest: image.digest, sourceFingerprint: sha256Hex(canonicalJsonStringify(image.file)) };
}

function matchingProfile(owner: ReceiptOwner, inspection: AuthorityCopyInspection): boolean {
  return inspection.schemaVersion === CURRENT_AUTHORITY_SCHEMA_VERSION && inspection.profileId === owner.profileId
    && inspection.installationId === owner.machine.locator.installationId;
}

export function hasStartupLogoutContinuation(machine: RuntimeAdmission, id: string, operation: LogoutOperation | undefined): boolean {
  const file = operation === undefined ? undefined : readPrivateFile(join(machine.stateRoot, "machine", "operations", `${operation.operationId}.json`), { label: "lock", maxBytes: 1_048_576 });
  const nativeContinuation = file !== undefined && canonicalJsonStringify(LogoutOperationSchema.parse(JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(file.bytes)))) === canonicalJsonStringify(operation);
  const context = machine.readInstallationContext();
  if (context === undefined) throw new Error("profile-startup-installation-required");
  const layout = readFixedLayoutIntent(context.workspace);
  const layoutLogout = layout?.phase === "complete" ? layout.profiles.find(plan => plan.profileId === id)?.logout : undefined;
  const layoutFile = layoutLogout?.settlement === undefined ? undefined : readPrivateFile(join(machine.stateRoot, "machine", "operations", `${layoutLogout.operationId}.json`), { label: "lock", maxBytes: 1_048_576 });
  const layoutContinuation = layoutFile !== undefined && canonicalJsonStringify(LogoutOperationSchema.parse(JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(layoutFile.bytes)))) === canonicalJsonStringify(layoutLogout);
  return nativeContinuation || layoutContinuation;
}

export function readStartupReceipt(owner: ReceiptOwner, image: ExactImage): ReceiptRead {
  const path = receiptPath(owner);
  try {
    const file = readPrivateFile(path, { label: "lock", maxBytes: 64 * 1024 });
    if (file === undefined) return { state: "absent" };
    const { receipt, mac } = SealedReceiptSchema.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(file.bytes)));
    const binding = imageBinding(owner, image);
    if (receipt.build !== binding.build || receipt.digest !== binding.digest || receipt.sourceFingerprint !== binding.sourceFingerprint
      || !matchingProfile(owner, receipt.inspection)) return { state: "mismatched" };
    const expectedMac = receiptMac(owner, receipt);
    return expectedMac !== undefined && timingSafeEqual(expectedMac, Buffer.from(mac, "hex"))
      ? { state: "accepted", inspection: receipt.inspection, evidencePlan: receipt.evidencePlan } : { state: "mismatched" };
  } catch (error) {
    if (hasUnprovedSourceClosure(error)) throw error;
    return { state: "unreadable", error };
  }
}

function removeStartupReceipt(owner: Pick<ReceiptOwner, "machine" | "databasePath">): void {
  const path = receiptPath(owner);
  rmSync(path, { force: true });
  fsyncPath(dirname(path));
}

function publishReceipt(owner: ReceiptOwner, build: (seal: typeof receiptMac) => z.infer<typeof SealedReceiptSchema> | undefined): boolean {
  const path = receiptPath(owner);
  const stage = join(dirname(path), `.startup-inspection-${randomUUID()}.tmp`);
  let published = false;
  try {
    const sealed = build(receiptMac);
    if (sealed !== undefined) {
      writePrivateStage(stage, Buffer.from(`${JSON.stringify(sealed)}\n`));
      replacePrivateFile(stage, receiptPath(owner));
      fsyncPath(dirname(path));
      published = true;
    }
  } catch (error) {
    if (hasUnprovedSourceClosure(error)) throw error;
    rmSync(stage, { force: true });
  }
  return published;
}

export function writeStartupReceipt(owner: ReceiptOwner, image: ExactImage, inspection: AuthorityCopyInspection, evidencePlan?: EvidencePlanClaim): void {
  let published = false;
  if (matchingProfile(owner, inspection)) published = publishReceipt(owner, seal => {
    const receipt = ReceiptSchema.parse({ version: 2, operationVersion: 1, ...imageBinding(owner, image), inspection,
      ...(evidencePlan === undefined ? {} : { evidencePlan }) });
    const mac = seal(owner, receipt);
    return mac === undefined ? undefined : SealedReceiptSchema.parse({ receipt, mac: mac.toString("hex") });
  });
  admitStartupReceipt(owner.machine.lifetime, owner.databasePath, published ? { digest: image.digest, accepted: false } : undefined);
}

function readOwnedReceipt(owner: ReceiptOwner): Receipt | undefined {
  const file = readPrivateFile(receiptPath(owner), { label: "lock", maxBytes: 64 * 1024 });
  if (file === undefined) return undefined;
  const { receipt, mac } = SealedReceiptSchema.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(file.bytes)));
  const expected = receiptMac(owner, receipt);
  return receipt.build === owner.build && matchingProfile(owner, receipt.inspection)
    && expected !== undefined && timingSafeEqual(expected, Buffer.from(mac, "hex")) ? receipt : undefined;
}

export function sealStartupEvidencePlan(owner: ReceiptOwner): void {
  const proof = evidencePlanProofsFor(owner.machine.lifetime).get(resolve(owner.databasePath));
  if (proof?.claim === undefined || proof.sealed) return;
  const claim = proof.claim;
  proof.sealed = publishReceipt(owner, seal => {
    const receipt = readOwnedReceipt(owner);
    if (receipt?.digest !== proof.digest) return undefined;
    const next = ReceiptSchema.parse({ ...receipt, evidencePlan: claim });
    const nextMac = seal(owner, next);
    return nextMac === undefined ? undefined : SealedReceiptSchema.parse({ receipt: next, mac: nextMac.toString("hex") });
  });
}

function shutdownDatabasePath(machine: RuntimeAdmission, profileId: string): string {
  machine.checks.assertExclusive();
  const id = z.uuid().parse(profileId);
  if (!machine.machine.readStartupProfileIds().includes(id)) throw new Error("profile-startup-registration-required");
  return join(machine.stateRoot, "profiles", id, "state.db");
}

export function removeShutdownStartupReceipt(machine: RuntimeAdmission, profileId: string): void {
  removeStartupReceipt({ machine, databasePath: shutdownDatabasePath(machine, profileId) });
}

export function takeShutdownEvidencePlan(machine: RuntimeAdmission, profileId: string, build: string): EvidencePlanClaim | undefined {
  const owner = { machine, databasePath: shutdownDatabasePath(machine, profileId), profileId, build };
  let claim: EvidencePlanClaim | undefined;
  try { claim = readOwnedReceipt(owner)?.evidencePlan; }
  catch (error) { if (hasUnprovedSourceClosure(error)) throw error; }
  removeStartupReceipt(owner);
  return claim;
}

function quitImageClaim(databasePath: string, marker: string, claim: EvidencePlanClaim | undefined): EvidencePlanClaim | undefined {
  if (claim === undefined) return undefined;
  const inputs = withReadonlyAuthoritySnapshot(databasePath, database =>
    readonlyAuthorityImage(database)?.marker === marker ? evidencePlanInputs(database) : undefined);
  return inputs === claim.inputs ? claim : undefined;
}

export function issueShutdownStartupReceipt(machine: RuntimeAdmission, profileId: string, build: string, claim?: EvidencePlanClaim): void {
  const databasePath = shutdownDatabasePath(machine, profileId);
  const scope = upgradeInspections.getStore();
  const verified = scope?.active ? scope.images.get(databasePath) : undefined;
  if (verified?.kind !== "snapshot" || verified.digest === undefined) return;
  const observed = readStartupFile(databasePath);
  if (observed.state !== "observed") return;
  writeStartupReceipt({ machine, databasePath, profileId, build }, { file: observed.file, digest: verified.digest },
    AuthorityCopyInspectionSchema.parse(verified.inspection), quitImageClaim(databasePath, verified.marker, claim));
}
