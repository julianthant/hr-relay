import { useCallback, useContext, useEffect, useEffectEvent, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { usePersonPreferences } from "../../../lib/person-preferences.js";
import { deriveSettingsPatchFingerprint } from "../../../../models/config/settings.js";
import type { EditableSettingsLeafWire, EditableSettingsWire } from "../../../../models/dashboard/settings-editor.js";
import { SettingsCommandRequestSchema } from "../../../../rules/commands/commands.js";
import { deepFreeze } from "../../../../rules/validation/immutability.js";
import type { DashboardCommandBinding } from "../../../app/dashboard-app-model.js";
import { readWithDeadline } from "../../../client/read-deadline.js";
import { settingsRowAt } from "../../../client/subscriptions/row-store.js";
import { DashboardAccessContext, useDashboardCommandBinding } from "../../../state/client-context-model.js";
import { SettingsReadSuperseded } from "../../../state/settings-read-model.js";
import { useProtectedSettings } from "../providers/settings-protected-model.js";
import { routePresentation } from "../routes/settings-routes-model.js";
import { settingTitle } from "../settings-presentation.js";
import { keepNewerProtected, settingsSaveFailure, settingsSaveNotice, type OrdinarySettingsAttempt, type SettingsSaveListener, type SettingsSaveProblemListener, type SettingsSaveState } from "./settings-attempt-model.js";
import { blurredSettingsPath, type SettingsBlurEvent } from "./settings-autosave-model.js";
import { useSettingsClient } from "./settings-client.js";
import { patchFromSettingsDraft, type SettingsDraft } from "./settings-draft-model.js";
import { useSettingsDrafts } from "./settings-editor-drafts.js";
import { runOrdinarySave, type EditorPorts } from "./settings-editor-save.js";
import { currentDocument, editorShowing, failureText, INITIAL_READ_UNAVAILABLE, useEditorObservation, type EditableSettingsState } from "./settings-editor-reads.js";
export type { SettingsSaveState } from "./settings-attempt-model.js";
export type { EditableSettingsState } from "./settings-editor-reads.js";

type EditorInput = Readonly<{ actorId: string; descriptorFingerprint: string; onSaved?: SettingsSaveListener; onSaveProblem?: SettingsSaveProblemListener }>;
type Binding = DashboardCommandBinding | undefined;

const IDLE_SAVE: SettingsSaveState = Object.freeze({ state: "idle" });
const noRows = (): (() => void) => () => undefined;

function useRequestLifecycle(client: ReturnType<typeof useSettingsClient>, binding: Binding, { actorId, descriptorFingerprint }: EditorInput) {
  const scope = binding?.scope;
  const request = useMemo<object>(() => [client, scope, actorId, descriptorFingerprint], [client, scope, actorId, descriptorFingerprint]);
  const generation = useRef<object | undefined>(undefined);
  generation.current = request;
  const visitRead = useRef<AbortController | undefined>(undefined);
  useEffect(() => {
    generation.current = request;
    const controller = visitRead.current = new AbortController();
    return () => {
      if (generation.current === request) generation.current = undefined;
      controller.abort();
    };
  }, [request]);
  return [request, generation, visitRead] as const;
}

function useStreamedRows(binding: Binding) {
  const dayState = binding?.authority.dayState;
  const rowStore = dayState?.rows;
  const streamStopped = dayState?.connection.state === "stopped";
  const subscribeRows = useCallback((listener: () => void) => rowStore?.subscribe(listener) ?? noRows(), [rowStore]);
  const readRows = useCallback(() => rowStore?.settings(), [rowStore]);
  const streamed = useSyncExternalStore(subscribeRows, readRows, readRows);
  const stream = useRef([rowStore, streamStopped] as const);
  stream.current = [rowStore, streamStopped];
  const rowWaiters = useRef(new Set<() => void>());
  useEffect(() => { for (const check of [...rowWaiters.current]) check(); }, [rowStore, streamStopped]);
  const rowAt = (revision: number) => {
    const [rows] = stream.current;
    return settingsRowAt(rows, revision, () => stream.current[0] !== rows || stream.current[1], rowWaiters.current);
  };
  return [streamed, rowAt, () => stream.current[0]?.settings()?.document] as const;
}

function withStreamFailure(unavailable: boolean, editor: EditableSettingsState): EditableSettingsState {
  return unavailable && editor.state === "loading" ? { state: "failed", message: failureText(INITIAL_READ_UNAVAILABLE) } : editor;
}

function acceptNewer(row: EditableSettingsWire | undefined, shown: EditableSettingsWire | undefined, adopt: (row: EditableSettingsWire) => void): void {
  if (row !== undefined && (shown === undefined || row.revision > shown.revision)) adopt(row);
}

function useEditorReads(input: EditorInput, binding: Binding) {
  const client = useSettingsClient();
  const [request, generation, visitRead] = useRequestLifecycle(client, binding, input);
  const [resource, observed, held, stale, shownEditor, setEditor] = useEditorObservation(client, input, request);
  const [reportedProblem, setReadProblem] = useState<string>();
  const acceptedRequest = useRef<object | undefined>(undefined);
  const [streamed, rowAt, heldRow] = useStreamedRows(binding);
  const streamUnavailable = streamed?.unavailable === true;
  const editor = useMemo(() => withStreamFailure(streamUnavailable, shownEditor), [streamUnavailable, shownEditor]);
  const isLive = useCallback(() => generation.current === request, [generation, request]);
  const accept = useCallback((document: EditableSettingsWire, clearProblem = true): void => {
    acceptedRequest.current = generation.current;
    resource.accept(document);
    setEditor(editorShowing(document));
    if (clearProblem) setReadProblem(undefined);
  }, [generation, resource, setEditor]);
  const refresh = useCallback(async (publish = true, signal?: AbortSignal): Promise<EditableSettingsWire> => {
    const read = (requestSignal: AbortSignal) => currentDocument(client, resource, requestSignal);
    try {
      const document = await (publish ? resource.read(read, INITIAL_READ_UNAVAILABLE, undefined, visitRead.current?.signal) : readWithDeadline(read, INITIAL_READ_UNAVAILABLE, undefined, signal));
      if (publish && isLive()) accept(document);
      return document;
    } catch (error) {
      if (error instanceof SettingsReadSuperseded) throw error;
      if (publish && isLive()) setReadProblem(failureText("SETTINGS_REFRESH_UNAVAILABLE"));
      throw new Error("settings-read-unavailable", { cause: error });
    }
  }, [client, resource, visitRead, isLive, accept]);
  useEffect(() => {
    let active = true;
    void refresh().catch(() => { if (active && resource.snapshot().value === undefined) setEditor({ state: "failed", message: failureText(INITIAL_READ_UNAVAILABLE) }); });
    return () => { active = false; };
  }, [refresh, resource, setEditor, stale]);
  const keepProtected = useCallback((document: EditableSettingsWire) => keepNewerProtected(document, resource.snapshot().value), [resource]);
  useEffect(() => {
    const document = streamed?.document;
    if (document === undefined || streamUnavailable || !isLive()) return;
    const shown = resource.snapshot().value;
    if (shown === undefined ? editor.state === "failed" : document.revision > shown.revision) accept(keepProtected(document));
  }, [streamed, streamUnavailable, isLive, resource, editor.state, accept, keepProtected]);
  const acceptHeldRow = (): void => acceptNewer(heldRow(), resource.snapshot().value, row => accept(keepProtected(row), false));
  const accepted = acceptedRequest.current === request;
  const current = editor.state === "loaded" && editor.document === held;
  const ports: EditorPorts = [isLive, accept, refresh, keepProtected, rowAt, acceptHeldRow];
  const refreshProblem = reportedProblem ?? (streamUnavailable ? failureText("SETTINGS_REFRESH_UNAVAILABLE") : undefined);
  return [editor, accepted && observed === "loaded" && current, editor.state === "loaded" && accepted || current, reportedProblem, refreshProblem, observed === "loading", ports] as const;
}

function ordinaryCommand(binding: DashboardCommandBinding, document: EditableSettingsWire, leaves: readonly EditableSettingsLeafWire[], draft: SettingsDraft): OrdinarySettingsAttempt {
  const patch = patchFromSettingsDraft(leaves, draft);
  return deepFreeze(SettingsCommandRequestSchema.parse({ commandId: crypto.randomUUID(), requestedAt: binding.authority.now(), requestedBy: binding.scope.actorId, source: "settings-surface", family: "settings", type: "apply-settings",
    target: { expectedRevision: document.revision }, payload: { settingsSchemaHash: document.settingsSchemaHash, patchFingerprint: deriveSettingsPatchFingerprint(patch), patch } }));
}

function useOrdinarySave(binding: Binding, input: EditorInput, ports: EditorPorts, [{ draft, leaves }, , settle]: ReturnType<typeof useSettingsDrafts>) {
  const [savingPaths, setSavingPaths] = useState<readonly string[]>([]);
  const busy = useRef(false);
  const refresh = ports[2];
  const failed = (held = false): void => {
    settle(draft);
    input.onSaveProblem?.(settingsSaveFailure());
    if (!held) void refresh().catch(() => undefined);
  };
  const perform = async (command: OrdinarySettingsAttempt, owner: DashboardCommandBinding): Promise<void> => {
    busy.current = true;
    setSavingPaths(Object.keys(draft));
    try {
      await runOrdinarySave(owner, command, ports, [() => settle(draft), (replayed, document) => {
        settle(draft);
        const saved = leaves.filter(leaf => leaf.path in command.payload.patch);
        const titles = saved.map(leaf => leaf.path.startsWith("urls.") ? `${routePresentation(leaf).name} routes` : settingTitle(leaf));
        input.onSaved?.(settingsSaveNotice(titles, replayed, document?.runtimeStatus.state === "restart-required"));
      }, failed]);
    } finally {
      busy.current = false;
      setSavingPaths([]);
    }
  };
  const save = (document: EditableSettingsWire): void => {
    if (binding === undefined) {
      failed();
      return;
    }
    try { void perform(ordinaryCommand(binding, document, leaves, draft), binding); } catch { failed(); }
  };
  return [savingPaths, busy, save] as const;
}

export function useEditableSettings(input: EditorInput) {
  const binding = useDashboardCommandBinding();
  const installed = useContext(DashboardAccessContext) === "installed";
  const [editor, readReady, verified, reportedProblem, readProblem, refreshing, ports] = useEditorReads(input, binding);
  const [isLive, accept, refresh] = ports;
  const document = editor.state === "loaded" ? editor.document : undefined;
  const editable = installed && verified && readProblem === undefined;
  const [discardPending, setDiscardPending] = useState(false);
  const discardPendingRef = useRef(false);
  const setDiscardChecking = useCallback((checking: boolean) => {
    discardPendingRef.current = checking;
    setDiscardPending(checking);
  }, []);
  const discard = useMemo(() => ({ pending: discardPending, ref: discardPendingRef }), [discardPending]);
  const drafts = useSettingsDrafts(editable, document);
  const [{ draft, errors, dirtyCount }, saveAtOnce] = drafts;
  const [savingPaths, busy, save] = useOrdinarySave(binding, input, ports, drafts);
  const protectedEditor = useProtectedSettings({ ...input, readReady: installed && readReady && reportedProblem === undefined, editable: installed && verified && reportedProblem === undefined,
    document, refresh, readCurrent: signal => refresh(false, signal),
    acceptReadback: readback => { if (isLive()) accept(readback); } }, discard);
  const ready = usePersonPreferences().state !== "saving" && installed && readReady && readProblem === undefined && dirtyCount > 0 && Object.values(errors).every(error => error === undefined);
  const submit = (): void => { if (!discardPendingRef.current && ready && !busy.current && document !== undefined) save(document); };
  const autosave = useEffectEvent(submit);
  useEffect(() => {
    if (discardPending || !ready || savingPaths.length > 0 || saveAtOnce.current === "when-left") return;
    if (saveAtOnce.current) { autosave(); return; }
    const timer = window.setTimeout(() => autosave(), 700);
    return () => window.clearTimeout(timer);
  }, [discardPending, ready, draft, editor, saveAtOnce, savingPaths]);
  const onFieldBlur = (event: SettingsBlurEvent): void => {
    const path = blurredSettingsPath(event);
    if (path === undefined) return;
    if (path.startsWith("protected.")) {
      if (protectedEditor.save.state === "idle" && !protectedEditor.explicitSave) protectedEditor.submit();
    } else if (Object.keys(draft).some(key => path === key || path.startsWith(`${key}.`))) submit();
  };
  return Object.freeze({ ...drafts[0], editor, savingPaths, refreshing, save: IDLE_SAVE, protectedEditor, readProblem, locked: !editable, submit, onFieldBlur, setDiscardChecking,
    reload: (): void => { void refresh().catch(() => undefined); }, readCurrent: () => refresh() });
}
