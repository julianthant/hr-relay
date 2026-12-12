import { useRef, useState } from "react";
import type { EditableSettingsLeafWire } from "../../../../models/dashboard/settings-editor.js";
import { coupledSettingsLeaves, draftError, settingInput, type SettingsDraft, type SettingsDraftInput } from "./settings-draft-model.js";

type Leaves = readonly EditableSettingsLeafWire[];

function draftErrors(draft: SettingsDraft, leaves: Leaves): Record<string, string | undefined> {
  return Object.fromEntries(Object.entries(draft).map(([path, operation]) => {
    const leaf = leaves.find(candidate => candidate.path === path);
    return [path, leaf === undefined ? "This setting is no longer served. Reset its draft." : draftError(leaf, operation)];
  }));
}

function withUpdate(previous: SettingsDraft, leaf: EditableSettingsLeafWire, leaves: Leaves, raw: SettingsDraftInput): SettingsDraft {
  const next = { ...previous };
  for (const coupled of coupledSettingsLeaves(leaf, leaves)) {
    if (next[coupled.path] === undefined || next[coupled.path]?.kind === "clear") next[coupled.path] = { kind: "set", raw: settingInput(coupled), companion: true };
  }
  next[leaf.path] = { kind: "set", raw };
  return next;
}

function withReset(previous: SettingsDraft, leaf: EditableSettingsLeafWire, leaves: Leaves): SettingsDraft {
  const next = { ...previous };
  const coupled = coupledSettingsLeaves(leaf, leaves);
  const keep = previous[leaf.path]?.kind !== "clear" && coupled.some(other => { const operation = next[other.path]; return other.path !== leaf.path && operation?.kind === "set" && !operation.companion; });
  if (keep) next[leaf.path] = { kind: "set", raw: settingInput(leaf), companion: true };
  else for (const other of coupled) delete next[other.path];
  return next;
}

export function useSettingsDrafts(editable: boolean, leaves: Leaves) {
  const [draft, setDraft] = useState<SettingsDraft>({});
  const saveAtOnce = useRef(false);
  const editableLeaf = (path: string) => editable ? leaves.find(candidate => candidate.path === path) : undefined;
  const update = (path: string, raw: SettingsDraftInput, immediate = false): void => {
    if (!editable) return;
    saveAtOnce.current = immediate;
    const leaf = editableLeaf(path); if (leaf === undefined) return;
    setDraft(previous => withUpdate(previous, leaf, leaves, raw));
  };
  const clear = (path: string): void => {
    const leaf = editableLeaf(path); if (leaf === undefined) return;
    setDraft(previous => ({ ...previous, ...Object.fromEntries(coupledSettingsLeaves(leaf, leaves).map(value => [value.path, { kind: "clear" as const }])) }));
  };
  const reset = (path: string): void => {
    const leaf = editableLeaf(path); if (leaf === undefined) return;
    setDraft(previous => withReset(previous, leaf, leaves));
  };
  const discard = (): void => setDraft({});
  const settle = (sent: SettingsDraft): void => setDraft(previous => Object.fromEntries(Object.entries(previous).filter(([path, operation]) => sent[path] !== operation)));
  return { draft, errors: draftErrors(draft, leaves), saveAtOnce, update, clear, reset, discard, settle };
}
