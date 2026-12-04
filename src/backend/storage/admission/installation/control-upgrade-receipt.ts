import { z } from "zod";
import { ProfileRegistryDocumentSchema } from "../../../../models/profiles/profile.js";
import { FileIdentitySchema } from "../../../../models/storage/file-identity.js";
import { deepFreeze } from "../../../../rules/validation/immutability.js";
import { CanonicalCredentialConversionPlanSchema } from "../../configuration/canonical-credential-store.js";
import { readPrivateFile } from "../../configuration/credential-safe-file.js";
import { AuthorityBackupManifestSchema } from "../../sqlite/recovery-contracts.js";
import { BrowserRootsSchema, StoppedBrowserRootsV1Schema } from "../../browser-root-contract.js";
import { assertNoSymlinkComponents } from "../process-root.js";
import { atomicJson, DigestSchema, fail } from "./control-files.js";
import { ProfileContinuitySchema, StoppedProfileContinuitySchema, StoppedProfileRegistryDocumentSchema } from "./profile-control-formats.js";

export const ControlUpgradeFileSchema = FileIdentitySchema.extend({ digest: DigestSchema });

const ControlUpgradeCredentialPlansSchema = z.array(z.strictObject({ profileId: z.uuid(), plan: CanonicalCredentialConversionPlanSchema })).max(10_000);
const ControlUpgradeVerifiedBackupSchema = z.strictObject({ manifest: AuthorityBackupManifestSchema, manifestSha256: DigestSchema });
const ControlUpgradeBackupRowSchema = z.strictObject({ profileId: z.uuid(), directory: z.string().regex(/^[0-9a-f-]{36}\.[0-9a-f-]{36}\.authority$/u),
  verifiedBackup: ControlUpgradeVerifiedBackupSchema.optional() });
export const ControlUpgradeBackupsSchema = z.array(ControlUpgradeBackupRowSchema).max(10_000);
const ControlUpgradeVerifiedBackupsSchema = z.array(ControlUpgradeBackupRowSchema.extend({ verifiedBackup: ControlUpgradeVerifiedBackupSchema })).max(10_000);
export const RetainedControlUpgradeEntrySchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("file"), name: z.string().regex(/^[0-9a-f-]{36}\.(?:registry|control|marker)\.before\.json$|^[0-9a-f-]{36}\.receipt\.json$/u), file: ControlUpgradeFileSchema }),
  z.strictObject({ kind: z.literal("authority-directory"), name: z.string().regex(/^[0-9a-f-]{36}\.[0-9a-f-]{36}\.authority$/u),
    ...FileIdentitySchema.shape,
    files: z.array(z.strictObject({ name: z.string().regex(/^authority-g\d+-\d+-[0-9a-f-]{36}\.sqlite(?:\.manifest\.json|\.(?:timeline|dashboard)\.db)?$/u),
      file: ControlUpgradeFileSchema })).refine(files => files.length === 2 || files.length === 4) }),
]);
export const ControlUpgradeCommonSchema = z.strictObject({ schemaVersion: z.literal(3), operationId: z.uuid(), installationId: z.uuid(),
  browsers: z.lazy(() => BrowserRootsSchema),
  prior: StoppedProfileContinuitySchema, current: ProfileContinuitySchema,
  priorDocument: StoppedProfileRegistryDocumentSchema, document: ProfileRegistryDocumentSchema,
  priorRegistry: ControlUpgradeFileSchema, registryBackup: ControlUpgradeFileSchema, registryStage: ControlUpgradeFileSchema,
  priorControl: ControlUpgradeFileSchema, priorMarker: ControlUpgradeFileSchema,
  controlBackup: ControlUpgradeFileSchema, markerBackup: ControlUpgradeFileSchema,
  controlStage: ControlUpgradeFileSchema, markerStage: ControlUpgradeFileSchema,
  retained: z.array(RetainedControlUpgradeEntrySchema),
  sourceEvidence: z.string().max(16 * 1024 * 1024) });

/** One receipt per browser-roots document version; publishing starts only once every person's backup is verified. */
export function controlUpgradeReceiptSchema<Browsers extends z.ZodType>(browsersSchema: Browsers) {
  const common = ControlUpgradeCommonSchema.extend({ browsers: browsersSchema });
  return z.discriminatedUnion("phase", [
    common.extend({ phase: z.literal("preparing"), browserStageDigest: DigestSchema.optional(), credentials: z.tuple([]), backups: z.tuple([]) }),
    common.extend({ phase: z.literal("backing-up"), browserStage: ControlUpgradeFileSchema, credentials: ControlUpgradeCredentialPlansSchema, backups: ControlUpgradeBackupsSchema }),
    common.extend({ phase: z.literal("publishing"), browserStage: ControlUpgradeFileSchema, credentials: ControlUpgradeCredentialPlansSchema, backups: ControlUpgradeVerifiedBackupsSchema }),
  ]);
}
export const ControlUpgradeReceiptSchema = controlUpgradeReceiptSchema(z.lazy(() => BrowserRootsSchema));
export const StoppedControlUpgradeReceiptSchema = z.union([ControlUpgradeReceiptSchema, controlUpgradeReceiptSchema(StoppedBrowserRootsV1Schema)]);
export type StoppedControlUpgradeReceipt = z.infer<typeof StoppedControlUpgradeReceiptSchema>;
export type ControlUpgradePhase = StoppedControlUpgradeReceipt["phase"];
export type ControlUpgradeEvent = "plan-browsers" | "stage-browsers" | "publish" | "publish-credentials" | "finish";

/**
 * What each replayed step does in each receipt phase: run it, skip it because a later phase shows it already ran, or refuse.
 * Publishing re-runs on replay and rewrites the same receipt; nothing rolls back.
 */
const CONTROL_UPGRADE_TRANSITIONS = deepFreeze({
  preparing: { "plan-browsers": "run", "stage-browsers": "run", publish: "refused", "publish-credentials": "refused", finish: "refused" },
  "backing-up": { "plan-browsers": "passed", "stage-browsers": "passed", publish: "run", "publish-credentials": "refused", finish: "refused" },
  publishing: { "plan-browsers": "passed", "stage-browsers": "passed", publish: "run", "publish-credentials": "run", finish: "run" },
} as const satisfies Record<ControlUpgradePhase, Record<ControlUpgradeEvent, "run" | "passed" | "refused">>);

export function controlUpgradeStep(phase: ControlUpgradePhase, event: ControlUpgradeEvent): "run" | "passed" | "refused" {
  return CONTROL_UPGRADE_TRANSITIONS[phase][event];
}
export function controlUpgradeRuns(receipt: StoppedControlUpgradeReceipt, event: "plan-browsers" | "stage-browsers"): receipt is Extract<StoppedControlUpgradeReceipt, { phase: "preparing" }>;
export function controlUpgradeRuns(receipt: StoppedControlUpgradeReceipt, event: "publish-credentials" | "finish"): receipt is Extract<StoppedControlUpgradeReceipt, { phase: "publishing" }>;
export function controlUpgradeRuns(receipt: StoppedControlUpgradeReceipt, event: ControlUpgradeEvent): boolean { return controlUpgradeStep(receipt.phase, event) === "run"; }

export const CONTROL_UPGRADE_RECEIPT_MAX_BYTES = 128 * 1024 * 1024;
export function assertControlUpgradeReceiptCapacity(receipt: unknown, reservedBytes: number): void {
  if (Buffer.byteLength(`${JSON.stringify(receipt)}\n`) + reservedBytes > CONTROL_UPGRADE_RECEIPT_MAX_BYTES) fail("profile-control-upgrade-evidence-too-large");
}
export function writeControlUpgradeReceipt(path: string, receipt: StoppedControlUpgradeReceipt): void {
  assertControlUpgradeReceiptCapacity(receipt, 0);
  atomicJson(path, receipt);
}

export function readControlUpgradeReceipt(path: string): StoppedControlUpgradeReceipt {
  assertNoSymlinkComponents(path);
  const file = readPrivateFile(path, { label: "lock", maxBytes: CONTROL_UPGRADE_RECEIPT_MAX_BYTES });
  if (file === undefined) fail("profile-control-upgrade-evidence-missing");
  const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(file.bytes));
  if (!z.looseObject({ schemaVersion: z.literal(3) }).safeParse(value).success) fail("profile-control-upgrade-pending-conversion-unsupported");
  return StoppedControlUpgradeReceiptSchema.parse(value);
}
