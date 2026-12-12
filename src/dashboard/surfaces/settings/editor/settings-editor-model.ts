import { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState, useSyncExternalStore, type RefObject } from "react";
import { deriveSettingsPatchFingerprint } from "../../../../models/config/settings.js";
import type { EditableSettingsLeafWire, EditableSettingsWire } from "../../../../models/dashboard/settings-editor.js";
import { SettingsCommandRequestSchema } from "../../../../rules/commands/commands.js";
import { deepFreeze } from "../../../../rules/validation/immutability.js";
import type { DashboardCommandBinding } from "../../../app/dashboard-app-model.js";
import { useDashboardCommandBinding } from "../../../state/client-context.js";
import { useProtectedSettings } from "../providers/settings-protected-model.js";
import { keepNewerProtected, settingsSaveFailure, type OrdinarySettingsAttempt, type SettingsSaveListener, type SettingsSaveProblemListener, type SettingsSaveState } from "./settings-attempt-model.js";
import { blurredSettingsPath, type SettingsBlurEvent } from "./settings-autosave-model.js";
import { useSettingsClient } from "./settings-client.js";
import { patchFromSettingsDraft, settingsLeaves, type SettingsDraft } from "./settings-draft-model.js";
import { useSettingsDrafts } from "./settings-editor-drafts.js";
import { runOrdinarySave, type SettingsStream } from "./settings-editor-save.js";
import { acceptFor, failureText, useEditorObservation, useSettingsRefresh, type Acceptance, type EditableSettingsState } from "./settings-editor-reads.js";

export type { SettingsSaveState } from "./settings-attempt-model.js";
export type { EditableSettingsState } from "./settings-editor-reads.js";

type EditorInput = Readonly<{ actorId: string; descriptorFingerprint: string; onSaved?: SettingsSaveListener; onSaveProblem?: SettingsSaveProblemListener }>;
type Client = ReturnType<typeof useSettingsClient>;

const IDLE_SAVE: SettingsSaveState = Object.freeze({ state: "idle" });
const noRows = (): (() => void) => () => undefined;

function useRequestLifecycle(client: Client, binding: DashboardCommandBinding | undefined, input: EditorInput) {
  const scope = binding?.scope;
  const request = useMemo(() => ({ client, scope, actorId: input.actorId, descriptorFingerprint: input.descriptorFingerprint }), [client, scope, input.actorId, input.descriptorFingerprint]);
  const commandOwner = useMemo(() => ({ client, scope, actorId: input.actorId, descriptorFingerprint: input.descriptorFingerprint }), [client, scope, input.actorId, input.descriptorFingerprint]);
  const generation = useRef<object>({});
  generation.current = request;
  const acceptedRequest = useRef<typeof request | undefined>(undefined);
  const currentRequest = useRef(request);
  currentRequest.current = request;
  const commandLife = useRef<object>(commandOwner);
  commandLife.current = commandOwner;
  const visitRead = useRef<AbortController | undefined>(undefined);
  useEffect(() => {
    generation.current = request;
    commandLife.current = commandOwner;
    const controller = new AbortController();
    visitRead.current = controller;
    return () => {
      if (generation.current === request) generation.current = {};
      if (commandLife.current === commandOwner) commandLife.current = {};
      controller.abort();
    };
  }, [request, commandOwner]);
  return useMemo(() => ({ request, commandOwner, generation, acceptedRequest, currentRequest, commandLife, visitRead }), [request, commandOwner]);
}

function useStreamedRows(binding: DashboardCommandBinding | undefined) {
  const rowStore = binding?.authority.dayState.rows;
  const streamStopped = binding?.authority.dayState.connection.state === "stopped";
  const subscribeRows = useCallback((listener: () => void) => rowStore?.subscribe(listener) ?? noRows(), [rowStore]);
  const readRows = useCallback(() => rowStore?.settings(), [rowStore]);
  const streamed = useSyncExternalStore(subscribeRows, readRows, readRows);
  const stream = useRef<SettingsStream>({ rows: rowStore, stopped: streamStopped });
  stream.current = { rows: rowStore, stopped: streamStopped };
  const rowWaiters = useRef(new Set<() => void>());
  useEffect(() => { for (const check of [...rowWaiters.current]) check(); }, [rowStore, streamStopped]);
  return { streamed, stream, rowWaiters: rowWaiters.current };
}

type AutosaveInput = Readonly<{ ready: boolean; draft: SettingsDraft; saveAtOnce: RefObject<boolean>; submit: () => void;
  editor: EditableSettingsState; invalid: boolean; readProblem: string | undefined; readReady: boolean; saving: boolean }>;

function useAutosave({ ready, draft, saveAtOnce, submit, editor, invalid, readProblem, readReady, saving }: AutosaveInput): void {
  const autosave = useEffectEvent(submit);
  useEffect(() => {
    if (!ready || Object.keys(draft).length === 0) return;
    if (saveAtOnce.current) { autosave(); return; }
    const timer = window.setTimeout(() => autosave(), 700);
    return () => window.clearTimeout(timer);
  }, [ready, draft, saveAtOnce, editor, invalid, readProblem, readReady, saving]);
}

function useStreamAcceptance(streamed: ReturnType<typeof useStreamedRows>["streamed"], editorState: EditableSettingsState["state"], acceptance: Acceptance, keepProtected: (document: EditableSettingsWire) => EditableSettingsWire): void {
  const { lifecycle: { request, generation }, resource, setEditor } = acceptance;
  useEffect(() => {
    const document = streamed?.document;
    if (document === undefined || streamed?.unavailable === true || generation.current !== request) return;
    const shown = resource.snapshot().value;
    if (shown === undefined ? editorState !== "failed" : document.revision <= shown.revision) return;
    acceptFor(acceptance, request, keepProtected(document));
  }, [streamed, request, generation, acceptance, resource, editorState, setEditor, keepProtected]);
}

function useEditorReads(input: EditorInput) {
  const client = useSettingsClient();
  const binding = useDashboardCommandBinding();
  const lifecycle = useRequestLifecycle(client, binding, input);
  const { resource, observation, stale, shownEditor, setEditor } = useEditorObservation(client, input, lifecycle.request);
  const [reportedReadProblem, setReadProblem] = useState<string | undefined>(undefined);
  const { streamed, stream, rowWaiters } = useStreamedRows(binding);
  const streamUnavailable = streamed?.unavailable === true;
  const editor = useMemo<EditableSettingsState>(() => streamUnavailable && shownEditor.state === "loading"
    ? { state: "failed", message: failureText("SETTINGS_INITIAL_READ_UNAVAILABLE") } : shownEditor, [streamUnavailable, shownEditor]);
  const acceptance = useMemo<Acceptance>(() => ({ lifecycle, resource, setEditor, setReadProblem }), [lifecycle, resource, setEditor]);
  const refresh = useSettingsRefresh(client, acceptance);
  useEffect(() => {
    let active = true;
    void refresh().catch(() => { if (active && resource.snapshot().value === undefined) setEditor({ state: "failed", message: failureText("SETTINGS_INITIAL_READ_UNAVAILABLE") }); });
    return () => { active = false; };
  }, [refresh, resource, setEditor, stale]);
  const keepProtected = useCallback((document: EditableSettingsWire): EditableSettingsWire => keepNewerProtected(document, resource.snapshot().value), [resource]);
  useStreamAcceptance(streamed, editor.state, acceptance, keepProtected);
  const { request, acceptedRequest } = lifecycle;
  const readReady = acceptedRequest.current === request && observation.state === "loaded" && editor.state === "loaded" && editor.document === observation.value;
  const readProblem = reportedReadProblem ?? (streamUnavailable ? failureText("SETTINGS_REFRESH_UNAVAILABLE") : undefined);
  const verified = editor.state === "loaded" && (acceptedRequest.current === request || editor.document === observation.value);
  return { binding, lifecycle, acceptance, editor, observation, reportedReadProblem, stream, rowWaiters, refresh, keepProtected, readReady, readProblem, verified };
}

type EditorReads = ReturnType<typeof useEditorReads>;

function useOrdinarySave(reads: EditorReads, input: EditorInput, drafts: ReturnType<typeof useSettingsDrafts>, leaves: readonly EditableSettingsLeafWire[]) {
  const [saving, setSaving] = useState(false);
  const [savingPaths, setSavingPaths] = useState<readonly string[]>([]);
  const busy = useRef(false);
  const { binding, lifecycle, acceptance, refresh } = reads;
  const failed = (sent: SettingsDraft, held = false): void => {
    drafts.settle(sent);
    input.onSaveProblem?.(settingsSaveFailure());
    if (!held) void refresh().catch(() => undefined);
  };
  const perform = async (command: OrdinarySettingsAttempt, sent: SettingsDraft): Promise<void> => {
    if (busy.current) return;
    busy.current = true; setSaving(true); setSavingPaths(Object.keys(sent));
    try {
      if (binding === undefined || command.requestedBy !== binding.scope.actorId) { failed(sent); return; }
      const owner = lifecycle.commandOwner;
      await runOrdinarySave(command, sent, { binding, leaves, onSaved: input.onSaved, stream: reads.stream, rowWaiters: reads.rowWaiters, keepProtected: reads.keepProtected,
        snapshot: () => acceptance.resource.snapshot().value, isLive: () => lifecycle.commandLife.current === owner,
        acceptCurrent: (document, clearProblem) => acceptFor(acceptance, lifecycle.currentRequest.current, document, clearProblem),
        readCurrent: signal => refresh(false, signal), failed, settle: drafts.settle });
    } finally { busy.current = false; setSaving(false); setSavingPaths([]); }
  };
  return { saving, savingPaths, busy, failed, perform };
}

function ordinaryCommand(binding: DashboardCommandBinding, document: EditableSettingsWire, leaves: readonly EditableSettingsLeafWire[], draft: SettingsDraft): OrdinarySettingsAttempt {
  const patch = patchFromSettingsDraft(leaves, draft);
  return deepFreeze(SettingsCommandRequestSchema.parse({ commandId: crypto.randomUUID(), requestedAt: binding.authority.now(), requestedBy: binding.scope.actorId, source: "settings-surface", family: "settings", type: "apply-settings",
    target: { expectedRevision: document.revision }, payload: { settingsSchemaHash: document.settingsSchemaHash, patchFingerprint: deriveSettingsPatchFingerprint(patch), patch } }));
}

function blurSaves(path: string, draft: SettingsDraft): boolean {
  return Object.keys(draft).some(key => path === key || path.startsWith(`${key}.`));
}

export function useEditableSettings(input: EditorInput) {
  const reads = useEditorReads(input);
  const { binding, lifecycle, acceptance, editor, observation, reportedReadProblem, refresh, readReady, readProblem, verified } = reads;
  const editable = verified && readProblem === undefined;
  const leaves = editor.state === "loaded" ? settingsLeaves(editor.document) : [];
  const drafts = useSettingsDrafts(editable, leaves);
  const { draft, errors } = drafts;
  const save = useOrdinarySave(reads, input, drafts, leaves);
  const protectedEditor = useProtectedSettings({ actorId: input.actorId, readReady: readReady && reportedReadProblem === undefined, editable: verified && reportedReadProblem === undefined, document: editor.state === "loaded" ? editor.document : undefined, refresh, readCurrent: signal => refresh(false, signal),
    acceptReadback: document => { if (lifecycle.generation.current === lifecycle.request) acceptFor(acceptance, lifecycle.request, document); }, onSaved: input.onSaved, onSaveProblem: input.onSaveProblem });
  const invalid = Object.values(errors).some(error => error !== undefined);
  const submit = (): void => {
    if (!readReady || editor.state !== "loaded" || save.busy.current || Object.keys(draft).length === 0 || invalid || readProblem !== undefined) return;
    if (binding === undefined) { save.failed(draft); return; }
    try { void save.perform(ordinaryCommand(binding, editor.document, leaves, draft), draft); } catch { save.failed(draft); }
  };
  useAutosave({ ready: readReady && editor.state === "loaded" && !save.saving && readProblem === undefined && !invalid, draft, saveAtOnce: drafts.saveAtOnce, submit,
    editor, invalid, readProblem, readReady, saving: save.saving });
  const onFieldBlur = (event: SettingsBlurEvent): void => {
    const path = blurredSettingsPath(event);
    if (path === undefined) return;
    if (path.startsWith("protected.")) {
      if (protectedEditor.save.state === "idle" && !protectedEditor.explicitSave) protectedEditor.submit();
    } else if (!save.busy.current && blurSaves(path, draft)) submit();
  };
  const reload = (): void => { void refresh().catch(() => undefined); };
  return Object.freeze({ editor, savingPaths: save.savingPaths, refreshing: observation.state === "loading", draft, errors, save: IDLE_SAVE, protectedEditor, leaves, readProblem,
    dirtyCount: Object.keys(draft).length, locked: !editable,
    update: drafts.update, reset: drafts.reset, clear: drafts.clear, discard: drafts.discard, submit, reload, onFieldBlur, readCurrent: () => refresh() });
}
