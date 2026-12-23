import { useRef, useState } from "react";
import type { IntakeSessionWire } from "../../../models/intake/wire.js";
import type { IntakeCommand } from "./intake-command-model.js";

export type RowEditing = Readonly<{ line: string; sourceRow: number; field?: string; fieldLabel: string; present: string; text: string }>;
type HeldCommand = Readonly<{ command: IntakeCommand; pendingKey: string }>;
export type RowDraft = ReturnType<typeof useRowDraft>;

export function rowEditKey({ sourceRow, field }: Pick<RowEditing, "sourceRow" | "field">): string {
  return field === undefined ? `exclude:${String(sourceRow)}` : `fix:${String(sourceRow)}:${field}`;
}

export function rowEditChanged({ text, present }: RowEditing): boolean {
  return text.trim() !== "" && text !== present;
}

function correctionSaved(editing: RowEditing, session: IntakeSessionWire): boolean {
  return rowEditChanged(editing) && session.corrections.some(row =>
    row.sourceRow === editing.sourceRow && row.field === editing.field && row.correctedValue === editing.text);
}

export function useRowDraft(session: IntakeSessionWire | undefined, isEditable: (line: string) => boolean) {
  const [editing, edit] = useState<RowEditing | null>(null);
  const [leaving, setLeaving] = useState<RowEditing | HeldCommand | "window" | null>(null);
  const openers = useRef(new Map<string, HTMLButtonElement>());
  if (editing !== null && session !== undefined && (correctionSaved(editing, session) || !isEditable(editing.line))) {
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
