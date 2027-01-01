import { ProfileFirstRunCheckSchema } from "../../../../../src/models/profiles/public-profile.js";
import {
  ChatGptAccountStatusSchema,
  ChatGptSignInStartResultSchema,
  ChatGptSignInCompletionSchema,
  ChatGptCancelResultSchema,
  ChatGptOcrTestResultSchema,
} from "../../../../../src/models/dashboard/chatgpt-account.js";
import { NativePathPickerResponseSchema } from "../../../../../src/models/dashboard/native-path-picker.js";
import { EditableSettingsWireSchema, LaunchSettingsWireSchema } from "../../../../../src/models/dashboard/settings-editor.js";
import { StorageDoctorWireSchema, StorageDoctorLatestWireSchema } from "../../../../../src/models/dashboard/storage.js";
import { ClearRunHistoryRequestSchema, ClearRunHistoryResultSchema } from "../../../../../src/models/dashboard/run-history.js";
import type { RedactionSurface, SurfaceLeafOrigin } from "./surface-contract.js";

export const operatorAdministrationCatalog: {
  readonly surfaces: {
    readonly storageHistoryAndSettings: readonly RedactionSurface[];
    readonly profileAccountAndPicker: readonly RedactionSurface[];
  };
  readonly origins: {
    readonly profileAndAccount: readonly SurfaceLeafOrigin[];
    readonly settingsAndPicker: readonly SurfaceLeafOrigin[];
    readonly storageDoctor: readonly SurfaceLeafOrigin[];
  };
} = {
  surfaces: {
    storageHistoryAndSettings: [
      { id: "wire/storage-doctor", egress: "operator-loopback", module: "src/models/dashboard/storage.ts", schema: StorageDoctorWireSchema },
      { id: "request/clear-run-history", egress: "operator-loopback", module: "src/models/dashboard/run-history.ts", schema: ClearRunHistoryRequestSchema },
      { id: "wire/clear-run-history-result", egress: "operator-loopback", module: "src/models/dashboard/run-history.ts", schema: ClearRunHistoryResultSchema },
      { id: "wire/storage-doctor-latest", egress: "operator-loopback", module: "src/models/dashboard/storage.ts", schema: StorageDoctorLatestWireSchema },
      { id: "wire/editable-settings", egress: "operator-loopback", module: "src/models/dashboard/settings-editor.ts", schema: EditableSettingsWireSchema },
      { id: "wire/launch-settings", egress: "operator-loopback", module: "src/models/dashboard/settings-editor.ts", schema: LaunchSettingsWireSchema },
    ],
    profileAccountAndPicker: [
      { id: "wire/profile-first-run-check", egress: "operator-loopback", module: "src/models/profiles/public-profile.ts", schema: ProfileFirstRunCheckSchema },
      { id: "wire/chatgpt-ocr-test", egress: "operator-loopback", module: "src/models/dashboard/chatgpt-account.ts", schema: ChatGptOcrTestResultSchema },
      { id: "wire/chatgpt-account", egress: "operator-loopback", module: "src/models/dashboard/chatgpt-account.ts", schema: ChatGptAccountStatusSchema },
      { id: "wire/chatgpt-start", egress: "operator-loopback", module: "src/models/dashboard/chatgpt-account.ts", schema: ChatGptSignInStartResultSchema },
      { id: "wire/chatgpt-completion", egress: "operator-loopback", module: "src/models/dashboard/chatgpt-account.ts", schema: ChatGptSignInCompletionSchema },
      { id: "wire/chatgpt-cancel", egress: "operator-loopback", module: "src/models/dashboard/chatgpt-account.ts", schema: ChatGptCancelResultSchema },
      { id: "wire/native-path-picker", egress: "operator-loopback", module: "src/models/dashboard/native-path-picker.ts", schema: NativePathPickerResponseSchema },
    ],
  },
  origins: {
    profileAndAccount: [
      { surface: "wire/chatgpt-ocr-test", path: "model", origin: "external-text" },
      { surface: "wire/profile-first-run-check", path: "report.results[].summary", origin: "local-filesystem-name" },
      { surface: "wire/profile-first-run-check", path: "report.results[].availableFor[]", origin: "repository-authored" },
      { surface: "wire/profile-first-run-check", path: "report.results[].impact", origin: "repository-authored" },
      { surface: "wire/profile-first-run-check", path: "report.results[].remediation", origin: "repository-authored" },
      { surface: "wire/chatgpt-ocr-test", path: "message", origin: "repository-authored" },
      { surface: "wire/chatgpt-account", path: "account.account.message", origin: "repository-authored" },
      { surface: "wire/chatgpt-account", path: "account.account.name", origin: "external-text" },
      { surface: "wire/chatgpt-account", path: "account.message", origin: "repository-authored" },
      { surface: "wire/chatgpt-account", path: "account.name", origin: "external-text" },
      { surface: "wire/chatgpt-start", path: "message", origin: "repository-authored" },
      { surface: "wire/chatgpt-completion", path: "account.message", origin: "repository-authored" },
      { surface: "wire/chatgpt-completion", path: "account.name", origin: "external-text" },
      { surface: "wire/chatgpt-completion", path: "message", origin: "repository-authored" },
      { surface: "wire/chatgpt-cancel", path: "message", origin: "repository-authored" },
    ],
    settingsAndPicker: [
      { surface: "wire/editable-settings", path: "deployment", origin: "repository-authored" },
      { surface: "wire/editable-settings", path: "protectedSettings.readback.entries", origin: "repository-authored" },
      { surface: "wire/editable-settings", path: "protectedSettings.entries.ucpathPassword.value", origin: "protected-value" },
      { surface: "wire/editable-settings", path: "protectedSettings.entries.ucpathUserId.value", origin: "protected-value" },
      { surface: "wire/editable-settings", path: "protectedSettings.rows[].label", origin: "repository-authored" },
      { surface: "wire/editable-settings", path: "protectedSettings.rows[].purpose", origin: "repository-authored" },
      { surface: "wire/editable-settings", path: "sections[].leaves[].catalogKey", origin: "repository-authored" },
      { surface: "wire/editable-settings", path: "sections[].leaves[].control.fields[].name", origin: "repository-authored" },
      { surface: "wire/editable-settings", path: "sections[].leaves[].path", origin: "repository-authored" },
      { surface: "wire/editable-settings", path: "sections[].leaves[].defaultValue[]", origin: "repository-authored" },
      { surface: "wire/editable-settings", path: "sections[].leaves[].activeValue", origin: "operator-authored" },
      { surface: "wire/native-path-picker", path: "path", origin: "external-text" },
      { surface: "wire/editable-settings", path: "sections[].leaves[].activeValue[]", origin: "operator-authored" },
      { surface: "wire/editable-settings", path: "sections[].leaves[].effectiveValue[]", origin: "operator-authored" },
      { surface: "wire/editable-settings", path: "sections[].leaves[].settingsValue[]", origin: "operator-authored" },
      { surface: "wire/editable-settings", path: "sections[].description", origin: "repository-authored" },
      { surface: "wire/editable-settings", path: "sections[].label", origin: "repository-authored" },
      { surface: "wire/editable-settings", path: "sections[].leaves[].defaultValue", origin: "repository-authored" },
      { surface: "wire/editable-settings", path: "sections[].leaves[].description", origin: "repository-authored" },
      { surface: "wire/editable-settings", path: "sections[].leaves[].effectiveValue", origin: "operator-authored" },
      { surface: "wire/editable-settings", path: "sections[].leaves[].hazard", origin: "repository-authored" },
      { surface: "wire/editable-settings", path: "sections[].leaves[].label", origin: "repository-authored" },
      { surface: "wire/editable-settings", path: "sections[].leaves[].settingsValue", origin: "operator-authored" },
      { surface: "wire/editable-settings", path: "sections[].leaves[].unit", origin: "repository-authored" },
    ],
    storageDoctor: [
      { surface: "wire/storage-doctor", path: "authorityUpgrades.cause.summary", origin: "repository-authored" },
      { surface: "wire/storage-doctor", path: "recovery.cause.summary", origin: "repository-authored" },
      { surface: "wire/storage-doctor", path: "protectedSettings.cause.summary", origin: "repository-authored" },
      { surface: "wire/storage-doctor", path: "authority.cause.summary", origin: "external-text" },
      { surface: "wire/storage-doctor", path: "backup.cause.summary", origin: "external-text" },
      { surface: "wire/storage-doctor", path: "backup.latest.generationGap.reason", origin: "repository-authored" },
      { surface: "wire/storage-doctor", path: "backup.latest.restoreEligibility.reason", origin: "repository-authored" },
      { surface: "wire/storage-doctor", path: "counts.cause.summary", origin: "external-text" },
      { surface: "wire/storage-doctor", path: "spanAuthority.cause.summary", origin: "external-text" },
      { surface: "wire/storage-doctor", path: "spanAuthority.problems[].summary", origin: "external-text" },
      { surface: "wire/storage-doctor", path: "restoreCandidates[].cause.summary", origin: "external-text" },
      { surface: "wire/storage-doctor", path: "restoreCandidates[].generationGap.reason", origin: "repository-authored" },
      { surface: "wire/storage-doctor", path: "restoreCandidates[].restoreEligibility.reason", origin: "repository-authored" },
      { surface: "wire/storage-doctor", path: "service.message", origin: "repository-authored" },
      { surface: "wire/storage-doctor", path: "service.reason", origin: "repository-authored" },

      { surface: "wire/storage-doctor", path: "spanAuthority.problems[].recordKey", origin: "repository-authored" },

      { surface: "wire/storage-doctor-latest", path: "report.authorityUpgrades.cause.summary", origin: "repository-authored" },
      { surface: "wire/storage-doctor-latest", path: "report.recovery.cause.summary", origin: "repository-authored" },
      { surface: "wire/storage-doctor-latest", path: "report.protectedSettings.cause.summary", origin: "repository-authored" },
      { surface: "wire/storage-doctor-latest", path: "report.authority.cause.summary", origin: "external-text" },
      { surface: "wire/storage-doctor-latest", path: "report.backup.cause.summary", origin: "external-text" },
      { surface: "wire/storage-doctor-latest", path: "report.backup.latest.generationGap.reason", origin: "repository-authored" },
      { surface: "wire/storage-doctor-latest", path: "report.backup.latest.restoreEligibility.reason", origin: "repository-authored" },
      { surface: "wire/storage-doctor-latest", path: "report.counts.cause.summary", origin: "external-text" },
      { surface: "wire/storage-doctor-latest", path: "report.spanAuthority.cause.summary", origin: "external-text" },
      { surface: "wire/storage-doctor-latest", path: "report.spanAuthority.problems[].summary", origin: "external-text" },
      { surface: "wire/storage-doctor-latest", path: "report.restoreCandidates[].cause.summary", origin: "external-text" },
      { surface: "wire/storage-doctor-latest", path: "report.restoreCandidates[].generationGap.reason", origin: "repository-authored" },
      { surface: "wire/storage-doctor-latest", path: "report.restoreCandidates[].restoreEligibility.reason", origin: "repository-authored" },
      { surface: "wire/storage-doctor-latest", path: "report.service.message", origin: "repository-authored" },
      { surface: "wire/storage-doctor-latest", path: "report.service.reason", origin: "repository-authored" },
      { surface: "wire/storage-doctor-latest", path: "report.spanAuthority.problems[].recordKey", origin: "repository-authored" },
    ],
  },
};
