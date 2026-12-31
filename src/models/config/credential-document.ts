import { z } from "zod";
import { deepFreeze } from "../../rules/validation/immutability.js";
import { CredentialEraseInputSchema } from "./credential-store.js";
import { ProtectedSettingsApplyInputSchema, ProtectedSettingsLastAppliedSchema, ProtectedStoreRecordSchema,
  PROTECTED_SETTINGS_SET_MARKER, initialProtectedStoreRecord } from "./protected-settings.js";

const SetValueIdsSchema = z.strictObject({
  ucpathUserId: z.uuid().optional(),
  ucpathPassword: z.uuid().optional(),
  timekeeperName: z.uuid().optional(),
  sharepointOnboardingRosterUrl: z.uuid().optional(),
  activityPersonPseudonym: z.uuid().optional(),
});

const CredentialMarkedOperationSchema = z.union([
  z.strictObject({ set: z.literal(PROTECTED_SETTINGS_SET_MARKER) }),
  z.strictObject({ clear: z.literal(true) }),
  z.strictObject({ erase: z.literal(true) }),
]);

const CredentialMarkedPatchSchema = z.strictObject({
  ucpathUserId: CredentialMarkedOperationSchema.optional(),
  ucpathPassword: CredentialMarkedOperationSchema.optional(),
  timekeeperName: CredentialMarkedOperationSchema.optional(),
  sharepointOnboardingRosterUrl: CredentialMarkedOperationSchema.optional(),
  activityPersonPseudonym: CredentialMarkedOperationSchema.optional(),
});

const CredentialReplayReceiptSchema = ProtectedSettingsLastAppliedSchema.extend({ updatedAt: z.string().datetime({ offset: true }) });
export const CredentialHistoryEntrySchema = z.strictObject({ receipt: CredentialReplayReceiptSchema,
  marked: CredentialMarkedPatchSchema, setValueIds: SetValueIdsSchema });
const CredentialLatestRequestSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("apply"), request: ProtectedSettingsApplyInputSchema }),
  z.strictObject({ kind: z.literal("erase"), request: CredentialEraseInputSchema, repairedExpectedRevision: z.number().int().safe().positive().optional() }),
]);
export const CredentialDocumentSchema = z.strictObject({
  schemaVersion: z.literal(5),
  record: ProtectedStoreRecordSchema,
  historyBaseRevision: z.number().int().safe().positive(),
  history: z.array(CredentialHistoryEntrySchema),
  retiredLegacy: z.strictObject({ commandIds: z.array(z.uuid()).max(100_000), writeIds: z.array(z.uuid()).max(100_000), valueIds: z.array(z.uuid()).max(100_000) }),
  latestRequest: CredentialLatestRequestSchema.optional(),
});

export type CredentialDocument = z.infer<typeof CredentialDocumentSchema>;

export function initialDocument(): CredentialDocument {
  return deepFreeze(CredentialDocumentSchema.parse({
    schemaVersion: 5,
    record: initialProtectedStoreRecord(),
    historyBaseRevision: 1, history: [],
    retiredLegacy: { commandIds: [], writeIds: [], valueIds: [] },
  }));
}
