import { useCallback, useMemo, useRef, useState } from "react";
import type { EditableSettingsLeafWire, EditableSettingsWire } from "../../../../models/dashboard/settings-editor.js";
import { settingsChanged, coupledSettingsLeaves, draftError, settingInput, settingsLeaves, type SettingsDraft, type SettingsDraftInput } from "./settings-draft-model.js";

type SaveAtOnce = boolean | "when-left";
type Leaves = readonly EditableSettingsLeafWire[];

function withUpdate(previous: SettingsDraft, leaf: EditableSettingsLeafWire, leaves: Leaves, raw: SettingsDraftInput): SettingsDraft {
  const next = { ...previous };
  for (const coupled of leaves) {
    if (next[coupled.path] === undefined || next[coupled.path]?.kind === "clear") next[coupled.path] = { kind: "set", raw: settingInput(coupled), companion: true };
  }
  next[leaf.path] = { kind: "set", raw };
  return next;
}

function withReset(previous: SettingsDraft, leaf: EditableSettingsLeafWire, leaves: Leaves): SettingsDraft {
  const next = { ...previous };
  const keep = previous[leaf.path]?.kind !== "clear" && leaves.some(other => {
    const operation = next[other.path];
    return other.path !== leaf.path && operation?.kind === "set" && !operation.companion;
  });
  if (keep) next[leaf.path] = { kind: "set", raw: settingInput(leaf), companion: true };
  else for (const other of leaves) delete next[other.path];
  return next;
}

export function useSettingsDrafts(editable: boolean, document: EditableSettingsWire | undefined) {
  const [draft, setDraft] = useState<SettingsDraft>({});
  const current = useRef(draft);
  current.current = draft;
  const bases = useRef(new Map<string, EditableSettingsLeafWire>());
  const saveAtOnce = useRef<SaveAtOnce>(false);
  const leaves = document === undefined ? [] : settingsLeaves(document);
  const leafAt = (path: string) => leaves.find(candidate => candidate.path === path);
  const edit = (path: string, change: (previous: SettingsDraft, leaf: EditableSettingsLeafWire, coupled: Leaves) => SettingsDraft): void => {
    const leaf = editable ? leafAt(path) : undefined;
    if (!leaf) return;
    const coupled = coupledSettingsLeaves(leaf, leaves);
    for (const item of coupled) if (!draft[item.path]) bases.current.set(item.path, item);
    setDraft(previous => change(previous, leaf, coupled));
  };
  const errors: Record<string, string | undefined> = Object.fromEntries(Object.entries(draft).map(([path, operation]) => {
    const leaf = leafAt(path);
    return [path, leaf === undefined ? "This setting is no longer served. Reset its draft." : draftError(leaf, operation)];
  }));
  const settle = (sent: SettingsDraft, confirmed?: EditableSettingsWire): void => {
    if (confirmed) {
      for (const leaf of settingsLeaves(confirmed)) if (sent[leaf.path]) bases.current.set(leaf.path, leaf);
    }
    setDraft(previous => Object.fromEntries(Object.entries(previous).filter(([path, operation]) => sent[path] !== operation)));
  };
  const conflict = (row: EditableSettingsWire) => settingsChanged([...bases.current.values()], row, draft);
  const dirtyCount = Object.keys(draft).length;
  const valid = dirtyCount > 0 && Object.values(errors).every(error => error === undefined);
  return [{ draft, errors, leaves, valid, dirtyCount,
    update: (path: string, raw: SettingsDraftInput, immediate: SaveAtOnce = false): void => {
      if (editable) saveAtOnce.current = immediate;
      edit(path, (previous, leaf, coupled) => withUpdate(previous, leaf, coupled, raw));
    },
    clear: (path: string): void => {
      if (editable) saveAtOnce.current = false;
      edit(path, (previous, _leaf, coupled) => ({ ...previous, ...Object.fromEntries(coupled.map(value => [value.path, { kind: "clear" as const }])) }));
    },
    reset: (path: string): void => edit(path, withReset),
    fieldLeft: (): void => { if (saveAtOnce.current === "when-left") saveAtOnce.current = true; },
    discard: (): void => {
      current.current = {};
      setDraft(current.current);
    } }, saveAtOnce, settle, () => current.current === draft, conflict] as const;
}

export function useDiscardChecking() {
  const [discardPending, setDiscardPending] = useState(false);
  const discardPendingRef = useRef(false);
  const setDiscardChecking = useCallback((checking: boolean) => {
    discardPendingRef.current = checking;
    setDiscardPending(checking);
  }, []);
  const discard = useMemo(() => ({ pending: discardPending, ref: discardPendingRef }), [discardPending]);
  return [discard, setDiscardChecking] as const;
}
