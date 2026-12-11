import { operatorFailureSentence } from "../../models/failures/error-catalog.js";
import { commandAttemptView } from "../app/commands/command-outcome.js";
import { EditableSettingsWireSchema, type EditableSettingsWire } from "../../models/dashboard/settings-editor.js";
import { PersonPreferencesSchema, NEUTRAL_PERSON_PREFERENCES, resolvePersonPreferences } from "../../models/config/person-preferences.js";
import { deriveSettingsPatchFingerprint, mergeSettingsPatch, type SettingsPatch } from "../../models/config/settings.js";
import { SettingsCommandRequestSchema } from "../../rules/commands/commands.js";
import { canonicalJsonStringify } from "../../rules/validation/canonical-json.js";
import type { DashboardCommandBinding } from "../app/dashboard-app-model.js";
import type { DashboardClient } from "../client/index.js";
import type { PersonPreferencesPort, PersonPreferencesState } from "../lib/person-preferences.js";
import { keepNewerProtected, ordinaryReadbackState, checkedSettingsResult, settingsSaveFailure } from "../surfaces/settings/editor/settings-attempt-model.js";
import { ordinaryReadbackConfirms } from "../surfaces/settings/editor/settings-draft-model.js";
import { readBack } from "../app/commands/command-readback.js";
import { settingsRowAt } from "../client/subscriptions/row-store.js";
import { clearSettingsReads, settingsReadResource } from "./settings-read-model.js";
import { dropKeptResults } from "./async-resource.js";

type PreferencesBinding = Pick<DashboardCommandBinding, "scope" | "executor">
  & { authority: Pick<DashboardCommandBinding["authority"], "epoch" | "now"> & Partial<Pick<DashboardCommandBinding["authority"], "dayState">> };

export function preferencesFromSettings(document: EditableSettingsWire) {
  const patch = Object.fromEntries(document.sections.flatMap(section => section.leaves)
    .filter(leaf => leaf.path.startsWith("preferences.")).map(leaf => [leaf.path, { set: leaf.effectiveValue }]));
  return resolvePersonPreferences(mergeSettingsPatch({}, patch).preferences);
}

export function createPersonPreferences(mode: "person" | "preview" | "signed-out", preview = NEUTRAL_PERSON_PREFERENCES) {
  let state: PersonPreferencesState = { value: mode === "preview" ? PersonPreferencesSchema.parse(preview) : NEUTRAL_PERSON_PREFERENCES, state: mode === "preview" ? "ready" : mode === "person" ? "loading" : "signed-out" };
  let generation = 0;
  let connection: { client: DashboardClient; binding: PreferencesBinding; current: () => PreferencesBinding } | undefined;
  let document: EditableSettingsWire | undefined;
  const listeners = new Set<() => void>();
  const rowWaiters = new Set<() => void>();
  const recheckRows = () => { for (const check of [...rowWaiters]) check(); };
  const publish = (next: PersonPreferencesState) => { state = next; for (const listener of listeners) listener(); };
  const fail = (problem: string) => publish({ value: state.value, state: "failed", problem });
  const port: PersonPreferencesPort = {
    snapshot: () => state,
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    async change(patch: SettingsPatch): Promise<boolean | "recovered"> {
      if (!Object.keys(patch).every(path => path.startsWith("preferences."))) throw new Error("person-preferences-path-invalid");
      if (mode === "preview") {
        const value = resolvePersonPreferences(mergeSettingsPatch({ preferences: state.value }, patch).preferences);
        publish({ value, state: "ready" }); return true;
      }
      if (state.state !== "ready" || connection === undefined || document === undefined) return false;
      const active = connection;
      const started = generation;
      const binding = active.current();
      const command = SettingsCommandRequestSchema.parse({ commandId: crypto.randomUUID(), requestedAt: binding.authority.now(),
        requestedBy: binding.scope.actorId, source: "person-preferences", family: "settings", type: "apply-settings",
        target: { expectedRevision: document.revision }, payload: { settingsSchemaHash: document.settingsSchemaHash,
          patchFingerprint: deriveSettingsPatchFingerprint(patch), patch } });
      const previous = state.value;
      publish({ value: resolvePersonPreferences(mergeSettingsPatch({ preferences: previous }, patch).preferences), state: "saving" });
      let readback: EditableSettingsWire | undefined;
      const rows = binding.authority.dayState?.rows;
      let joinFailure: unknown;
      const outcome = await binding.executor.execute(command, { scope: binding.scope,
        readback: async (_request, reply) => {
          const result = checkedSettingsResult(command, reply);
          const revision = result.state === "applied" || result.state === "already-applied" ? result.settingsRevision : undefined;
          if (revision === undefined || rows === undefined) readback = EditableSettingsWireSchema.parse(await active.client.editableSettings());
          else {
            const ended = () => { if (connection !== active) return true; const day = active.current().authority.dayState; return day?.rows !== rows || day.connection.state === "stopped"; };
            try { readback = await settingsRowAt(rows, revision, ended, rowWaiters); }
            catch (error) { joinFailure = error; throw error; }
          }
          const verification = ordinaryReadbackState(command, result, readback);
          return { state: verification === "confirmed" ? "matched" : verification === "superseded" ? "conflict" : "mismatch", evidence: readback };
        } });
      if (joinFailure !== undefined) binding.executor.resolve(command.commandId, false, binding.scope);
      if (started !== generation) return false;
      if (joinFailure !== undefined) {
        const held = rows?.settings()?.document;
        if (held !== undefined && (document === undefined || held.revision > document.revision)) document = held;
        publish({ value: held === undefined ? previous : preferencesFromSettings(held), state: "ready", problem: settingsSaveFailure().title });
        return false;
      }
      if (outcome.kind !== "confirmed" && commandAttemptView(outcome).view === "unknown") {
        readback = await readBack(async signal => EditableSettingsWireSchema.parse(await active.client.editableSettings({ signal })), served => ordinaryReadbackConfirms(served, patch)) ?? readback;
        binding.executor.resolve(command.commandId, readback !== undefined && ordinaryReadbackConfirms(readback, patch), binding.scope);
        if (started !== generation) return false;
      }
      if (readback !== undefined) document = readback;
      if (readback === undefined || (outcome.kind !== "confirmed" && !ordinaryReadbackConfirms(readback, patch))) {
        publish({ value: readback === undefined ? previous : preferencesFromSettings(readback), state: "ready", problem: settingsSaveFailure().title });
        return false;
      }
      publish({ value: preferencesFromSettings(readback), state: "ready" });
      const resource = settingsReadResource<EditableSettingsWire>(active.client, active.binding.authority.epoch,
        canonicalJsonStringify([binding.scope.actorId, binding.authority.epoch.bootstrap.descriptorHash]), "editor");
      resource.accept(keepNewerProtected(readback, resource.snapshot().value));
      return outcome.kind === "confirmed" ? true : "recovered";
    },
  };
  return Object.assign(port, {
    connect(client: DashboardClient, binding: PreferencesBinding, current: () => PreferencesBinding): () => void {
      if (mode !== "person") return () => {};
      const started = ++generation;
      connection = { client, binding, current };
      const resource = settingsReadResource<EditableSettingsWire>(client, binding.authority.epoch,
        canonicalJsonStringify([binding.scope.actorId, binding.authority.epoch.bootstrap.descriptorHash]), "editor");
      const accept = () => {
        if (started !== generation || state.state === "saving") return;
        const observed = resource.snapshot();
        if (observed.state !== "loaded") return;
        document = observed.value;
        publish({ value: preferencesFromSettings(document), state: "ready" });
      };
      const unsubscribe = resource.subscribe(accept);
      accept();
      const rows = binding.authority.dayState?.rows;
      const takeRow = () => {
        const held = rows?.settings();
        if (held?.unavailable === true && held.document === undefined && started === generation) fail(operatorFailureSentence("SETTINGS_INITIAL_READ_UNAVAILABLE"));
        if (held?.document === undefined || held.unavailable || (resource.snapshot().value?.revision ?? -1) >= held.document.revision) return;
        resource.accept(keepNewerProtected(held.document, resource.snapshot().value));
      };
      const unsubscribeRows = rows?.subscribe(takeRow);
      if (rows === undefined) void resource.read(async () => EditableSettingsWireSchema.parse(await client.editableSettings()), "SETTINGS_INITIAL_READ_UNAVAILABLE")
        .catch(() => { if (started === generation) fail(operatorFailureSentence("SETTINGS_INITIAL_READ_UNAVAILABLE")); });
      else takeRow();
      return () => { unsubscribe(); unsubscribeRows?.(); generation += 1; connection = undefined; document = undefined; resource.reset(); recheckRows();
        if (state.state === "saving") publish({ value: state.value, state: "loading" }); };
    },
    streamChanged: recheckRows,
    clear() { generation += 1; if (connection !== undefined) { clearSettingsReads(connection.client); dropKeptResults(connection.client); } connection = undefined; document = undefined; state = { value: NEUTRAL_PERSON_PREFERENCES, state: "signed-out" }; },
  });
}
export type PersonPreferencesOwner = ReturnType<typeof createPersonPreferences>;
