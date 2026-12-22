import type { z } from "zod";
import type { RowRejectSchema } from "../../../models/intake/manifest.js";
import type { IntakeSessionWire } from "../../../models/intake/wire.js";

export type RowReject = z.infer<typeof RowRejectSchema>;
export type LabelOf = (targetFieldId: string) => string;
export type Opener = (key: string) => (node: HTMLButtonElement | null) => void;
export type Editing = Readonly<{
  sourceRow: number;
  field?: string;
  text: string;
}>;
type ReviewCommands = Readonly<{
  onCorrect: (sourceRow: number, field: string, correctedValue: string) => void;
  onExclude: (sourceRow: number, reason: string) => void;
}>;

export const editKey = ({ sourceRow, field }: Pick<Editing, "sourceRow" | "field">) =>
  field === undefined ? `exclude:${String(sourceRow)}` : `fix:${String(sourceRow)}:${field}`;

export function targetLabel(session: IntakeSessionWire, field: string): string {
  return session.targets.find((target) => target.targetFieldId === field)?.label ?? field;
}

export type ReviewEditorProps = ReviewCommands & Readonly<{
  editing: Editing;
  locked: boolean;
  correctionLocked: boolean;
  pending: string | null;
  labelOf: LabelOf;
  onChange: (next: Editing) => void;
  onCancel: () => void;
}>;

export type RejectedRowsProps = ReviewCommands & Readonly<{
  rejects: readonly RowReject[];
  locked: boolean;
  correctionLocked: boolean;
  pending: string | null;
  labelOf: LabelOf;
}>;

export type RejectRowProps = Readonly<{
  reject: RowReject;
  locked: boolean;
  correctionLocked: boolean;
  labelOf: LabelOf;
  opener: Opener;
  onEdit: (next: Editing) => void;
}>;

export type ReviewProps = ReviewCommands & Readonly<{
  session: IntakeSessionWire;
  busy: boolean;
  canDraftCorrection: boolean;
  readConfirmed: boolean;
  pending: string | null;
  reviewed: boolean;
  onReviewed: (next: boolean) => void;
}>;
