import { z } from "zod";
import { MarkedProtectedSettingsPatchSchema, ProtectedSettingsPatchSchema } from "../../../models/config/protected-settings.js";
import { SettingsLeafOperationSchema, SettingsPatchSchema } from "../../../models/config/settings.js";
import { RETIRED_PANEL_MODE, RetiredPanelModeSchema, SettingsSchemaWithPanelMode } from "../../../models/config/settings-record-conversion.js";
import { FingerprintSchema, PositiveIntSchema } from "../../identity/ids.js";
import { CommandEnvelopeFields } from "./envelope.js";

export const SettingsCommandRequestSchema = z.strictObject({
  ...CommandEnvelopeFields,
  family: z.literal("settings"),
  type: z.literal("apply-settings"),
  target: z.strictObject({ expectedRevision: PositiveIntSchema }),
  payload: z.strictObject({
    settingsSchemaHash: FingerprintSchema,
    patchFingerprint: FingerprintSchema,
    patch: z.record(z.string().min(1), SettingsLeafOperationSchema),
  }).superRefine((payload, context) => {
    const path = `preferences.${RETIRED_PANEL_MODE}`;
    const { [path]: retired, ...current } = payload.patch;
    const historical = retired !== undefined && SettingsSchemaWithPanelMode.safeParse(payload.settingsSchemaHash).success;
    if (historical) {
      if ("set" in retired && !RetiredPanelModeSchema.safeParse(retired.set).success) {
        context.addIssue({ code: "custom", path: ["patch", path], message: `settings path ${path} has an invalid historical value` });
      }
      if (Object.keys(current).length === 0) return;
    }
    const ordinary = SettingsPatchSchema.safeParse(historical ? current : payload.patch);
    if (!ordinary.success) for (const issue of ordinary.error.issues) context.addIssue({ ...issue, path: ["patch", ...issue.path] });
  }),
});

export const ProtectedSettingsCommandRequestSchema = z.strictObject({
  ...CommandEnvelopeFields,
  family: z.literal("settings"),
  type: z.literal("apply-protected-settings"),
  target: z.strictObject({ expectedRevision: PositiveIntSchema }),
  payload: z.strictObject({
    protectedSchemaHash: FingerprintSchema,
    writeId: z.uuid(),
    entries: ProtectedSettingsPatchSchema,
  }),
});

/** The only protected command shape permitted in the durable journal and audit. */
export const MarkedProtectedSettingsCommandRequestSchema =
  z.strictObject({
    ...CommandEnvelopeFields,
    family: z.literal("settings"),
    type: z.literal("apply-protected-settings"),
    target: z.strictObject({ expectedRevision: PositiveIntSchema }),
    payload: z.strictObject({
      protectedSchemaHash: FingerprintSchema,
      writeId: z.uuid(),
      entries: MarkedProtectedSettingsPatchSchema,
    }),
  });

/** The public boundary accepts values; the durable schema additionally accepts the marked form because command/audit rows must never retain protected data. */
export const SettingsCommandFamilyRequestSchema = z.union([
  ProtectedSettingsCommandRequestSchema,
  MarkedProtectedSettingsCommandRequestSchema,
  SettingsCommandRequestSchema,
]);
