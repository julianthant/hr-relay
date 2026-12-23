import { useRef, useState } from "react";
import type { IntakeSessionWire } from "../../../models/intake/wire.js";
import type { IntakeCommand } from "./intake-command-model.js";
import { intakeRowLines, type CheckedSession } from "./intake-stage-model.js";

export type RowEditing = Readonly<{ line: string; sourceRow: number; field?: string; fieldLabel: string; present: string; text: string }>;
type HeldCommand = Readonly<{ command: IntakeCommand; pendingKey: string }>;
export type RowDraft = ReturnType<typeof useRowDraft>;

export function rowEditKey({ sourceRow, field }: Pick<RowEditing, "sourceRow" | "field">): string {
  return field === undefined ? `exclude:${String(sourceRow)}` : `fix:${String(sourceRow)}:${field}`;
}

export function rowEditChanged({ text, present }: RowEditing): boolean {
  return text.trim() !== "" && text !== present;
}

function stillOpen(editing: RowEditing, session: IntakeSessionWire, checked: CheckedSession | undefined): boolean {
  if (checked === undefined) return false;
  const saved = rowEditChanged(editing) && session.corrections.some(row =>
    row.sourceRow === editing.sourceRow && row.field === editing.field && row.correctedValue === editing.text);
  return !saved && intakeRowLines(session, checked, "all").some(line => line.key === editing.line && line.editable);
}

export function useRowDraft(session: IntakeSessionWire | undefined, checked: CheckedSession | undefined) {
  const [editing, edit] = useState<RowEditing | null>(null);
  const [leaving, setLeaving] = useState<RowEditing | HeldCommand | "window" | null>(null);
  const openers = useRef(new Map<string, HTMLButtonElement>());
  if (editing !== null && session !== undefined && !stillOpen(editing, session, checked)) {
    edit(null);
    setLeaving(null);
  }
  const unsaved = editing !== null && rowEditChanged(editing);
  return {
    editing, edit, unsaved, leaving, setLeaving,
    start: (next: RowEditing) => {
      if (editing !== null && rowEditKey(editing) === rowEditKey(next)) return;
      if (unsaved) setLeaving(next);
      else edit(next);
    },
    opener: (key: string) => (node: HTMLButtonElement | null) => {
      if (node === null) openers.current.delete(key);
      else openers.current.set(key, node);
    },
    cancel: () => {
      if (editing !== null) openers.current.get(rowEditKey(editing))?.focus();
      edit(null);
    },
  };
}
