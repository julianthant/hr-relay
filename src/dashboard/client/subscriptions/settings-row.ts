import type { EditableSettingsWire } from "../../../models/dashboard/settings-editor.js";
import type { StreamRow } from "../../../models/dashboard/subscription.js";

export type HeldSettings = Readonly<{ document?: EditableSettingsWire; unavailable: boolean }>;

export function applySettingsRow(state: { settings: HeldSettings | undefined }, row: Extract<StreamRow, { model: "settings" }>): boolean {
  const held = state.settings?.document;
  if (row.value.state === "available" && held !== undefined && row.value.value.revision < held.revision) return false;
  state.settings = row.value.state === "available" ? { document: row.value.value, unavailable: false }
    : { ...(held === undefined ? {} : { document: held }), unavailable: true };
  return true;
}
