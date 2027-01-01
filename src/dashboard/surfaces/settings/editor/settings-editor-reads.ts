import { useCallback, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { EditableSettingsWireSchema, type EditableSettingsWire } from "../../../../models/dashboard/settings-editor.js";
import { createErrorCatalogFailure, formatErrorCatalogFailure } from "../../../../models/failures/error-catalog.js";
import { canonicalJsonStringify } from "../../../../rules/validation/canonical-json.js";
import { waitForVisibleOutcome } from "../../../lib/visible-read.js";
import { readWithDeadline } from "../../../client/read-deadline.js";
import { dashboardVisible } from "../../../state/served-clock.js";
import type { DashboardDayState } from "../../../state/use-dashboard-day.js";
import { SettingsReadSuperseded, useSettingsRead, type SettingsRead } from "../../../state/settings-read-model.js";
import type { useSettingsClient } from "./settings-client.js";
import { settingsLeaves } from "./settings-draft-model.js";

export type EditableSettingsState = { readonly state: "loading" } | { readonly state: "failed"; readonly message: string } | { readonly state: "loaded"; readonly document: EditableSettingsWire };
type Client = ReturnType<typeof useSettingsClient>;
type Resource = SettingsRead<EditableSettingsWire>;

export const INITIAL_READ_UNAVAILABLE = "SETTINGS_INITIAL_READ_UNAVAILABLE";
export const failureText = (code: typeof INITIAL_READ_UNAVAILABLE | "SETTINGS_REFRESH_UNAVAILABLE") => formatErrorCatalogFailure(createErrorCatalogFailure(code, {})).text;
const leafValues = (document: EditableSettingsWire) => canonicalJsonStringify(settingsLeaves(document).map(leaf => [leaf.path, leaf.settingsValue ?? null]));

function protectedDiverged(previous: EditableSettingsWire, document: EditableSettingsWire): boolean {
  const before = previous.protectedSettings;
  const after = document.protectedSettings;
  if (before.state !== "available" || after.state !== "available") return false;
  return before.readback.revision > after.readback.revision || before.readback.revision === after.readback.revision
    && (canonicalJsonStringify(before.readback) !== canonicalJsonStringify(after.readback) || canonicalJsonStringify(before.entries) !== canonicalJsonStringify(after.entries));
}

function staleOrDivergent(previous: EditableSettingsWire, document: EditableSettingsWire): boolean {
  return previous.revision > document.revision
    || previous.revision === document.revision && (previous.settingsFingerprint !== document.settingsFingerprint || leafValues(previous) !== leafValues(document))
    || protectedDiverged(previous, document);
}

async function currentDocument(client: Pick<Client, "editableSettings">, resource: Resource, signal: AbortSignal): Promise<EditableSettingsWire> {
  const document = EditableSettingsWireSchema.parse(await client.editableSettings({ signal }));
  const previous = resource.snapshot().value;
  if (previous !== undefined && staleOrDivergent(previous, document)) throw new Error("settings-readback-stale-or-divergent");
  return document;
}

export const editorShowing = (document: EditableSettingsWire | undefined): EditableSettingsState => document === undefined ? { state: "loading" } : { state: "loaded", document };

export async function readEditorDocument(client: Pick<Client, "editableSettings">, resource: Resource,
  { publish, signal, reset }: { publish: boolean; signal?: AbortSignal; reset?: number },
): Promise<EditableSettingsWire> {
  const read = (requestSignal: AbortSignal) => currentDocument(client, resource, requestSignal);
  if (!publish) return readWithDeadline(read, INITIAL_READ_UNAVAILABLE, undefined, signal);
  const started = resource.stale();
  if (reset !== undefined && started !== reset) throw new SettingsReadSuperseded();
  const snapshot = reset === undefined ? undefined : resource.snapshot();
  if (snapshot?.state === "idle") throw new SettingsReadSuperseded();
  if (snapshot?.state === "failed") throw snapshot.error;
  const document = snapshot?.state === "loaded" ? snapshot.value : await resource.read(read, INITIAL_READ_UNAVAILABLE, undefined, "subscribers");
  const current = resource.snapshot();
  if (resource.stale() !== started || current.state !== "loaded" || current.value !== document) throw new SettingsReadSuperseded();
  return document;
}

export function supersededRead(resource: Resource, error: unknown, publish: boolean): boolean {
  return error instanceof SettingsReadSuperseded || publish && resource.snapshot().error !== error;
}

function refreshEditor(
  resource: Resource, stale: number, refresh: () => Promise<EditableSettingsWire>, setEditor: (editor: EditableSettingsState) => void,
): () => void {
  const visit = new AbortController();
  const read = () => {
    void refresh().catch((error: unknown) => {
      const snapshot = resource.snapshot();
      if (!(error instanceof SettingsReadSuperseded) && !visit.signal.aborted && resource.stale() === stale && snapshot.state === "failed" && snapshot.value === undefined) {
        setEditor({ state: "failed", message: failureText(INITIAL_READ_UNAVAILABLE) });
      }
    });
  };
  if (stale > 0 && resource.snapshot().state === "loading" && !dashboardVisible()) {
    void waitForVisibleOutcome(visit.signal).then(() => {
      if (!visit.signal.aborted && resource.stale() === stale) read();
    });
  } else read();
  return () => visit.abort();
}

type EditorRefresh = (publish: boolean, signal?: AbortSignal, reset?: number) => Promise<EditableSettingsWire>;
export type EditorVisit = { refresh: EditorRefresh; stale: number; stream: { readonly current: DashboardDayState | undefined };
  isLive: () => boolean; show: (document: EditableSettingsWire) => void };

function currentRows({ current }: EditorVisit["stream"]) {
  return current?.connection.state === "stopped" || current?.connection.state === "reconnecting" ? undefined : current?.rows;
}

function observeInitialRow(resource: Resource, { stale, stream, isLive, show }: EditorVisit): () => void {
  const rows = currentRows(stream);
  const initial = resource.snapshot();
  if (rows === undefined || stale !== 0 || initial.value !== undefined || initial.state === "failed"
    || (initial.state === "loading" && initial.refusal !== undefined)) return () => undefined;
  const unsubscribe = resource.subscribe(() => {
    const snapshot = resource.snapshot();
    if (snapshot.state === "loading" && resource.stale() === stale) return;
    unsubscribe();
    if (snapshot.state !== "loaded" || resource.stale() !== stale || !isLive() || currentRows(stream) !== rows) return;
    const row = rows.settings();
    if (row?.unavailable === false && row.document === snapshot.value) show(snapshot.value);
  });
  return unsubscribe;
}

export function startEditorRead(resource: Resource, visit: EditorVisit,
  previous: { current: EditorVisit | undefined }, setEditor: (editor: EditableSettingsState) => void,
): () => void {
  const { stale, refresh } = visit;
  const last = previous.current;
  const reset = stale > 0 && (last?.refresh === refresh && last.stale !== stale || resource.snapshot().state === "loading");
  previous.current = visit;
  const unsubscribe = observeInitialRow(resource, visit);
  const stop = refreshEditor(resource, stale, () => refresh(true, undefined, reset ? stale : undefined), setEditor);
  return () => { unsubscribe(); stop(); };
}

export function useEditorObservation(client: Client, input: Readonly<{ actorId: string; descriptorFingerprint: string }>, request: object, isLive: () => boolean) {
  const resource = useSettingsRead<EditableSettingsWire>(client, "editor", input);
  const previousRead = useRef([request, resource] as const);
  const [previousRequest, previousResource] = previousRead.current;
  if (previousRequest !== request) {
    if (previousResource === resource) resource.supersede();
    previousRead.current = [request, resource];
  }
  const subscribe = useCallback((listener: () => void) => resource.subscribe(listener, isLive), [resource, isLive]);
  const observation = useSyncExternalStore(subscribe, resource.snapshot, resource.snapshot);
  const stale = useSyncExternalStore(resource.subscribe, resource.stale, resource.stale);
  const held = observation.value;
  const [observed, setObserved] = useState<readonly [Resource, number, EditableSettingsState]>(() => [resource, stale, editorShowing(held)]);
  const staleRef = useRef(stale);
  staleRef.current = stale;
  const shownEditor = useMemo<EditableSettingsState>(() => {
    const [from, staleAt, editor] = observed;
    if (observation.state === "loaded" && (from !== resource || editor.state !== "loaded" || editor.document !== held)) return editorShowing(held);
    return from === resource && staleAt === stale ? editor : editorShowing(held);
  }, [observed, resource, held, observation, stale]);
  const setEditor = useCallback((editor: EditableSettingsState): void => setObserved([resource, staleRef.current, editor]), [resource]);
  return [resource, observation.state, held, stale, shownEditor, setEditor] as const;
}

export function visibleEditor(editor: EditableSettingsState, concealed: boolean): EditableSettingsState {
  if (!concealed || editor.state !== "loaded") return editor;
  const { rows } = editor.document.protectedSettings;
  return { state: "loaded", document: { ...editor.document, protectedSettings: { state: "unknown", rows, reason: "credential-store-unavailable" } } };
}
