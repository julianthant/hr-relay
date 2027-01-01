import type { CommandExecutionOptions, CommandReadbackVerification } from "../app/commands/command-executor.js";
import { commandAttemptView } from "../app/commands/command-outcome.js";
import { EditableSettingsWireSchema, type EditableSettingsWire } from "../../models/dashboard/settings-editor.js";
import { PersonPreferencesSchema, NEUTRAL_PERSON_PREFERENCES, resolvePersonPreferences } from "../../models/config/person-preferences.js";
import { deriveSettingsPatchFingerprint, mergeSettingsPatch, type SettingsPatch } from "../../models/config/settings.js";
import { SettingsCommandRequestSchema } from "../../rules/commands/commands.js";
import type { DashboardClient } from "../client/index.js";
import type { PersonPreferencesPort, PersonPreferencesState } from "../lib/person-preferences.js";
import { keepNewerProtected, ordinaryReadbackState, checkedSettingsResult, settingsSaveFailure } from "../surfaces/settings/editor/settings-attempt-model.js";
import { ordinaryReadbackConfirms, settingsChanged, settingsLeaves } from "../surfaces/settings/editor/settings-draft-model.js";
import { orderedSave } from "../surfaces/settings/editor/settings-editor-save.js";
import { readBack } from "../app/commands/command-readback.js";
import { READ_ONLY_REASONS } from "./dashboard-access-model.js";
import { settingsRowAt } from "../client/subscriptions/row-store.js";
import { clearSettingsReads } from "./settings-read-model.js";
import { dropKeptResults } from "./async-resource.js";
import { editorResource, failInitialRead, observePreferenceReads, patched, publishPreferences, recheckRows,
  type PreferencesBinding, type PreferencesConnection, type PreferencesModel } from "./person-preferences-store.js";

export function preferencesFromSettings(document: EditableSettingsWire) {
  const patch = Object.fromEntries(document.sections.flatMap(section => section.leaves)
    .filter(leaf => leaf.path.startsWith("preferences.")).map(leaf => [leaf.path, { set: leaf.effectiveValue }]));
  return resolvePersonPreferences(mergeSettingsPatch({}, patch).preferences);
}

interface PreferencesSave {
  readonly active: PreferencesConnection;
  readonly binding: PreferencesBinding;
  readonly command: ReturnType<typeof preferencesCommand>;
  readonly patch: SettingsPatch;
  readonly previous: PersonPreferencesState["value"];
  readback?: EditableSettingsWire;
  joinFailure?: unknown;
}

function preferencesCommand({ scope, authority }: PreferencesBinding, document: EditableSettingsWire, patch: SettingsPatch) {
  return SettingsCommandRequestSchema.parse({ commandId: crypto.randomUUID(), requestedAt: authority.now(),
    requestedBy: scope.actorId, source: "person-preferences", family: "settings", type: "apply-settings",
    target: { expectedRevision: document.revision }, payload: { settingsSchemaHash: document.settingsSchemaHash,
      patchFingerprint: deriveSettingsPatchFingerprint(patch), patch } });
}

function streamEnded(model: PreferencesModel, { active, binding }: PreferencesSave): boolean {
  if (model.connection !== active) return true;
  const day = active.current().authority.dayState;
  return day?.rows !== binding.authority.dayState?.rows || day?.connection.state === "stopped";
}

async function verifySave(model: PreferencesModel, save: PreferencesSave, reply: Parameters<CommandExecutionOptions["readback"]>[1]): Promise<CommandReadbackVerification> {
  const { active, binding, command } = save, rows = binding.authority.dayState?.rows;
  const result = checkedSettingsResult(command, reply);
  const revision = result.state === "applied" || result.state === "already-applied" ? result.settingsRevision : undefined;
  let readback: EditableSettingsWire;
  if (revision === undefined || rows === undefined) readback = EditableSettingsWireSchema.parse(await active.client.editableSettings());
  else {
    try {
      readback = await settingsRowAt(rows, revision, () => streamEnded(model, save), model.rowWaiters);
    } catch (error) {
      save.joinFailure = error;
      throw error;
    }
  }
  save.readback = readback;
  const verification = ordinaryReadbackState(command, result, readback);
  return { state: verification === "confirmed" ? "matched" : verification === "superseded" ? "conflict" : "mismatch", evidence: readback };
}

async function recheckUnknown({ active, binding, command, patch, readback }: PreferencesSave): Promise<EditableSettingsWire | undefined> {
  const served = await readBack(
    async signal => EditableSettingsWireSchema.parse(await active.client.editableSettings({ signal })),
    served => ordinaryReadbackConfirms(served, patch),
  ) ?? readback;
  binding.executor.resolve(command.commandId, served !== undefined && ordinaryReadbackConfirms(served, patch), binding.scope);
  return served;
}

function settleSave(model: PreferencesModel, { active, binding, patch, previous, readback }: PreferencesSave, confirmed: boolean, unknown = false): boolean | "recovered" {
  const resource = editorResource(active.client, binding, active.binding.authority.epoch);
  const shown = resource.snapshot().value;
  const latest = readback ? keepNewerProtected(readback, shown) : shown;
  const landed = readback !== undefined && latest !== undefined && ordinaryReadbackConfirms(latest, patch);
  if (latest && latest !== shown) resource.accept(latest);
  model.document = latest;
  const value = latest ? preferencesFromSettings(latest) : previous;
  publishPreferences(model, landed ? { value, state: "ready" } : { value, state: "ready", problem: settingsSaveFailure(unknown && !readback).title });
  return landed ? confirmed ? true : "recovered" : false;
}

async function savePreferences(model: PreferencesModel, patch: SettingsPatch): Promise<boolean | "recovered"> {
  const { state, connection: active, document, generation: started } = model;
  if (state.state !== "ready" || active === undefined || document === undefined) return false;
  const binding = active.current(), { executor, scope } = binding;
  const command = preferencesCommand(binding, document, patch);
  const save: PreferencesSave = { active, binding, command, patch, previous: state.value };
  publishPreferences(model, { value: patched(state.value, patch), state: "saving" });
  const outcome = await executor.execute(command, { scope, readback: (_request, reply) => verifySave(model, save, reply) });
  const joined = save.joinFailure === undefined;
  if (!joined) executor.resolve(command.commandId, false, scope);
  if (started !== model.generation) return false;
  if (!joined) return settleSave(model, save, false, true);
  const unknown = commandAttemptView(outcome).view === "unknown";
  if (unknown) {
    publishPreferences(model, { ...model.state, problem: settingsSaveFailure(true).title });
    save.readback = await recheckUnknown(save);
    if (started !== model.generation) return false;
  }
  return settleSave(model, save, outcome.kind === "confirmed", unknown);
}

function connectPreferences(model: PreferencesModel, connection: PreferencesConnection): () => void {
  const { client, binding } = connection;
  model.generation += 1;
  const started = model.generation;
  const owns = () => started === model.generation && connection.current().scope === binding.scope;
  model.connection = connection;
  const resource = editorResource(client, binding);
  const accept = () => {
    const observed = resource.snapshot();
    if (!owns() || model.state.state === "saving" || observed.state !== "loaded") return;
    model.document = observed.value;
    publishPreferences(model, { value: preferencesFromSettings(observed.value), state: "ready" });
  };
  const rows = binding.authority.dayState?.rows;
  const unsubscribe = rows === undefined ? observePreferenceReads(model, client, resource, { owns, accept }) : resource.subscribe(accept);
  accept();
  const takeRow = () => {
    const held = rows?.settings();
    if (held?.unavailable === true && held.document === undefined && owns()) failInitialRead(model);
    if (!owns() || held?.document === undefined || held.unavailable || (resource.snapshot().value?.revision ?? -1) >= held.document.revision) return;
    resource.accept(keepNewerProtected(held.document, resource.snapshot().value), held);
  };
  const unsubscribeRows = rows?.subscribe(takeRow);
  if (rows !== undefined) takeRow();
  return () => {
    unsubscribe();
    unsubscribeRows?.();
    model.generation += 1;
    model.connection = undefined;
    model.document = undefined;
    if (resource.idle() && resource.snapshot().state !== "loading") resource.reset();
    recheckRows(model);
    if (model.state.state === "saving") publishPreferences(model, { value: model.state.value, state: "loading" });
  };
}

function clearPreferences(model: PreferencesModel): void {
  model.generation += 1;
  if (model.connection !== undefined) {
    clearSettingsReads(model.connection.client);
    dropKeptResults(model.connection.client);
  }
  model.connection = undefined;
  model.document = undefined;
  model.state = { value: NEUTRAL_PERSON_PREFERENCES, state: "signed-out" };
}

const OPENING_STATE = { person: "loading", preview: "ready", sample: "ready", unavailable: "failed", loading: "loading", "signed-out": "signed-out" } as const;

export function createPersonPreferences(mode: keyof typeof OPENING_STATE, preview = NEUTRAL_PERSON_PREFERENCES) {
  const readOnlyReason = mode === "sample" || mode === "unavailable" || mode === "loading" ? READ_ONLY_REASONS[mode] : undefined;
  const model: PreferencesModel = { generation: 0, listeners: new Set(), rowWaiters: new Set(),
    state: { value: mode === "preview" ? PersonPreferencesSchema.parse(preview) : NEUTRAL_PERSON_PREFERENCES, state: OPENING_STATE[mode], readOnlyReason } };
  const port: PersonPreferencesPort = {
    snapshot: () => model.state,
    subscribe(listener) {
      model.listeners.add(listener);
      return () => {
        model.listeners.delete(listener);
      };
    },

    async change(patch, validate, showsConflict): Promise<boolean | "recovered"> {
      if (!Object.keys(patch).every(path => path.startsWith("preferences."))) throw new Error("person-preferences-path-invalid");
      if (mode === "sample" && !Object.keys(patch).every(path => path === "preferences.selectedWorkflowId")) return false;
      if (mode !== "preview" && mode !== "sample") {
        const { connection: active, document } = model;
        if (!active || !document) return false;
        return orderedSave(active.binding.executor, async () => {
          if (model.connection !== active || !model.document) return false;
          if (document !== model.document && settingsChanged(settingsLeaves(document), model.document, patch)) {
            if (ordinaryReadbackConfirms(model.document, patch)) return "recovered";
            if (!showsConflict?.(model.state.value)) active.onConflict();
            return false;
          }
          validate?.(model.state.value);
          return savePreferences(model, patch);
        });
      }
      publishPreferences(model, { value: patched(model.state.value, patch), state: "ready", readOnlyReason });
      return true;
    },
  };
  return Object.assign(port, {
    connect: (client: DashboardClient, binding: PreferencesBinding, current: () => PreferencesBinding, onConflict: () => void): () => void =>
      mode === "person" ? connectPreferences(model, { client, binding, current, onConflict }) : () => {},
    streamChanged: () => recheckRows(model),
    clear: () => clearPreferences(model),
  });
}
export type PersonPreferencesOwner = ReturnType<typeof createPersonPreferences>;
