import { Check, X } from "lucide-react";
import { useRef, useState } from "react";
import type { z } from "zod";
import type { RowRejectSchema } from "../../../models/intake/manifest.js";
import { Badge, Button, Panel, dsIcon, dsText, Field, Input, Table, TBody, TD, TH, THead, TR } from "../../ds/ui.js";
import { cn } from "../../lib/utils.js";
import { correctionEditorLabel, exclusionEditorLabel, INTAKE_REVIEW_CONTROL_NAMES, INTAKE_REVIEW_COPY, REJECT_KIND_LABEL, rejectRawText } from "./intake-review-model.js";

type RowReject = z.infer<typeof RowRejectSchema>;
type Correction = Readonly<{ sourceRow: number; field: string; value: string }>;
type Exclusion = Readonly<{ sourceRow: number; reason: string }>;
type Opener = (key: string) => (node: HTMLButtonElement | null) => void;
const HIT_AREA = "relative after:absolute after:inset-x-0 after:top-1/2 after:h-11 after:-translate-y-1/2 after:content-['']";

function RejectSource({ reject, labelOf }: Readonly<{ reject: RowReject; labelOf: (targetFieldId: string) => string }>) {
  const raw = rejectRawText(reject);
  return (
    <span className="flex flex-col">
      <span className={cn(dsText.body, "text-[color:var(--ds-fg)]")}>{"field" in reject ? labelOf(reject.field) : "—"}</span>
      {"column" in reject && <span className={cn(dsText.meta, "text-[color:var(--ds-fg-muted)]")}>“{reject.column.header}”</span>}
      {raw !== undefined && <span className={cn(dsText.meta, dsText.nums, "text-[color:var(--ds-fg-faint)]")}>{raw}</span>}
    </span>
  );
}

function RejectRow({ reject, locked, labelOf, opener, onFix, onExclude }: Readonly<{
  reject: RowReject; locked: boolean; labelOf: (targetFieldId: string) => string; opener: Opener;
  onFix: (sourceRow: number, field: string) => void; onExclude: (sourceRow: number) => void;
}>) {
  const correctable = reject.kind === "cell-coercion" || reject.kind === "field-schema";
  return (
    <TR>
      <TD numeric align="right">{String(reject.sourceRow)}</TD>
      <TD>
        <Badge tone={reject.kind === "duplicate-identity" || reject.kind === "cross-field" ? "warning" : "danger"}>
          {REJECT_KIND_LABEL[reject.kind]}
        </Badge>
      </TD>
      <TD><RejectSource reject={reject} labelOf={labelOf} /></TD>
      <TD className="max-w-[420px]">
        <span className="block">{reject.reason}</span>
        <span className={cn(dsText.meta, dsText.nums, "text-[color:var(--ds-fg-faint)]")}>{`code ${reject.code}`}</span>
      </TD>
      <TD align="right">
        <span className="flex justify-end gap-[var(--ds-space-tight)]">
          {correctable && "field" in reject && (
            <Button
              ref={opener(`fix:${String(reject.sourceRow)}:${reject.field}`)}
              size="sm"
              variant="outline"
              className={HIT_AREA}
              disabled={locked}
              aria-label={`${INTAKE_REVIEW_COPY.fixCell}, row ${String(reject.sourceRow)}, ${labelOf(reject.field)}`}
              onClick={() => onFix(reject.sourceRow, reject.field)}
            >
              {INTAKE_REVIEW_COPY.fixCell}
            </Button>
          )}
          <Button
            ref={opener(`exclude:${String(reject.sourceRow)}`)}
            size="sm"
            variant="outline"
            className={HIT_AREA}
            disabled={locked}
            aria-label={`Exclude row ${String(reject.sourceRow)}`}
            onClick={() => onExclude(reject.sourceRow)}
          >
            {INTAKE_REVIEW_COPY.exclude}
          </Button>
        </span>
      </TD>
    </TR>
  );
}

type EditorProps = Readonly<{ locked: boolean; pending: string | null; onCancel: () => void }>;

function CorrectionEditor({ correction, label, locked, pending, onCancel, onChange, onCorrect }: EditorProps & Readonly<{
  correction: Correction; label: string; onChange: (next: Correction) => void; onCorrect: (sourceRow: number, field: string, correctedValue: string) => void;
}>) {
  return (
    <Panel variant="card"
      role="region"
      aria-labelledby="intake-correction-editor-heading"
      className="flex flex-col gap-[var(--ds-space-base)] p-[var(--ds-space-cozy)]"
    >
      <span
        id="intake-correction-editor-heading"
        className={cn(dsText.ui, "font-medium", "text-[color:var(--ds-fg)]")}
      >
        {correctionEditorLabel(correction.sourceRow, label)}
      </span>
      <Field label={INTAKE_REVIEW_COPY.correctedValue} description={INTAKE_REVIEW_COPY.correctionDescription}>
        <Input
          autoFocus
          autoComplete="off"
          name={INTAKE_REVIEW_CONTROL_NAMES.correctedValue}
          value={correction.value}
          disabled={locked}
          onChange={(event) => onChange({ ...correction, value: event.currentTarget.value })}
        />
      </Field>
      <span className="flex justify-end gap-[var(--ds-space-base)]">
        <Button variant="secondary" icon={<X aria-hidden className={dsIcon.md} />} disabled={locked} onClick={onCancel}>
          {INTAKE_REVIEW_COPY.cancel}
        </Button>
        <Button
          variant="primary"
          icon={<Check aria-hidden className={dsIcon.md} />}
          disabled={locked || correction.value.trim() === ""}
          loading={pending === `fix:${String(correction.sourceRow)}:${correction.field}`}
          onClick={() => onCorrect(correction.sourceRow, correction.field, correction.value)}
        >
          {INTAKE_REVIEW_COPY.reCoerce}
        </Button>
      </span>
    </Panel>
  );
}

function ExclusionEditor({ exclusion, locked, pending, onCancel, onChange, onExclude }: EditorProps & Readonly<{
  exclusion: Exclusion; onChange: (next: Exclusion) => void; onExclude: (sourceRow: number, reason: string) => void;
}>) {
  return (
    <Panel variant="card"
      role="region"
      aria-labelledby="intake-exclusion-editor-heading"
      className="flex flex-col gap-[var(--ds-space-base)] p-[var(--ds-space-cozy)]"
    >
      <span
        id="intake-exclusion-editor-heading"
        className={cn(dsText.ui, "font-medium", "text-[color:var(--ds-fg)]")}
      >
        {exclusionEditorLabel(exclusion.sourceRow)}
      </span>
      <Field
        label={INTAKE_REVIEW_COPY.reason}
        required
        error={exclusion.reason.trim() === "" ? INTAKE_REVIEW_COPY.exclusionError : null}
        description={INTAKE_REVIEW_COPY.exclusionDescription}
      >
        <Input
          autoFocus
          autoComplete="off"
          name={INTAKE_REVIEW_CONTROL_NAMES.exclusionReason}
          value={exclusion.reason}
          disabled={locked}
          placeholder={INTAKE_REVIEW_COPY.exclusionPlaceholder}
          onChange={(event) => onChange({ ...exclusion, reason: event.currentTarget.value })}
        />
      </Field>
      <span className="flex justify-end gap-[var(--ds-space-base)]">
        <Button variant="secondary" icon={<X aria-hidden className={dsIcon.md} />} disabled={locked} onClick={onCancel}>
          {INTAKE_REVIEW_COPY.cancel}
        </Button>
        <Button
          variant="primary"
          icon={<Check aria-hidden className={dsIcon.md} />}
          disabled={locked || exclusion.reason.trim() === ""}
          loading={pending === `exclude:${String(exclusion.sourceRow)}`}
          onClick={() => onExclude(exclusion.sourceRow, exclusion.reason.trim())}
        >
          {INTAKE_REVIEW_COPY.excludeWithReason}
        </Button>
      </span>
    </Panel>
  );
}

export function RejectedRowsTable({
  rejects,
  locked,
  pending,
  labelOf,
  onCorrect,
  onExclude,
}: {
  rejects: readonly RowReject[];
  locked: boolean;
  pending: string | null;
  labelOf: (targetFieldId: string) => string;
  onCorrect: (sourceRow: number, field: string, correctedValue: string) => void;
  onExclude: (sourceRow: number, reason: string) => void;
}) {
  const [correction, setCorrection] = useState<Correction | null>(null);
  const [exclusion, setExclusion] = useState<Exclusion | null>(null);
  const openers = useRef(new Map<string, HTMLButtonElement>());
  const opener: Opener = (key) => (node) => {
    if (node === null) openers.current.delete(key);
    else openers.current.set(key, node);
  };
  const cancelTo = (key: string, close: () => void) => () => {
    openers.current.get(key)?.focus();
    close();
  };
  const fix = (sourceRow: number, field: string) => { setExclusion(null); setCorrection({ sourceRow, field, value: "" }); };
  const exclude = (sourceRow: number) => { setCorrection(null); setExclusion({ sourceRow, reason: "" }); };

  return (
    <div className="flex flex-col gap-[var(--ds-space-cozy)]">
      <div className="overflow-x-auto">
        <Table label={INTAKE_REVIEW_COPY.tableLabel}>
          <THead>
            <TR>
              <TH align="right">{INTAKE_REVIEW_COPY.columns[0]}</TH>
              <TH>{INTAKE_REVIEW_COPY.columns[1]}</TH>
              <TH>{INTAKE_REVIEW_COPY.columns[2]}</TH>
              <TH>{INTAKE_REVIEW_COPY.columns[3]}</TH>
              <TH align="right">{INTAKE_REVIEW_COPY.columns[4]}</TH>
            </TR>
          </THead>
          <TBody>
            {rejects.map((reject) => <RejectRow key={reject.rejectId} reject={reject} locked={locked} labelOf={labelOf} opener={opener} onFix={fix} onExclude={exclude} />)}
          </TBody>
        </Table>
      </div>

      {correction !== null && (
        <CorrectionEditor key={`${String(correction.sourceRow)}:${correction.field}`} correction={correction} label={labelOf(correction.field)}
          locked={locked} pending={pending} onChange={setCorrection} onCorrect={onCorrect}
          onCancel={cancelTo(`fix:${String(correction.sourceRow)}:${correction.field}`, () => setCorrection(null))} />
      )}

      {exclusion !== null && (
        <ExclusionEditor key={String(exclusion.sourceRow)} exclusion={exclusion} locked={locked} pending={pending} onChange={setExclusion} onExclude={onExclude}
          onCancel={cancelTo(`exclude:${String(exclusion.sourceRow)}`, () => setExclusion(null))} />
      )}
    </div>
  );
}
