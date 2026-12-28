import { useCallback, useContext, useEffect, useEffectEvent, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { EditableSettingsWire } from "../../../../models/dashboard/settings-editor.js";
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
import { useSettingsDrafts } from "./settings-editor-drafts.js";
import { ordinaryCommand, orderedSave, runOrdinarySave, type EditorPorts } from "./settings-editor-save.js";
import { currentDocument, editorShowing, failureText, INITIAL_READ_UNAVAILABLE, useEditorObservation, visibleEditor, type EditableSettingsState } from "./settings-editor-reads.js";
export type { SettingsSaveState } from "./settings-attempt-model.js";
export type { EditableSettingsState } from "./settings-editor-reads.js";

type EditorInput = Readonly<{ actorId: string; descriptorFingerprint: string; onSaved?: SettingsSaveListener; onSaveProblem?: SettingsSaveProblemListener }>;
type Binding = DashboardCommandBinding | undefined;

const IDLE_SAVE: SettingsSaveState = Object.freeze({ state: "idle" });
const CONFLICT: SettingsSaveState = { state: "conflict", message: "Settings changed, your draft is kept" };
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
function useEditorReads(input: EditorInput, binding: Binding, setCredentialsUncertain: (uncertain: boolean) => void) {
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
    document = keepNewerProtected(document, resource.snapshot().value);
    resource.accept(document);
    setEditor(editorShowing(document));
    if (clearProblem) setReadProblem(undefined);
  }, [generation, resource, setEditor]);
  const refresh = useCallback(async (publish = true, signal?: AbortSignal): Promise<EditableSettingsWire> => {
    const read = (requestSignal: AbortSignal) => currentDocument(client, resource, requestSignal);
    try {
      const document = await (publish ? resource.read(read, INITIAL_READ_UNAVAILABLE, undefined, visitRead.current?.signal) : readWithDeadline(read, INITIAL_READ_UNAVAILABLE, undefined, signal));
      if (isLive() && document.protectedSettings.state === "available") setCredentialsUncertain(false);
      if (publish && isLive()) accept(document);
      return document;
    } catch (error) {
      if (error instanceof SettingsReadSuperseded) throw error;
      if (publish && isLive()) setReadProblem(failureText("SETTINGS_REFRESH_UNAVAILABLE"));
      throw new Error("settings-read-unavailable", { cause: error });
    }
  }, [client, resource, visitRead, isLive, accept, setCredentialsUncertain]);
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
  return [editor, accepted && observed === "loaded" && current, editor.state === "loaded" && accepted || current,
    reportedProblem, refreshProblem, observed === "loading", ports] as const;
}
function useOrdinarySave(binding: Binding, input: EditorInput, ports: EditorPorts, [{ draft, leaves }, , settle, current, conflict]: ReturnType<typeof useSettingsDrafts>) {
  const [savingPaths, setSavingPaths] = useState<readonly string[]>([]);
  const busy = useRef(false);
  const [uncertain, setUncertain] = useState<EditableSettingsWire>();
  const saved = (command: OrdinarySettingsAttempt) => (replayed: boolean, document: EditableSettingsWire | undefined) => {
    settle(draft, document);
    const savedLeaves = leaves.filter(leaf => leaf.path in command.payload.patch);
    const titles = savedLeaves.map(leaf => leaf.path.startsWith("urls.") ? `${routePresentation(leaf).name} routes` : settingTitle(leaf));
    input.onSaved?.(settingsSaveNotice(titles, replayed, document?.runtimeStatus.state === "restart-required"));
  };
  const save = async (document: EditableSettingsWire): Promise<void> => {
    const refresh = ports[2];
    const failed = (held = false, unknown = false): void => {
      settle(draft);
      setUncertain(unknown ? document : undefined);
      input.onSaveProblem?.(settingsSaveFailure(unknown));
      if (!held) refreshing = refresh().catch(() => undefined);
    };
    let refreshing: Promise<unknown> | undefined;
    if (!binding) return failed();
    busy.current = true;
    try {
      await orderedSave(binding.executor, async () => {
        if (!ports[0]() || !current()) return;
        document = ports[3](document);
        if (conflict(document)) return;
        setSavingPaths(Object.keys(draft));
        let command: OrdinarySettingsAttempt;
        try { command = ordinaryCommand(binding, document, leaves, draft); } catch { return failed(); }
        await runOrdinarySave(binding, command, ports, [served => settle(draft, served), saved(command), failed, () => setUncertain(document)]);
        await refreshing;
      });
    } finally {
      busy.current = false;
      setSavingPaths([]);
    }
  };
  return [savingPaths, busy, save, uncertain] as const;
}

export function useEditableSettings(input: EditorInput) {
  const binding = useDashboardCommandBinding();
  const installed = useContext(DashboardAccessContext) === "installed";
  const [credentialsUncertain, setCredentialsUncertain] = useState(false);
  const [editor, readReady, verified, reportedProblem, readProblem, refreshing, ports] = useEditorReads(input, binding, setCredentialsUncertain);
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
  const [{ draft, valid }, saveAtOnce] = drafts;
  const [savingPaths, busy, save, uncertain] = useOrdinarySave(binding, input, ports, drafts);
  const credentialsReady = installed && reportedProblem === undefined;
  const protectedEditor = useProtectedSettings({ ...input,
    onUnconfirmed: () => setCredentialsUncertain(true),
    readReady: credentialsReady && readReady, editable: credentialsReady && verified,
    document, refresh, readCurrent: signal => refresh(false, signal),
    acceptReadback: readback => { if (isLive()) accept(readback); } }, discard);
  const saveState = document && drafts[4](document) ? CONFLICT : IDLE_SAVE;
  const ready = saveState === IDLE_SAVE && installed && readReady && readProblem === undefined && valid;
  const submit = (): void => { if (!discardPendingRef.current && ready && !busy.current && document !== undefined) void save(document); };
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
  return Object.freeze({ ...drafts[0], editor: visibleEditor(editor, protectedEditor.concealed), savingPaths, refreshing,
    uncertain: !!document && uncertain === document, save: saveState,
    protectedEditor, credentialsUncertain, readProblem, locked: !editable, submit, onFieldBlur, setDiscardChecking,
    reload: (): void => { void refresh().catch(() => undefined); }, readCurrent: () => refresh() });
}
