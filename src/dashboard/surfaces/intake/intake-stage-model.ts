import { useRef, useState } from "react";
import type { JsonValue } from "../../../rules/validation/canonical-json.js";
import type { RowReject } from "../../../models/intake/manifest.js";
import type { IntakeSessionWire } from "../../../models/intake/wire.js";
import { rejectRawText, rejectReasonText } from "./intake-model.js";

export type IntakeStep = "columns" | "rows" | "start";
type IntakeRowStatus = "Rejected" | "Corrected" | "Excluded" | "Ready" | "Started";
export type CheckedSession = IntakeSessionWire & Readonly<{ validation: Extract<IntakeSessionWire["validation"], { state: "validated" }> }>;

export type IntakeRowLine = Readonly<{
  key: string;
  sourceRow: number;
  first: boolean;
  status: IntakeRowStatus;
  field: string;
  value: string;
  reason: string;
  fix: string | undefined;
  editable: boolean;
}>;

type LineFacts = Readonly<{ key: string; field?: string; value?: string; reason?: string; fix?: string }>;

export function intakeStep(value: string): IntakeStep {
  if (value === "columns" || value === "rows" || value === "start") return value;
  throw new Error(`intake workspace received an undeclared step: ${value}`);
}

function isChecked(session: IntakeSessionWire): session is CheckedSession {
  return session.validation.state === "validated";
}

function layoutKey(session: IntakeSessionWire): string {
  return JSON.stringify([session.sheet, session.headerFingerprint, session.rowCount,
    session.bindings.map(binding => [binding.targetFieldId, binding.sourceColumnId])]);
}

export function lastCheckedSession(session: IntakeSessionWire | undefined, previous: CheckedSession | undefined): CheckedSession | undefined {
  if (session === undefined) return previous;
  if (isChecked(session)) return session;
  return previous?.intakeSessionId === session.intakeSessionId && layoutKey(previous) === layoutKey(session) ? previous : undefined;
}

export function useCheckedSession(session: IntakeSessionWire | undefined): CheckedSession | undefined {
  const [previous, setPrevious] = useState<CheckedSession>();
  const checked = lastCheckedSession(session, previous);
  if (checked !== previous) setPrevious(checked);
  return checked;
}

export function defaultIntakeStep(session: IntakeSessionWire, checked: CheckedSession | undefined): IntakeStep {
  if (session.state === "enqueued") return "start";
  return checked === undefined ? "columns" : "rows";
}

export function parsedValueText(session: IntakeSessionWire, parsedInput: JsonValue): string {
  return session.targets.map(target => valueAt(parsedInput, target.targetFieldId.split("."))).filter(text => text !== "").join(" · ");
}

export type ChangedField = Readonly<{ label: string; was: string; now: string }>;

export function changedFields(session: IntakeSessionWire, before: JsonValue, after: JsonValue): readonly ChangedField[] {
  return session.targets.flatMap(target => {
    const path = target.targetFieldId.split(".");
    const [was, now] = [valueAt(before, path), valueAt(after, path)];
    return was === now ? [] : [{ label: target.label, was, now }];
  });
}

function valueAt(input: JsonValue, path: readonly string[]): string {
  let current: JsonValue | undefined = input;
  for (const segment of path) {
    if (typeof current !== "object" || current === null || Array.isArray(current)) return "";
    current = (current as Readonly<Record<string, JsonValue>>)[segment];
  }
  if (current === undefined || current === null) return "";
  return typeof current === "object" ? JSON.stringify(current) : String(current);
}

function group<T extends { readonly sourceRow: number }>(rows: readonly T[]): ReadonlyMap<number, readonly T[]> {
  const grouped = new Map<number, T[]>();
  for (const row of rows) grouped.set(row.sourceRow, [...(grouped.get(row.sourceRow) ?? []), row]);
  return grouped;
}

function rowFacts(session: IntakeSessionWire, checked: CheckedSession) {
  const settled = new Set(checked.corrections.map(row => JSON.stringify([row.sourceRow, row.field, row.correctedValue])));
  return {
    session,
    unresolved: new Set<number>(checked.validation.unresolvedRows),
    rejects: group(checked.validation.rejected),
    corrections: group(session.corrections),
    unchecked: new Set<number>(session.corrections.filter(row => !settled.has(JSON.stringify([row.sourceRow, row.field, row.correctedValue]))).map(row => row.sourceRow)),
    exclusions: new Map<number, string>(session.exclusions.map(row => [row.sourceRow, row.reason])),
    started: new Map<number, string>((session.manifest?.validRows ?? []).map(row => [row.sourceRow, parsedValueText(session, row.parsedInput)])),
    labels: new Map(session.targets.map(target => [String(target.targetFieldId), target.label])),
  };
}

type RowFacts = ReturnType<typeof rowFacts>;

function rowStatus(facts: RowFacts, sourceRow: number): IntakeRowStatus {
  if (facts.exclusions.has(sourceRow)) return "Excluded";
  if (facts.started.has(sourceRow)) return "Started";
  if (facts.unchecked.has(sourceRow)) return "Corrected";
  if (facts.unresolved.has(sourceRow)) return "Rejected";
  return facts.corrections.has(sourceRow) ? "Corrected" : "Ready";
}

function rejectLine(facts: RowFacts, reject: RowReject): LineFacts {
  const label = "field" in reject ? facts.labels.get(reject.field) ?? reject.field : "";
  const fixable = reject.kind === "cell-coercion" || reject.kind === "field-schema";
  return { key: reject.rejectId, field: label, value: rejectRawText(reject), reason: rejectReasonText(reject, label), fix: fixable ? reject.field : undefined };
}

function lineFacts(facts: RowFacts, sourceRow: number, status: IntakeRowStatus): readonly LineFacts[] {
  const rejects = facts.rejects.get(sourceRow) ?? [];
  if (status === "Excluded") return [{ key: "excluded", reason: facts.exclusions.get(sourceRow) }];
  if (status === "Started") return [{ key: "started", value: facts.started.get(sourceRow) }];
  if (status === "Corrected") {
    return (facts.corrections.get(sourceRow) ?? []).map(row => ({
      key: row.field, field: facts.labels.get(row.field) ?? row.field, value: row.correctedValue, fix: row.field,
    }));
  }
  return rejects.length === 0 ? [{ key: "ready" }] : rejects.map(reject => rejectLine(facts, reject));
}

export function intakeRowLines(session: IntakeSessionWire, checked: CheckedSession, scope: "rejected" | "all"): IntakeRowLine[] {
  const facts = rowFacts(session, checked);
  const rows = scope === "all"
    ? Array.from({ length: session.rowCount }, (_, index) => index + 1)
    : [...facts.rejects.keys()].sort((left, right) => left - right);
  const closed = session.state === "enqueued" || session.state === "discarded";
  return rows.flatMap(sourceRow => {
    const status = rowStatus(facts, sourceRow);
    const editable = !closed && facts.rejects.has(sourceRow) && status !== "Excluded";
    return lineFacts(facts, sourceRow, status).map((line, index) => ({
      key: `${String(sourceRow)}:${line.key}`, sourceRow, first: index === 0, status, editable,
      field: line.field ?? "", value: line.value ?? "", reason: line.reason ?? "", fix: editable ? line.fix : undefined,
    }));
  });
}

export function uncheckedChanges(session: IntakeSessionWire, checked: CheckedSession): number {
  if (session.validation.state === "validated") return 0;
  const facts = rowFacts(session, checked);
  const excluded = new Set(checked.exclusions.map(row => row.sourceRow));
  return new Set([...facts.unchecked, ...session.exclusions.map(row => row.sourceRow).filter(row => !excluded.has(row))]).size;
}

export type RowEditing = Readonly<{ line: string; sourceRow: number; field?: string; fieldLabel: string; text: string }>;
export type RowDraft = ReturnType<typeof useRowDraft>;

export function rowEditKey({ sourceRow, field }: Pick<RowEditing, "sourceRow" | "field">): string {
  return field === undefined ? `exclude:${String(sourceRow)}` : `fix:${String(sourceRow)}:${field}`;
}

export function useRowDraft(session: IntakeSessionWire | undefined, checked: CheckedSession | undefined, pending: string | null) {
  const [editing, edit] = useState<RowEditing | null>(null);
  const openers = useRef(new Map<string, HTMLButtonElement>());
  const open = editing === null || session === undefined
    || (checked !== undefined && intakeRowLines(session, checked, "all").some(line => line.key === editing.line && line.editable));
  if (!open) edit(null);
  return {
    editing, edit,
    unsaved: editing !== null && editing.text.trim() !== "" && pending !== rowEditKey(editing),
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
