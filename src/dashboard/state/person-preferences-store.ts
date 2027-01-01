import { operatorFailureSentence } from "../../models/failures/error-catalog.js";
import type { EditableSettingsWire } from "../../models/dashboard/settings-editor.js";
import { resolvePersonPreferences } from "../../models/config/person-preferences.js";
import { mergeSettingsPatch, type SettingsPatch } from "../../models/config/settings.js";
import { canonicalJsonStringify } from "../../rules/validation/canonical-json.js";
import type { DashboardCommandBinding } from "../app/dashboard-app-model.js";
import type { DashboardClient } from "../client/index.js";
import type { PersonPreferencesState } from "../lib/person-preferences.js";
import { waitForVisibleOutcome } from "../lib/visible-read.js";
import { currentDocument, INITIAL_READ_UNAVAILABLE } from "../surfaces/settings/editor/settings-editor-reads.js";
import { dashboardVisible } from "./served-clock.js";
import { settingsReadResource, SettingsReadSuperseded } from "./settings-read-model.js";

export type PreferencesBinding = Pick<DashboardCommandBinding, "scope" | "executor">
  & { authority: Pick<DashboardCommandBinding["authority"], "epoch" | "now"> & Partial<Pick<DashboardCommandBinding["authority"], "dayState">> };

export interface PreferencesConnection {
  readonly client: DashboardClient;
  readonly binding: PreferencesBinding;
  readonly current: () => PreferencesBinding;
  readonly onConflict: () => void;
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
  model.state = next;
  for (const listener of model.listeners) listener();
}

export const patched = (preferences: PersonPreferencesState["value"], patch: SettingsPatch) => resolvePersonPreferences(mergeSettingsPatch({ preferences }, patch).preferences);
export const recheckRows = ({ rowWaiters }: PreferencesModel) => {
  for (const check of [...rowWaiters]) check();
};
export const failInitialRead = (model: PreferencesModel) => publishPreferences(model, { value: model.state.value, state: "failed", problem: operatorFailureSentence("SETTINGS_INITIAL_READ_UNAVAILABLE") });

export function editorResource(client: DashboardClient, { scope, authority }: PreferencesBinding, epoch = authority.epoch) {
  return settingsReadResource<EditableSettingsWire>(client, epoch, canonicalJsonStringify([scope.actorId, authority.epoch.bootstrap.descriptorHash]), "editor");
}

type EditorResource = ReturnType<typeof editorResource>;

function readPreferences(client: DashboardClient, resource: EditorResource, owner: { signal: AbortSignal; current: () => boolean }) {
  return resource.read(signal => currentDocument(client, resource, signal), INITIAL_READ_UNAVAILABLE, undefined, owner);
}

export function observePreferenceReads(model: PreferencesModel, client: DashboardClient, resource: EditorResource,
  { owns, accept }: { owns: () => boolean; accept: () => void }): () => void {
  let stale = resource.stale();
  let request: AbortController | undefined;
  const refresh = (reset: boolean) => {
    request?.abort();
    const controller = request = new AbortController();
    const generation = stale;
    const current = () => owns() && !controller.signal.aborted && resource.stale() === generation;
    const read = (retried = false) => {
      const state = resource.snapshot().state;
      if (!current() || state === "loaded" || reset && state === "failed") return;
      const owner = { signal: controller.signal, current };
      void readPreferences(client, resource, owner).catch((error: unknown) => {
        if (!retried && current() && error instanceof SettingsReadSuperseded && resource.snapshot().state === "idle") read(true);
      });
    };
    if (reset && !dashboardVisible()) void waitForVisibleOutcome(controller.signal).then(() => read());
    else read();
  };
  const changed = () => {
    if (!owns()) return;
    if (stale !== resource.stale()) {
      stale = resource.stale();
      model.document = undefined;
      if (model.state.state !== "saving") publishPreferences(model, { value: model.state.value, state: "loading" });
      refresh(true);
    } else if (resource.snapshot().state === "failed" && model.document === undefined && model.state.state !== "saving") failInitialRead(model);
    else accept();
  };
  const unsubscribe = resource.subscribe(changed);
  refresh(stale > 0 && resource.snapshot().state === "loading");
  return () => { unsubscribe(); request?.abort(); };
}
