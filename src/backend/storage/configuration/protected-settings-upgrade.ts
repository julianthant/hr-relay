import { z } from "zod";
import type { RuntimeAdmission } from "../admission/admission.js";
import { readStoppedProtectedRecord } from "./canonical-credential-store.js";
import { inspectProtectedSettingsSource } from "./stopped-protected-document.js";

export {
  STOPPED_PROTECTED_SETTINGS_SCHEMA_HASH,
  StoppedProtectedSettingsNameSchema,
  StoppedProtectedSettingsApplyInputSchema,
  StoppedProtectedStoreRecordSchema,
  convertProtectedSettings,
  inspectProtectedSettingsSource,
} from "./stopped-protected-document.js";

export function stoppedProfileOwnsCredentialCommand(admission: RuntimeAdmission, purpose: "logout" | "layout" | "startup-recovery", commandId: string): boolean {
  const id = z.uuid().parse(commandId), frame = readStoppedProtectedRecord(admission, purpose);
  const document = inspectProtectedSettingsSource(frame.value);
  if (frame.revision !== document.record.revision) throw new Error("credential store protected.json disagrees with its authenticated revision");
  return document.retiredLegacy.commandIds.includes(id) || document.history.some(({ receipt }) => receipt.commandId === id);
}
