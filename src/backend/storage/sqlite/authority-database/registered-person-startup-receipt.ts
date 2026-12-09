import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { rmSync } from "node:fs";
import { dirname, join } from "node:path";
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
import { CURRENT_AUTHORITY_SCHEMA_VERSION } from "../migrations.js";
import { AuthorityCopyInspectionSchema, type AuthorityCopyInspection } from "../recovery-contracts.js";
import { readStartupFile, type StartupFile } from "../startup-file-proof.js";

const ReceiptSchema = z.strictObject({
  version: z.literal(1),
  operationVersion: z.literal(1),
  build: FingerprintSchema,
  sourceFingerprint: FingerprintSchema,
  digest: FingerprintSchema,
  inspection: AuthorityCopyInspectionSchema,
});
const SealedReceiptSchema = z.strictObject({ receipt: ReceiptSchema, mac: FingerprintSchema });
type Receipt = z.infer<typeof ReceiptSchema>;
type ReceiptOwner = Readonly<{ machine: RuntimeAdmission; databasePath: string; profileId: string; build: string }>;
type ExactImage = Readonly<{ file: StartupFile; digest: string }>;
type ReceiptRead = { state: "accepted"; inspection: AuthorityCopyInspection } | { state: "absent" | "mismatched" }
  | { state: "unreadable"; error: unknown };

function receiptPath({ machine, databasePath }: Pick<ReceiptOwner, "machine" | "databasePath">): string {
  machine.machine.assertOfflineMaintenance(machine.machine.maintenanceOperation());
  const path = join(dirname(databasePath), ".startup-inspection.json");
  machine.checks.assertStateRoot(path);
  return path;
}

function receiptMac(owner: ReceiptOwner, receipt: Receipt): Buffer | undefined {
  const path = join(owner.machine.stateRoot, "machine", "profile-pepper");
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
      ? { state: "accepted", inspection: receipt.inspection } : { state: "mismatched" };
  } catch (error) {
    if (hasUnprovedSourceClosure(error)) throw error;
    return { state: "unreadable", error };
  }
}

export function removeStartupReceipt(owner: Pick<ReceiptOwner, "machine" | "databasePath">): void {
  const path = receiptPath(owner);
  rmSync(path, { force: true });
  fsyncPath(dirname(path));
}

export function writeStartupReceipt(owner: ReceiptOwner, image: ExactImage, inspection: AuthorityCopyInspection): boolean {
  const path = receiptPath(owner);
  if (!matchingProfile(owner, inspection)) return false;
  const stage = join(dirname(path), `.startup-inspection-${randomUUID()}.tmp`);
  try {
    const receipt = ReceiptSchema.parse({ version: 1, operationVersion: 1, ...imageBinding(owner, image), inspection });
    const mac = receiptMac(owner, receipt);
    if (mac === undefined) return false;
    writePrivateStage(stage, Buffer.from(`${JSON.stringify({ receipt, mac: mac.toString("hex") })}\n`));
    replacePrivateFile(stage, receiptPath(owner));
    fsyncPath(dirname(path));
    return true;
  } catch (error) {
    if (hasUnprovedSourceClosure(error)) throw error;
    rmSync(stage, { force: true });
    return false;
  }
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

export function issueShutdownStartupReceipt(machine: RuntimeAdmission, profileId: string, build: string): boolean {
  const databasePath = shutdownDatabasePath(machine, profileId);
  const scope = upgradeInspections.getStore();
  const verified = scope?.active ? scope.images.get(databasePath) : undefined;
  if (verified?.kind !== "snapshot" || verified.digest === undefined) return false;
  const observed = readStartupFile(databasePath);
  if (observed.state !== "observed") return false;
  return writeStartupReceipt({ machine, databasePath, profileId, build }, { file: observed.file, digest: verified.digest },
    AuthorityCopyInspectionSchema.parse(verified.inspection));
}
