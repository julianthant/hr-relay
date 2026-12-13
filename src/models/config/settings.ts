import { z } from "zod";
import { CommandIdSchema, FingerprintSchema, PositiveIntSchema } from "../../rules/identity/ids.js";
import { canonicalJsonStringify } from "../../rules/validation/canonical-json.js";
import { deepFreeze } from "../../rules/validation/immutability.js";
import { sha256Hex } from "../../rules/validation/sha256.js";
import { deriveSchemaHash } from "../validation/schema-bound-value.js";
import { EditableSettingsOverrideSchema } from "./schema.js";
import { SettingsPatchSchema } from "./settings-patch.js";

export const SETTINGS_SCHEMA_HASH = deriveSchemaHash(EditableSettingsOverrideSchema, "input");

export function derivePersistedSettingsFingerprint(settings: unknown): string {
  const parsed = EditableSettingsOverrideSchema.parse(settings);
  return FingerprintSchema.parse(sha256Hex(
    `hrauto:persisted-settings:v1\0${canonicalJsonStringify(parsed)}`,
  ));
}

export const SettingsFileRecordSchema = z.strictObject({
  revision: PositiveIntSchema,
  settingsSchemaHash: FingerprintSchema,
  settingsFingerprint: FingerprintSchema,
  settings: EditableSettingsOverrideSchema,
  lastApplied: z.strictObject({
    commandId: CommandIdSchema,
    commandFingerprint: FingerprintSchema,
    expectedRevision: PositiveIntSchema,
    settingsSchemaHash: FingerprintSchema,
    patchFingerprint: FingerprintSchema,
  }).optional(),
}).superRefine((record, context) => {
  if (record.settingsSchemaHash !== SETTINGS_SCHEMA_HASH) {
    context.addIssue({
      code: "custom",
      path: ["settingsSchemaHash"],
      message: `persisted settings schema ${record.settingsSchemaHash} does not match this build's ${SETTINGS_SCHEMA_HASH}`,
    });
  }
  const expectedFingerprint = derivePersistedSettingsFingerprint(record.settings);
  if (record.settingsFingerprint !== expectedFingerprint) {
    context.addIssue({
      code: "custom",
      path: ["settingsFingerprint"],
      message: `persisted settings fingerprint ${record.settingsFingerprint} does not match its strict settings value`,
    });
  }
}).superRefine((record, context) => {
  if (record.revision === 1) {
    if (record.lastApplied !== undefined) {
      context.addIssue({
        code: "custom",
        path: ["lastApplied"],
        message: "settings revision 1 is the never-applied baseline and cannot name a last command",
      });
    }
    if (record.settingsFingerprint !== derivePersistedSettingsFingerprint({})) {
      context.addIssue({
        code: "custom",
        path: ["settings"],
        message: "settings revision 1 is the never-applied baseline and must contain empty overrides",
      });
    }
    return;
  }
  if (record.lastApplied === undefined) {
    context.addIssue({
      code: "custom",
      path: ["lastApplied"],
      message: `settings revision ${String(record.revision)} must name the command that produced it`,
    });
    return;
  }
  if (record.lastApplied.expectedRevision + 1 !== record.revision) {
    context.addIssue({
      code: "custom",
      path: ["lastApplied", "expectedRevision"],
      message: `last applied settings revision ${String(record.lastApplied.expectedRevision)} must advance exactly to ${String(record.revision)}`,
    });
  }
  if (record.lastApplied.settingsSchemaHash !== record.settingsSchemaHash) {
    context.addIssue({
      code: "custom",
      path: ["lastApplied", "settingsSchemaHash"],
      message: "last applied settings schema must equal the persisted record schema",
    });
  }
});

export const SettingsApplyInputSchema = z.strictObject({
  commandId: CommandIdSchema,
  commandFingerprint: FingerprintSchema,
  expectedRevision: PositiveIntSchema,
  settingsSchemaHash: FingerprintSchema,
  patchFingerprint: FingerprintSchema,
  patch: SettingsPatchSchema,
});

export const SettingsApplyRejectionCodeSchema = z.enum([
  "schema-mismatch",
  "patch-fingerprint-mismatch",
  "envelope-fingerprint-mismatch",
  "not-editable",
  "invalid-value",
  "cross-field-invalid",
  "document-too-large",
  "directory-integrity",
  "lock-unavailable",
  "command-divergent",
  "write-id-reused",
]);

export const SettingsApplyRefusalSchema = z.discriminatedUnion("state", [
  z.strictObject({
    state: z.literal("conflict"),
    currentRevision: PositiveIntSchema,
    message: z.string().min(1),
  }),
  z.strictObject({
    state: z.literal("rejected"),
    code: SettingsApplyRejectionCodeSchema,
    message: z.string().min(1),
  }),
]);

export type SettingsFileRecord = z.infer<typeof SettingsFileRecordSchema>;
export type SettingsApplyInput = z.infer<typeof SettingsApplyInputSchema>;
export type SettingsApplyRejectionCode = z.infer<typeof SettingsApplyRejectionCodeSchema>;
export type SettingsApplyRefusal = z.infer<typeof SettingsApplyRefusalSchema>;
export const SettingsRuntimeIdentitySchema = z.strictObject({
  settingsRevision: PositiveIntSchema,
  settingsSchemaHash: FingerprintSchema,
  settingsFingerprint: FingerprintSchema,
  configFingerprint: FingerprintSchema,
});
export type SettingsRuntimeIdentity = z.infer<typeof SettingsRuntimeIdentitySchema>;

export const SettingsRuntimeStatusSchema = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("current"), identity: SettingsRuntimeIdentitySchema }),
  z.strictObject({
    state: z.literal("restart-required"),
    active: SettingsRuntimeIdentitySchema,
    persisted: SettingsRuntimeIdentitySchema,
  }),
]);
export type SettingsRuntimeStatus = z.infer<typeof SettingsRuntimeStatusSchema>;

export const SettingsRecordSchema = z.strictObject({
  revision: PositiveIntSchema,
  settingsSchemaHash: FingerprintSchema,
  settingsFingerprint: FingerprintSchema,
  settings: EditableSettingsOverrideSchema,
}).superRefine((record, context) => {
  if (record.settingsSchemaHash !== SETTINGS_SCHEMA_HASH
    || record.settingsFingerprint !== derivePersistedSettingsFingerprint(record.settings)
    || (record.revision === 1 && record.settingsFingerprint !== derivePersistedSettingsFingerprint({}))) {
    context.addIssue({ code: "custom", message: "settings value identity is invalid" });
  }
});

export function settingsRuntimeIdentity(
  recordInput: unknown,
  configFingerprint: string,
): SettingsRuntimeIdentity {
  const record = SettingsRecordSchema.parse(recordInput);
  return deepFreeze(SettingsRuntimeIdentitySchema.parse({
    settingsRevision: record.revision,
    settingsSchemaHash: record.settingsSchemaHash,
    settingsFingerprint: record.settingsFingerprint,
    configFingerprint,
  }));
}

export function initialSettingsFileRecord(): SettingsFileRecord {
  const settings = EditableSettingsOverrideSchema.parse({});
  return deepFreeze(SettingsFileRecordSchema.parse({
    revision: 1,
    settingsSchemaHash: SETTINGS_SCHEMA_HASH,
    settingsFingerprint: derivePersistedSettingsFingerprint(settings),
    settings,
  }));
}

export {
  SettingsLeafOperationSchema, isRetiredSettingsPath, containsRetiredSettingsPatch, SettingsPatchSchema,
  deriveRawSettingsPatchFingerprint, deriveSettingsPatchFingerprint, type SettingsPatch,
  mergeSettingsPatch,
} from "./settings-patch.js";
