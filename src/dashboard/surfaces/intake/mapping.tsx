import { Table2 } from "lucide-react";
import { useMemo } from "react";
import type { z } from "zod";
import type { ColumnBindingSchema } from "../../../models/intake/mapping.js";
import type { IntakeTargetSchema } from "../../../models/intake/projection.js";
import type { SuggestionSchema } from "../../../models/intake/suggestions.js";
import type { IntakeSessionWire } from "../../../models/intake/wire.js";
import {
  Badge,
  Button,
  dsIcon,
  dsText,
  EmptyState,
  LockedValue,
  MetaLine,
  Select,
  Table,
  TBody,
  TD,
  TH,
  THead,
  TR,
} from "../../ds/ui.js";
import { cn } from "../../lib/class-names.js";
import { columnLabel, lockReason, sourceLabel, suggestionProposalText, type DetectedColumn } from "./intake-model.js";

type ColumnBinding = z.infer<typeof ColumnBindingSchema>;
type IntakeTarget = z.infer<typeof IntakeTargetSchema>;
type Suggestion = z.infer<typeof SuggestionSchema>;

/* ── mapping grid ─────────────────────────────────────────────────────────── */

/** Map every declared target field; source-driven rows could hide required workflow fields. */
export function MappingGrid({
  session,
  busy,
  pending,
  onConfirm,
}: {
  session: IntakeSessionWire;
  busy: boolean;
  /** the in-flight command key, so the pressed control alone shows a spinner */
  pending: string | null;
  onConfirm: (targetFieldId: string, sourceColumnId: string) => void;
}) {
  const bindingOf = useMemo(
    () => new Map<string, ColumnBinding>(session.bindings.map((binding) => [binding.targetFieldId, binding])),
    [session.bindings],
  );
  const columnOf = useMemo(
    () => new Map<string, DetectedColumn>(session.columns.map((column) => [column.sourceColumnId, column])),
    [session.columns],
  );
  const suggestionsFor = useMemo(() => {
    const grouped = new Map<string, Suggestion[]>();
    for (const suggestion of session.suggestions) {
      grouped.set(suggestion.targetFieldId, [...(grouped.get(suggestion.targetFieldId) ?? []), suggestion]);
    }
    return grouped;
  }, [session.suggestions]);

  if (session.headerFingerprint === null) {
    return (
      <EmptyState
        icon={<Table2 aria-hidden className={dsIcon.lg} />}
        title="No header row is settled yet"
        description="Columns are read relative to the header row, so nothing can be mapped until one is chosen above."
      />
    );
  }

  const pickerLock = lockReason(session, busy);
  const locked = pickerLock !== undefined;

  return (
    <div className="overflow-x-auto">
      {}
      <Table label={`Column mapping for ${sourceLabel(session)}`}>
        <THead>
          <TR>
            <TH>Target field</TH>
            <TH>Bound column</TH>
            <TH>Suggestion</TH>
          </TR>
        </THead>
        <TBody>
          {session.targets.map((target) => {
            const binding = bindingOf.get(target.targetFieldId);
            const bound = binding === undefined ? undefined : columnOf.get(binding.sourceColumnId);
            const proposals = (suggestionsFor.get(target.targetFieldId) ?? [])
              .filter((suggestion) => suggestion.sourceColumnId !== binding?.sourceColumnId);
            return (
              <TR key={target.targetFieldId}>
                <TD className="align-top">
                  <TargetCell target={target} />
                </TD>
                <TD className="align-top">
                  <BoundColumnCell
                    target={target}
                    bound={bound}
                    columns={session.columns}
                    locked={pickerLock}
                    onPick={(sourceColumnId) => onConfirm(target.targetFieldId, sourceColumnId)}
                  />
                </TD>
                <TD className="align-top">
                  <SuggestionCell
                    proposals={proposals}
                    columnOf={columnOf}
                    locked={locked}
                    accepting={pending === `bind:${target.targetFieldId}`}
                    onAccept={(sourceColumnId) => onConfirm(target.targetFieldId, sourceColumnId)}
                  />
                </TD>
              </TR>
            );
          })}
        </TBody>
      </Table>
    </div>
  );
}

function TargetCell({ target }: { target: IntakeTarget }) {
  return (
    <span className="flex flex-col gap-[var(--ds-space-hair)]">
      <span className="flex items-baseline gap-[var(--ds-space-snug)]">
        <span className={cn(dsText.ui, "font-medium text-[color:var(--ds-fg)]")}>{target.label}</span>
        {target.required && <Badge tone="warning">required</Badge>}
      </span>
      <MetaLine items={[target.targetFieldId, `canonical ${target.canonicalFieldId}`]} />
    </span>
  );
}

/** Show source samples with bindings so correct headers cannot conceal wrong cell contents. */
function BoundColumnCell({
  target,
  bound,
  columns,
  locked,
  onPick,
}: {
  target: IntakeTarget;
  bound: DetectedColumn | undefined;
  columns: readonly DetectedColumn[];
  locked: string | undefined;
  onPick: (sourceColumnId: string) => void;
}) {
  return (
    <span className="flex min-w-[var(--ds-w-member-detail)] flex-col gap-[var(--ds-space-tight)]">
      {locked === undefined ? (
        <Select
          aria-label={`Source column for ${target.label}`}
          value={bound?.sourceColumnId ?? ""}
          onChange={(event) => {
            const next = event.currentTarget.value;
            // The empty option means unbound; do not imply an unsupported unbind action.
            if (next.length === 0) return;
            onPick(next);
          }}
        >
          <option value="">— unbound —</option>
          {columns.map((column) => (
            <option key={column.sourceColumnId} value={column.sourceColumnId}>
              {columnLabel(column)}
            </option>
          ))}
        </Select>
      ) : <LockedValue value={bound === undefined ? "— unbound —" : columnLabel(bound)} reason={locked} />}
      {bound !== undefined && bound.samples.length > 0 && (
        <span className={cn(dsText.meta, dsText.nums, "text-[color:var(--ds-fg-muted)]")}>
          {bound.samples.slice(0, 3).join(" · ")}
        </span>
      )}
    </span>
  );
}

/** Ambiguous suggestions carry no visual preference; the operator must choose the binding. */
function SuggestionCell({
  proposals,
  columnOf,
  locked,
  accepting,
  onAccept,
}: {
  proposals: readonly Suggestion[];
  columnOf: ReadonlyMap<string, DetectedColumn>;
  locked: boolean;
  /** true while THIS target's binding is in flight — the press is answered */
  accepting: boolean;
  onAccept: (sourceColumnId: string) => void;
}) {
  if (proposals.length === 0) {
    return <span className={cn(dsText.meta, "text-[color:var(--ds-fg-faint)]")}>no proposal</span>;
  }
  return (
    <span className="flex flex-col gap-[var(--ds-space-tight)]">
      {proposals.map((proposal) => {
        const column = columnOf.get(proposal.sourceColumnId);
        return (
          <span
            key={proposal.sourceColumnId}
            className={cn(
              "flex flex-col gap-[var(--ds-space-hair)] rounded-[var(--ds-radius-md)]",
              "border border-dashed border-[color:var(--ds-recess-border)] bg-[var(--ds-recess-bg)]",
              "px-[var(--ds-space-base)] py-[var(--ds-space-tight)]",
            )}
          >
            <span className="flex items-center gap-[var(--ds-space-snug)]">
              <span className={cn(dsText.body, "min-w-0 flex-1 truncate text-[color:var(--ds-recess-fg)]")}>
                {column === undefined ? proposal.sourceColumnId : columnLabel(column)}
              </span>
              <Button
                size="sm"
                variant="secondary"
                disabled={locked}
                loading={accepting}
                onClick={() => onAccept(proposal.sourceColumnId)}
                aria-label={`Bind ${column === undefined ? proposal.sourceColumnId : columnLabel(column)}`}
              >
                Use it
              </Button>
            </span>
            <MetaLine
              items={[
                suggestionProposalText(proposal),
                proposal.ambiguous ? "another column scores the same — check both" : undefined,
              ]}
            />
          </span>
        );
      })}
    </span>
  );
}
