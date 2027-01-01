import { useCallback, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { EditableSettingsWireSchema, type EditableSettingsWire } from "../../../../models/dashboard/settings-editor.js";
import { createErrorCatalogFailure, formatErrorCatalogFailure } from "../../../../models/failures/error-catalog.js";
import { canonicalJsonStringify } from "../../../../rules/validation/canonical-json.js";
import { waitForVisibleOutcome } from "../../../lib/visible-read.js";
import { dashboardVisible } from "../../../state/served-clock.js";
import { useSettingsRead, type SettingsRead } from "../../../state/settings-read-model.js";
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

export async function currentDocument(client: Client, resource: Resource, signal: AbortSignal): Promise<EditableSettingsWire> {
  const document = EditableSettingsWireSchema.parse(await client.editableSettings({ signal }));
  const previous = resource.snapshot().value;
  if (previous !== undefined && staleOrDivergent(previous, document)) throw new Error("settings-readback-stale-or-divergent");
  return document;
}

export const editorShowing = (document: EditableSettingsWire | undefined): EditableSettingsState => document === undefined ? { state: "loading" } : { state: "loaded", document };

export function refreshEditor(
  resource: Resource, stale: number, refresh: () => Promise<EditableSettingsWire>, setEditor: (editor: EditableSettingsState) => void,
): () => void {
  const visit = new AbortController();
  const read = () => {
    void refresh().catch(() => {
      if (!visit.signal.aborted && resource.stale() === stale && resource.snapshot().value === undefined) {
        setEditor({ state: "failed", message: failureText(INITIAL_READ_UNAVAILABLE) });
      }
    });
  };
  if (stale > 0 && resource.snapshot().state === "loading" && !dashboardVisible()) {
    void waitForVisibleOutcome(visit.signal).then(() => {
      if (!visit.signal.aborted && resource.stale() === stale && resource.snapshot().state !== "loaded") read();
    });
  } else read();
  return () => visit.abort();
}

export function useEditorObservation(client: Client, input: Readonly<{ actorId: string; descriptorFingerprint: string }>, request: object) {
  const resource = useSettingsRead<EditableSettingsWire>(client, "editor", { ...input, invalidation: "defer" });
  const previousRead = useRef([request, resource] as const);
  const [previousRequest, previousResource] = previousRead.current;
  if (previousRequest !== request) {
    if (previousResource === resource) resource.supersede();
    previousRead.current = [request, resource];
  }
  const observation = useSyncExternalStore(resource.subscribe, resource.snapshot, resource.snapshot);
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
