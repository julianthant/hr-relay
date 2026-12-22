import { Check, CheckCircle2, ListChecks, X } from "lucide-react";
import { useRef, useState, type ReactNode } from "react";
import type { z } from "zod";
import type { RowRejectSchema } from "../../../models/intake/manifest.js";
import type { IntakeSessionWire } from "../../../models/intake/wire.js";
import {
  Badge, Button, EmptyState, Field, Input, MetaLine, Panel, SectionLabel, Switch,
  Table, TBody, TD, TH, THead, TR, Well,
} from "../../ds/ui.js";
import { dsIcon, dsText } from "../../ds/theme/tokens.js";
import { formatTime } from "../../lib/date-format.js";
import { cn } from "../../lib/class-names.js";
import { IdentifierPopover } from "./manifest.js";
import {
  correctionEditorLabel, correctionText, exclusionEditorLabel, INTAKE_REVIEW_CONTROL_NAMES, INTAKE_REVIEW_COPY,
  REJECT_KIND_LABEL, REJECT_KIND_NEXT_STEP, rejectionReviewLabel, rejectRawText,
} from "./intake-review-model.js";

type RowReject = z.infer<typeof RowRejectSchema>;
type Validated = Extract<IntakeSessionWire["validation"], { state: "validated" }>;
type LabelOf = (targetFieldId: string) => string;
type Opener = (key: string) => (node: HTMLButtonElement | null) => void;
type Editing = Readonly<{ sourceRow: number; field?: string; text: string }>;
type ReviewCommands = Readonly<{
  onCorrect: (sourceRow: number, field: string, correctedValue: string) => void;
  onExclude: (sourceRow: number, reason: string) => void;
}>;

const HIT_AREA = "relative after:absolute after:inset-x-0 after:top-1/2 after:h-11 after:-translate-y-1/2 after:content-['']";
const editKey = ({ sourceRow, field }: Pick<Editing, "sourceRow" | "field">) =>
  field === undefined ? `exclude:${String(sourceRow)}` : `fix:${String(sourceRow)}:${field}`;

function RejectSource({ reject, labelOf }: Readonly<{ reject: RowReject; labelOf: LabelOf }>) {
  const raw = rejectRawText(reject);
  return (
    <span className="flex flex-col">
      <span className={cn(dsText.body, "text-[color:var(--ds-fg)]")}>{"field" in reject ? labelOf(reject.field) : "—"}</span>
      {"column" in reject && <span className={cn(dsText.meta, "text-[color:var(--ds-fg-muted)]")}>“{reject.column.header}”</span>}
      {raw !== undefined && <span className={cn(dsText.meta, dsText.nums, "text-[color:var(--ds-fg-faint)]")}>{raw}</span>}
    </span>
  );
}

function RejectRow({ reject, locked, correctionLocked, labelOf, opener, onEdit }: Readonly<{
  reject: RowReject; locked: boolean; correctionLocked: boolean; labelOf: LabelOf; opener: Opener; onEdit: (next: Editing) => void;
}>) {
  const { sourceRow } = reject;
  const open = (label: string, text: string, field?: string) => (
    <Button ref={opener(editKey({ sourceRow, field }))} size="sm" variant="outline" className={HIT_AREA} disabled={field === undefined ? locked : correctionLocked}
      aria-label={label} onClick={() => onEdit({ sourceRow, field, text: "" })}>
      {text}
    </Button>
  );
  return (
    <TR>
      <TD numeric align="right">{String(sourceRow)}</TD>
      <TD>
        <Badge tone={reject.kind === "duplicate-identity" || reject.kind === "cross-field" ? "warning" : "danger"}>
          {REJECT_KIND_LABEL[reject.kind]}
        </Badge>
      </TD>
      <TD><RejectSource reject={reject} labelOf={labelOf} /></TD>
      <TD className="max-w-[420px]">
        <span className="flex items-start gap-[var(--ds-space-tight)]">
          <span className="min-w-0">{reject.reason}</span>
          <span className="-my-1 flex"><IdentifierPopover label={`Show the reason code for row ${String(sourceRow)}, ${"field" in reject ? labelOf(reject.field) : REJECT_KIND_LABEL[reject.kind]}`} title={`Row ${String(sourceRow)}`} facts={[{ key: "Reason code", value: reject.code }]} /></span>
        </span>
        <span className={cn(dsText.meta, "block text-[color:var(--ds-fg-secondary)]")}>{REJECT_KIND_NEXT_STEP[reject.kind]}</span>
      </TD>
      <TD align="right">
        <span className="flex justify-end gap-[var(--ds-space-tight)]">
          {(reject.kind === "cell-coercion" || reject.kind === "field-schema") && open(
            `${INTAKE_REVIEW_COPY.fixCell}, row ${String(sourceRow)}, ${labelOf(reject.field)}`, INTAKE_REVIEW_COPY.fixCell, reject.field)}
          {open(exclusionEditorLabel(sourceRow), INTAKE_REVIEW_COPY.exclude)}
        </span>
      </TD>
    </TR>
  );
}

function EditorPanel({ id, heading, children }: Readonly<{ id: string; heading: string; children: ReactNode }>) {
  return (
    <Panel variant="card" role="region" aria-labelledby={id} className="flex flex-col gap-[var(--ds-space-base)] p-[var(--ds-space-cozy)]">
      <span id={id} className={cn(dsText.ui, "font-medium", "text-[color:var(--ds-fg)]")}>{heading}</span>
      {children}
    </Panel>
  );
}

function ReviewEditor({ editing, locked, correctionLocked, pending, labelOf, onChange, onCancel, onCorrect, onExclude }: ReviewCommands & Readonly<{
  editing: Editing; locked: boolean; correctionLocked: boolean; pending: string | null; labelOf: LabelOf; onChange: (next: Editing) => void; onCancel: () => void;
}>) {
  const { sourceRow, field, text } = editing;
  const fixing = field !== undefined;
  const empty = text.trim() === "";
  return (
    <EditorPanel
      id={fixing ? "intake-correction-editor-heading" : "intake-exclusion-editor-heading"}
      heading={fixing ? correctionEditorLabel(sourceRow, labelOf(field)) : exclusionEditorLabel(sourceRow)}
    >
      <Field
        label={fixing ? INTAKE_REVIEW_COPY.correctedValue : INTAKE_REVIEW_COPY.reason}
        required={!fixing}
        error={!fixing && empty ? INTAKE_REVIEW_COPY.exclusionError : null}
        description={fixing ? INTAKE_REVIEW_COPY.correctionDescription : INTAKE_REVIEW_COPY.exclusionDescription}
      >
        <Input
          autoFocus
          autoComplete="off"
          name={INTAKE_REVIEW_CONTROL_NAMES[fixing ? "correctedValue" : "exclusionReason"]}
          value={text}
          disabled={fixing ? correctionLocked : locked}
          placeholder={fixing ? undefined : INTAKE_REVIEW_COPY.exclusionPlaceholder}
          onChange={(event) => onChange({ ...editing, text: event.currentTarget.value })}
        />
      </Field>
      <span className="flex justify-end gap-[var(--ds-space-base)]">
        <Button variant="secondary" icon={<X aria-hidden className={dsIcon.md} />} disabled={locked} onClick={onCancel}>
          {INTAKE_REVIEW_COPY.cancel}
        </Button>
        <Button variant="primary" icon={<Check aria-hidden className={dsIcon.md} />} disabled={locked || empty} loading={pending === editKey(editing)}
          onClick={() => fixing ? onCorrect(sourceRow, field, text) : onExclude(sourceRow, text.trim())}>
          {fixing ? INTAKE_REVIEW_COPY.reCoerce : INTAKE_REVIEW_COPY.excludeWithReason}
        </Button>
      </span>
    </EditorPanel>
  );
}

function RejectedRowsTable({ rejects, locked, correctionLocked, pending, labelOf, onCorrect, onExclude }: ReviewCommands & Readonly<{
  rejects: readonly RowReject[]; locked: boolean; correctionLocked: boolean; pending: string | null; labelOf: LabelOf;
}>) {
  const [editing, setEditing] = useState<Editing | null>(null);
  const openers = useRef(new Map<string, HTMLButtonElement>());
  const opener: Opener = (key) => (node) => {
    if (node === null) openers.current.delete(key);
    else openers.current.set(key, node);
  };
  return (
    <div className="flex flex-col gap-[var(--ds-space-cozy)]">
      <div className="overflow-x-auto">
        <Table label={INTAKE_REVIEW_COPY.tableLabel}>
          <THead>
            <TR>
              {INTAKE_REVIEW_COPY.columns.map((column, index) => (
                <TH key={column} align={index === 0 || index === 4 ? "right" : undefined}>{column}</TH>
              ))}
            </TR>
          </THead>
          <TBody>
            {rejects.map((reject) => (
              <RejectRow key={reject.rejectId} reject={reject} locked={locked} correctionLocked={correctionLocked} labelOf={labelOf} opener={opener} onEdit={setEditing} />
            ))}
          </TBody>
        </Table>
      </div>
      {editing !== null && (
        <ReviewEditor key={editKey(editing)} editing={editing} locked={locked} correctionLocked={correctionLocked} pending={pending} labelOf={labelOf} onChange={setEditing}
          onCorrect={onCorrect} onExclude={onExclude}
          onCancel={() => {
            openers.current.get(editKey(editing))?.focus();
            setEditing(null);
          }} />
      )}
    </div>
  );
}

function ReviewHistory({ session, validation, labelOf }: Readonly<{ session: IntakeSessionWire; validation: Validated; labelOf: LabelOf }>) {
  return <>
    {session.corrections.length > 0 && (
      <Well aria-label="Corrected cells" className="flex flex-col gap-[var(--ds-space-tight)]">
        <SectionLabel>{INTAKE_REVIEW_COPY.corrections}</SectionLabel>
        {session.corrections.map((correction) => (
          <span
            key={`${String(correction.sourceRow)}:${correction.field}`}
            className={cn(dsText.body, "flex flex-wrap items-baseline gap-[var(--ds-space-snug)] text-[color:var(--ds-fg-secondary)]")}
          >
            {`Row ${String(correction.sourceRow)} · ${correctionText(correction, labelOf(correction.field))}`}
          </span>
        ))}
      </Well>
    )}
    {validation.excluded.length > 0 && (
      <Well aria-label="Excluded rows" className="flex flex-col gap-[var(--ds-space-tight)]">
        <SectionLabel>{INTAKE_REVIEW_COPY.exclusions}</SectionLabel>
        {session.exclusions.map((exclusion) => (
          <span key={exclusion.sourceRow} className={cn(dsText.body, "text-[color:var(--ds-fg-secondary)]")}>
            {`Row ${String(exclusion.sourceRow)}: ${exclusion.reason}`}
          </span>
        ))}
      </Well>
    )}
  </>;
}

type ReviewProps = ReviewCommands & Readonly<{
  session: IntakeSessionWire; busy: boolean; canDraftCorrection: boolean; readConfirmed: boolean; pending: string | null; reviewed: boolean; onReviewed: (next: boolean) => void;
}>;

function ValidatedReview({ session, validation, busy, canDraftCorrection, pending, reviewed, onReviewed, onCorrect, onExclude }: ReviewProps & Readonly<{ validation: Validated }>) {
  const rejects = [...validation.rejected].sort((left, right) => left.sourceRow - right.sourceRow);
  const closed = session.state === "enqueued" || session.state === "discarded";
  const locked = busy || closed;
  const labelOf = (targetFieldId: string): string =>
    session.targets.find((target) => target.targetFieldId === targetFieldId)?.label ?? targetFieldId;

  if (rejects.length === 0 && validation.excluded.length === 0 && session.corrections.length === 0) {
    return (
      <EmptyState icon={<CheckCircle2 aria-hidden className={dsIcon.lg} />} title={INTAKE_REVIEW_COPY.noRejectionsTitle}
        description={INTAKE_REVIEW_COPY.noRejectionsDescription} />
    );
  }
  return <>
    {rejects.length > 0 && (
      <>
        <RejectedRowsTable rejects={rejects} locked={locked} correctionLocked={closed || (busy && !canDraftCorrection)}
          pending={pending} labelOf={labelOf} onCorrect={onCorrect} onExclude={onExclude} />
        <Switch checked={reviewed} disabled={locked} className="min-h-11" onCheckedChange={onReviewed}
          label={rejectionReviewLabel(new Set(rejects.map((reject) => reject.sourceRow)).size)}
          description={INTAKE_REVIEW_COPY.reviewDescription} />
      </>
    )}
    <ReviewHistory session={session} validation={validation} labelOf={labelOf} />
  </>;
}

export function ValidationReview(props: ReviewProps) {
  const { session } = props;
  const { validation } = session;
  if (validation.state === "none") {
    return (
      <EmptyState
        icon={<ListChecks aria-hidden className={dsIcon.lg} />}
        title="Rows not checked yet"
        description={
          session.bindings.length === 0
            ? "Match at least one column on Mapping, then press Check rows to see which rows can run."
            : "A mapping change clears the last check. Press Check rows to check every row against the current mapping."
        }
      />
    );
  }
  return (
    <div className="flex flex-col gap-[var(--ds-space-loose)] pt-[var(--ds-space-base)]">
      {props.readConfirmed && <MetaLine items={[`Checked ${formatTime(validation.validatedAt)}`, `File read ${formatTime(validation.readAt)}`]} />}
      <ValidatedReview {...props} validation={validation} />
    </div>
  );
}
