import { useMemo, useState } from "react";
import { AlertTriangle, CheckCircle2 } from "lucide-react";
import { cn } from "../../lib/utils.js";
import {
  BareButton,
  Button,
  Dialog,
  DialogBody,
  DialogContent,
  DialogFooter,
  StatusPill,
  FailureNotice,
  Notice,
  dsFocus,
  dsIcon,
  dsMotion,
  dsRadius,
  dsText,
} from "../../ds/ui.js";
import { OUTCOME_CHIP, bulkSummary } from "./queue-toolbar-model.js";
import { QUIT_EFFECT } from "../shared/status/status-model.js";
import {
  bulkClosingAssurance,
  bulkUnavailableSentence,
  type BulkBatchOutcome,
} from "../../app/commands/bulk-dispatch.js";

function OutcomeChip({ outcome }: { outcome: keyof typeof OUTCOME_CHIP }) {
  const chip = OUTCOME_CHIP[outcome];
  return <span className="flex shrink-0"><StatusPill status={chip.status} label={chip.label} size="sm" hideIcon presentation="queue" className={chip.className} /></span>;
}

function BulkResultRow({ outcome, subject, reason, onOpen }: { outcome: keyof typeof OUTCOME_CHIP; subject: string; reason?: string | undefined; onOpen: () => void }) {
  return <BareButton type="button" onClick={onOpen}
    className={cn("flex min-w-0 cursor-pointer items-center text-left h-[var(--ds-h-md)] gap-[var(--ds-space-snug)] px-[var(--ds-space-tight)]", dsRadius.sm, dsText.meta, dsFocus, dsMotion.fast, "hover:bg-[var(--ds-surface-3)]")}>
    <OutcomeChip outcome={outcome} />
    <span className="w-40 shrink-0 truncate text-[color:var(--ds-fg-secondary)]">{subject}</span>
    <span className="min-w-0 flex-1 truncate text-[color:var(--ds-fg-muted)]">{reason}</span>
  </BareButton>;
}

type BulkVector = Extract<BulkBatchOutcome["response"], { state: "vector" }>;
type BulkAssurance = ReturnType<typeof bulkClosingAssurance>;

function BulkResultList({ outcome, vector, onReviewed, onSelectRun }: {
  outcome: BulkBatchOutcome; vector: BulkVector; onReviewed: () => void; onSelectRun: (runId: string) => void;
}) {
  return <div className="flex max-h-40 flex-col overflow-y-auto">
    {vector.results.map((entry) => (
      <BulkResultRow key={entry.runId} outcome={entry.outcome} subject={outcome.subjects.get(entry.runId) ?? entry.runId}
        reason={entry.outcome === "conflict" ? `Changed before the ${outcome.plan.label.toLowerCase()}` : entry.detail.replace(/\.$/u, "")}
        onOpen={() => { onReviewed(); onSelectRun(entry.runId); }} />
    ))}
    {outcome.plan.skipped.map(row => <BulkResultRow key={row.runId} outcome="not-attempted" subject={row.title} reason={outcome.plan.skippedReason ?? `Not offered ${outcome.plan.label.toLowerCase()}`}
      onOpen={() => { onReviewed(); onSelectRun(row.runId); }} />)}
  </div>;
}

function BulkAssuranceNote({ assurance, label }: { assurance: BulkAssurance; label: string }) {
  return <p className={cn(dsText.meta, "mt-[var(--ds-space-snug)] flex items-start gap-[var(--ds-space-snug)] leading-snug text-[color:var(--ds-fg-muted)]")}>
    {assurance === "needs-review" ? (
      <>
        <AlertTriangle aria-hidden className={cn(dsIcon.sm, "mt-px shrink-0 text-[color:var(--ds-status-waiting-fg)]")} />
        Open each run to check it before trying again.
      </>
    ) : (
      <>
        <CheckCircle2 aria-hidden className={cn(dsIcon.sm, "mt-px shrink-0 text-[color:var(--ds-success-fg)]")} />
        Every selected row that offered {label.toLowerCase()} accepted it.
      </>
    )}
  </p>;
}

function BulkResultBody({ outcome, vector, assurance, onReviewed, onSelectRun }: {
  outcome: BulkBatchOutcome; vector: BulkVector | undefined; assurance: BulkAssurance | undefined; onReviewed: () => void; onSelectRun: (runId: string) => void;
}) {
  return <div aria-live="polite" data-queue-bulk-result={outcome.response.state}>
    {vector === undefined ? (
      <p className={cn(dsText.meta, "text-[color:var(--ds-danger)]")}>
        {outcome.response.state === "refused" ? outcome.response.message : ""}
      </p>
    ) : <BulkResultList outcome={outcome} vector={vector} onReviewed={onReviewed} onSelectRun={onSelectRun} />}

    {outcome.plan.unavailable.length > 0 && (
      <p className={cn(dsText.meta, "mt-[var(--ds-space-snug)] text-[color:var(--ds-fg-muted)]")}>
        {bulkUnavailableSentence(outcome.plan.unavailable.length, "past")}:{" "}
        <span className={dsText.nums}>{outcome.plan.unavailable.join(", ")}</span>
      </p>
    )}

    {vector !== undefined && assurance !== undefined && <BulkAssuranceNote assurance={assurance} label={outcome.plan.label} />}
  </div>;
}

function BulkNotice({ outcome, summary, onDismiss }: {
  outcome: BulkBatchOutcome; summary: ReturnType<typeof bulkSummary>; onDismiss: () => void;
}) {
  return summary.counts === undefined
    ? <FailureNotice sentence={summary.title} onDismiss={onDismiss} />
    : <Notice tone="warning" title={`${outcome.plan.label}: ${summary.counts}`} />;
}

export function BulkCommandFeedback({ bulkOutcome, reviewing: open, onReviewed, onSelectRun }: {
  bulkOutcome: BulkBatchOutcome | null; reviewing: boolean; onReviewed: () => void; onSelectRun: (runId: string) => void;
}) {
  const [dismissedBatch, setDismissedBatch] = useState<string | undefined>();
  const reviewing = open ? bulkOutcome : null;
  const vector = bulkOutcome?.response.state === "vector" ? bulkOutcome.response : undefined;
  const assurance = useMemo(
    () => vector === undefined ? undefined : bulkClosingAssurance(vector),
    [vector],
  );
  const summary = bulkOutcome === null ? undefined : bulkSummary(bulkOutcome);
  return <>
    {bulkOutcome !== null && summary !== undefined && bulkOutcome.commandId !== dismissedBatch
      && <BulkNotice outcome={bulkOutcome} summary={summary} onDismiss={() => setDismissedBatch(bulkOutcome.commandId)} />}
    <Dialog open={reviewing !== null} onOpenChange={next => { if (!next) onReviewed(); }}>
      {reviewing !== null && <DialogContent size="md" title={`${reviewing.plan.label} result`} description={summary?.counts}>
        <DialogBody>
          <BulkResultBody outcome={reviewing} vector={vector} assurance={assurance} onReviewed={onReviewed} onSelectRun={onSelectRun} />
        </DialogBody>
        <DialogFooter><Button variant="secondary" onClick={onReviewed}>Close</Button></DialogFooter>
      </DialogContent>}
    </Dialog>
  </>;
}

export function QuitDialog({ requested, canQuit, onDismiss, onQuit }: { requested: boolean; canQuit: boolean; onDismiss: () => void; onQuit: () => void }) {
  return <Dialog open={requested} onOpenChange={open => { if (!open) onDismiss(); }}><DialogContent size="sm" title="Quit Relay?" description={QUIT_EFFECT} onCloseAutoFocus={event => { event.preventDefault(); document.getElementById("dashboard-main-region")?.focus(); }}>
    <DialogFooter><Button variant="secondary" autoFocus onClick={onDismiss}>Keep working</Button><Button disabled={!canQuit} onClick={() => { onDismiss(); onQuit(); }}>Quit</Button></DialogFooter>
  </DialogContent></Dialog>;
}
