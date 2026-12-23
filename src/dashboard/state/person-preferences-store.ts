import { operatorFailureSentence } from "../../models/failures/error-catalog.js";
import type { EditableSettingsWire } from "../../models/dashboard/settings-editor.js";
import { resolvePersonPreferences } from "../../models/config/person-preferences.js";
import { mergeSettingsPatch, type SettingsPatch } from "../../models/config/settings.js";
import { canonicalJsonStringify } from "../../rules/validation/canonical-json.js";
import type { DashboardCommandBinding } from "../app/dashboard-app-model.js";
import type { DashboardClient } from "../client/index.js";
import type { PersonPreferencesState } from "../lib/person-preferences.js";
import { settingsReadResource } from "./settings-read-model.js";

export type PreferencesBinding = Pick<DashboardCommandBinding, "scope" | "executor">
  & { authority: Pick<DashboardCommandBinding["authority"], "epoch" | "now"> & Partial<Pick<DashboardCommandBinding["authority"], "dayState">> };

export interface PreferencesConnection {
  readonly client: DashboardClient;
  readonly binding: PreferencesBinding;
  readonly current: () => PreferencesBinding;
  readonly failed?: (problem: string) => void;
}

export interface PreferencesModel {
  state: PersonPreferencesState;
  generation: number;
  connection?: PreferencesConnection;
  document?: EditableSettingsWire;
  readonly listeners: Set<() => void>;
  readonly rowWaiters: Set<() => void>;
}

export function publishPreferences(model: PreferencesModel, next: PersonPreferencesState): void {
  const { problem: shown } = model.state;
  model.state = next;
  for (const listener of model.listeners) listener();
  if (next.problem !== undefined && next.problem !== shown) model.connection?.failed?.(next.problem);
}

export const patched = (preferences: PersonPreferencesState["value"], patch: SettingsPatch) => resolvePersonPreferences(mergeSettingsPatch({ preferences }, patch).preferences);
export const recheckRows = ({ rowWaiters }: PreferencesModel) => {
  for (const check of [...rowWaiters]) check();
};
export const failInitialRead = (model: PreferencesModel) => publishPreferences(model, { value: model.state.value, state: "failed", problem: operatorFailureSentence("SETTINGS_INITIAL_READ_UNAVAILABLE") });

export function editorResource(client: DashboardClient, { scope, authority }: PreferencesBinding, epoch = authority.epoch) {
  return settingsReadResource<EditableSettingsWire>(client, epoch, canonicalJsonStringify([scope.actorId, authority.epoch.bootstrap.descriptorHash]), "editor");
}
