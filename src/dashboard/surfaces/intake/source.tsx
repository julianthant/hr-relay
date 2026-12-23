import { useState } from "react";
import type { IntakeSessionWire } from "../../../models/intake/wire.js";
import { ConfirmDialog, Field, LockedValue, Select } from "../../ds/ui.js";
import { plural } from "../shared/status/format.js";
import { headerCandidateOptionLabel, lockReason } from "./intake-model.js";

export type LayoutSelection = Readonly<{ sheet?: string; headerRowIndex?: number }>;
type PickerProps = Readonly<{ session: IntakeSessionWire; locked: string | undefined; request: (selection: LayoutSelection) => void }>;

function SheetPicker({ session, locked, request }: PickerProps) {
  return <Field label="Sheet" className="w-60">
    {locked === undefined
      ? <Select value={session.sheet} onChange={event => request({ sheet: event.currentTarget.value })}>
        {session.sheets.map(sheet => <option key={sheet} value={sheet}>{sheet}</option>)}
      </Select>
      : <LockedValue value={session.sheet} reason={locked} />}
  </Field>;
}

function HeaderRowPicker({ session, locked, request }: PickerProps) {
  const settled = session.headerRowIndex;
  const chosen = session.headerCandidates.find(candidate => candidate.rowIndex === settled);
  return <Field label="Header row" className="w-full max-w-xl">
    {locked === undefined
      ? <Select value={settled === null ? "" : String(settled)} onChange={event => request({ headerRowIndex: Number(event.currentTarget.value) })}>
        {settled === null && <option value="">Choose a row</option>}
        {session.headerCandidates.map(candidate => <option key={candidate.rowIndex} value={String(candidate.rowIndex)}>{headerCandidateOptionLabel(candidate)}</option>)}
      </Select>
      : <LockedValue value={chosen === undefined ? "No header row chosen" : headerCandidateOptionLabel(chosen)} reason={locked} />}
  </Field>;
}

function clearedText(session: IntakeSessionWire): string {
  return `Clears ${[
    plural(session.bindings.length, "matched column"),
    plural(session.corrections.length, "correction"),
    plural(session.exclusions.length, "excluded row"),
  ].join(", ")}.`;
}

export function LayoutPickers({ session, busy, onInspect }: Readonly<{
  session: IntakeSessionWire; busy: boolean; onInspect: (selection: LayoutSelection) => void;
}>) {
  const [confirming, setConfirming] = useState<LayoutSelection | null>(null);
  const locked = lockReason(session, busy);
  const clears = session.bindings.length + session.corrections.length + session.exclusions.length > 0;
  const request = (selection: LayoutSelection): void => {
    if (clears) setConfirming(selection);
    else onInspect(selection);
  };
  return <section aria-label="File layout" className="flex flex-wrap items-end gap-[var(--ds-space-cozy)]">
    {session.sheets.length > 1 && <SheetPicker session={session} locked={locked} request={request} />}
    <HeaderRowPicker session={session} locked={locked} request={request} />
    <ConfirmDialog
      open={confirming !== null}
      onOpenChange={open => { if (!open) setConfirming(null); }}
      title={confirming?.sheet === undefined ? "Change the header row?" : "Change the sheet?"}
      description={clearedText(session)}
      confirmLabel="Change"
      destructive
      onConfirm={() => {
        if (confirming !== null) onInspect(confirming);
        setConfirming(null);
      }}
    />
  </section>;
}
