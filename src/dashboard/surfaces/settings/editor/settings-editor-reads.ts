import { useCallback, useMemo, useRef, useState, useSyncExternalStore, type RefObject } from "react";
import { EditableSettingsWireSchema, type EditableSettingsWire } from "../../../../models/dashboard/settings-editor.js";
import { createErrorCatalogFailure, formatErrorCatalogFailure } from "../../../../models/failures/error-catalog.js";
import { canonicalJsonStringify } from "../../../../rules/validation/canonical-json.js";
import { readWithDeadline } from "../../../client/read-deadline.js";
import { SettingsReadSuperseded, useSettingsRead, type SettingsRead } from "../../../state/settings-read-model.js";
import type { useSettingsClient } from "./settings-client.js";
import { settingsLeaves } from "./settings-draft-model.js";

export type EditableSettingsState = { readonly state: "loading" } | { readonly state: "failed"; readonly message: string } | { readonly state: "loaded"; readonly document: EditableSettingsWire };
type Client = ReturnType<typeof useSettingsClient>;
type Resource = SettingsRead<EditableSettingsWire>;
type RequestRefs = Readonly<{ request: object; generation: RefObject<object>; acceptedRequest: RefObject<object | undefined>; visitRead: RefObject<AbortController | undefined> }>;

export const failureText = (code: "SETTINGS_INITIAL_READ_UNAVAILABLE" | "SETTINGS_REFRESH_UNAVAILABLE") => formatErrorCatalogFailure(createErrorCatalogFailure(code, {})).text;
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

export function useEditorObservation(client: Client, input: Readonly<{ actorId: string; descriptorFingerprint: string }>, request: object) {
  const resource = useSettingsRead<EditableSettingsWire>(client, "editor", input);
  const previousRead = useRef({ request, resource });
  if (previousRead.current.request !== request) {
    if (previousRead.current.resource === resource) resource.supersede();
    previousRead.current = { request, resource };
  }
  const observation = useSyncExternalStore(resource.subscribe, resource.snapshot, resource.snapshot);
  const stale = useSyncExternalStore(resource.subscribe, resource.stale, resource.stale);
  const held = observation.value;
  const [observed, setObserved] = useState<{ resource: Resource; stale: number; editor: EditableSettingsState }>({ resource, stale, editor: held === undefined ? { state: "loading" } : { state: "loaded", document: held } });
  const staleRef = useRef(stale);
  staleRef.current = stale;
  const shownEditor = useMemo<EditableSettingsState>(() => observation.state === "loaded" && (observed.resource !== resource || observed.editor.state !== "loaded" || observed.editor.document !== observation.value)
    ? { state: "loaded", document: observation.value }
    : observed.resource === resource && observed.stale === stale ? observed.editor : held === undefined ? { state: "loading" } : { state: "loaded", document: held }, [observed, resource, held, observation, stale]);
  const setEditor = useCallback((editor: EditableSettingsState): void => setObserved({ resource, stale: staleRef.current, editor }), [resource]);
  return { resource, observation, stale, shownEditor, setEditor };
}

export type Acceptance = Readonly<{ lifecycle: RequestRefs; resource: Resource; setEditor: (editor: EditableSettingsState) => void; setReadProblem: (problem: string | undefined) => void }>;

export function acceptFor({ lifecycle, resource, setEditor, setReadProblem }: Acceptance, request: object, document: EditableSettingsWire, clearProblem = true): void {
  lifecycle.acceptedRequest.current = request;
  resource.accept(document);
  setEditor({ state: "loaded", document });
  if (clearProblem) setReadProblem(undefined);
}

export function useSettingsRefresh(client: Client, acceptance: Acceptance) {
  const { lifecycle, resource, setEditor, setReadProblem } = acceptance;
  const { request, generation, visitRead } = lifecycle;
  return useCallback(async (publish = true, signal?: AbortSignal): Promise<EditableSettingsWire> => {
    try {
      const read = async (requestSignal: AbortSignal): Promise<EditableSettingsWire> => {
        const document = EditableSettingsWireSchema.parse(await client.editableSettings({ signal: requestSignal }));
        const previous = resource.snapshot().value;
        if (previous !== undefined && staleOrDivergent(previous, document)) throw new Error("settings-readback-stale-or-divergent");
        return document;
      };
      const document = await (publish ? resource.read(read, "SETTINGS_INITIAL_READ_UNAVAILABLE", undefined, visitRead.current?.signal) : readWithDeadline(read, "SETTINGS_INITIAL_READ_UNAVAILABLE", undefined, signal));
      if (publish && generation.current === request) acceptFor({ lifecycle, resource, setEditor, setReadProblem }, request, document);
      return document;
    } catch (error) {
      if (error instanceof SettingsReadSuperseded) throw error;
      if (publish && generation.current === request) setReadProblem(failureText("SETTINGS_REFRESH_UNAVAILABLE"));
      throw new Error("settings-read-unavailable", { cause: error });
    }
  }, [client, lifecycle, request, generation, visitRead, resource, setEditor, setReadProblem]);
}
