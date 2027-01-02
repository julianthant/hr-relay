import { FileText } from "lucide-react";
import { useMemo, type KeyboardEvent, type MouseEvent } from "react";
import type { DelegatedRecordRef } from "../../../../models/workflow/delegated-record.js";
import { useDashboardClient, useDashboardCommandBinding } from "../../../state/client-context-model.js";
import { useOcrReviewEditor } from "../../../state/review-wiring-adapter.js";
import type { LogSelection } from "../logs/log-selection-model.js";
import { Badge, BareButton, Button, EmptyState, FailureNotice } from "../../../ds/ui.js";
import { dsFocus } from "../../../ds/theme/tokens.js";
import { LogSkeleton } from "../../shared/loading/loading.js";
import { cn } from "../../../lib/class-names.js";
import { useProgressiveCount } from "./review-progressive.js";
import { ocrReviewCards } from "./review-model.js";
import { approvalSummary, reviewActions, reviewMessage, reviewStatus, type OcrEditor } from "./review-approval-model.js";
import { refocusRecord, useReviewFocus } from "./review-focus-model.js";
import { ReviewRecordCard } from "./review-record-card.js";
import { ReviewSourcePreview } from "./review-source-preview.js";
import { reviewPageChange, type RecordReviewActions, type RecordReviewCard, type RecordReviewProps } from "./review-record-model.js";

function ReviewUnavailable() {
  return <FailureNotice empty sentence="Reload the page to review records" />;
}

function ReviewReadFailed({ refusal, onReread }: { refusal?: string; onReread: () => void }) {
  if (refusal !== undefined) return <FailureNotice empty sentence={refusal} />;
  return <FailureNotice empty sentence="Could not load review" action={{ label: "Retry", onClick: event => {
    event.currentTarget.closest<HTMLElement>('[role="dialog"]')?.focus();
    onReread();
  } }} />;
}

export function ReviewNotice({ feedback, check, reload, repairRecordId, state, reread }: Partial<Pick<OcrEditor,
  "feedback" | "check" | "reload" | "repairRecordId" | "state" | "reread">>) {
  const failed = state === "failed";
  const recover = check ?? reload ?? (failed ? reread : undefined);
  const status = reviewStatus(state, reload);
  const message = reviewMessage(feedback, failed && !status);
  const label = check ? "Check result" : reload ? "Discard changes" : "Retry";
  const badge = status && <Badge role="status" tone="neutral" className="absolute right-14 top-4">{status}</Badge>;
  if (!message) return badge;
  if (message === "Pending") return <>{badge}<span role="status" className="sr-only">Pending</span></>;
  return <>{badge}<div data-review-notice="" className={cn("absolute left-6 top-9 -translate-y-1/2 md:left-60",
    status ? "right-40" : "right-16")}>
      <FailureNotice form="row" className="max-md:px-2 max-md:py-1 [&_span]:block [&_span]:max-h-10 [&_span]:overflow-y-auto"
        sentence={message}
        {...(recover && { action: { label, onClick: event => {
          const region = event.currentTarget.closest<HTMLElement>("[data-notice]")?.parentElement?.parentElement ?? null;
          if (repairRecordId === undefined) {
            region?.querySelector<HTMLElement>('[aria-label="Exit full screen"], [aria-label="Record review cards"]')?.focus({ preventScroll: true });
          }
          recover();
          if (repairRecordId !== undefined) refocusRecord(region, repairRecordId, event.currentTarget);
        } } })} />
  </div></>;
}

export function RunReview({ selection, focus }: { selection: LogSelection; focus?: DelegatedRecordRef }) {
  const client = useDashboardClient();
  const binding = useDashboardCommandBinding();
  const resource = useOcrReviewEditor(client, selection, binding);
  const cards = useMemo(() => resource.page?.ocr === undefined ? undefined : ocrReviewCards(resource.page, (runId, revision, page) => client.ocrSourcePageUrl(runId, revision, page), resource.drafts, resource.includes), [resource.page, client, resource.drafts, resource.includes]);
  const missing = focus !== undefined && cards !== undefined
    && (focus.runId !== selection.row.runId || !cards.some(card => card.record.id === focus.recordId));
  if (resource.page !== undefined && resource.page.ocr === undefined) return <ReviewUnavailable />;
  if (missing) return <FailureNotice empty sentence="Record unavailable in this review" />;
  if (cards === undefined) return resource.state === "failed" ? <ReviewReadFailed refusal={resource.refusal} onReread={resource.reread} /> : <LogSkeleton />;
  const { discarded } = resource;
  const approval = approvalSummary(resource.page?.ocr, resource.includes);
  const readOnly = resource.readOnly || discarded;
  return <>
    <ReviewNotice {...resource} />
    <RecordReview runId={selection.row.runId} subject={selection.row.title} readOnly={readOnly} discarded={discarded}
      cards={cards.map(card => ({ ...card, selectionHeld: Boolean(resource.check || resource.repairRecordId), approvalError: approval.contactBlockers.get(card.record.id),
        disposition: resource.readOnly ? card.disposition : discarded ? { label: "Discarded", tone: "neutral" } : undefined }))}
      disabled={resource.disabled} actionsDisabled={resource.actionsDisabled} focusId={focus?.recordId}
      approval={approval} actions={reviewActions(resource, cards, resource.page?.ocr)} />
  </>;
}

const editableTarget = (event: KeyboardEvent<HTMLElement>): boolean => event.target instanceof HTMLElement
  && Boolean(event.target.closest('input, textarea, select, [contenteditable="true"]') || event.currentTarget.contains(event.target.closest('[role="dialog"]')));
const isUndoKey = (event: KeyboardEvent<HTMLElement>): boolean => !(event.defaultPrevented || event.repeat || event.altKey || event.shiftKey)
  && (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "z";

function ReviewFooter({ cards, approval, disabled, actions, refocus, openProblem, trackFocus }: {
  cards: readonly RecordReviewCard[]; approval: RecordReviewProps["approval"]; disabled: boolean;
  trackFocus: (id: string, target: HTMLElement) => void;
  actions: Pick<RecordReviewActions, "onApprove" | "onDiscard">; refocus: (trigger: HTMLButtonElement) => void; openProblem: (id: string) => void;
}) {
  const { onApprove, onDiscard } = actions;
  if (!onApprove && !onDiscard) return null;
  const { selectedCount: count, error } = approval;
  const blocked = cards.flatMap(({ record, approvalError }, index) => {
    const needsReview = Boolean(record.blockers?.length) || approvalError !== undefined;
    return record.selected && needsReview ? [{ id: record.id, row: index + 1 }] : [];
  });
  const settle = (act: () => void) => (event: MouseEvent<HTMLButtonElement>) => {
    act();
    refocus(event.currentTarget);
  };
  return <footer data-slot="dialog-footer" className="flex shrink-0 items-center gap-3 border-t border-ui-stroke bg-[var(--ds-dialog-bg)] px-[var(--ds-dialog-pad)] py-3">
    {onApprove && <div className="min-w-0 flex-1 text-caption">
      <span className="text-ui-muted">{count} selected for approval</span>
      {error && blocked.length === 0 && <p role="status" className="m-0 mt-1 text-ui-warning">{error}</p>}
      {blocked.length > 0 && <ul aria-label="Blocking records" className="m-0 mt-1 flex max-h-20 list-none flex-wrap gap-x-4 gap-y-1 overflow-y-auto p-0 text-ui-warning">
        {blocked.map(({ id, row }) => <li key={id}>
          <BareButton type="button" className={cn("underline underline-offset-2", dsFocus)}
            onFocus={event => trackFocus(id, event.currentTarget)} onClick={() => openProblem(id)}>Record {row} needs review</BareButton>
        </li>)}
      </ul>}
    </div>}
    <div className="ml-auto flex shrink-0 items-center gap-[var(--ds-dialog-footer-gap)]">
      {onDiscard && <Button disabled={disabled} onClick={settle(onDiscard)}>Discard</Button>}
      {onApprove && <Button variant="primary" disabled={disabled || count === 0 || Boolean(error)} onClick={settle(onApprove)}>Approve records</Button>}
    </div>
  </footer>;
}

function focusStaysInReview(review: HTMLElement, target: EventTarget | null): boolean {
  if (!(target instanceof Node)) return false;
  if (review.contains(target)) return true;
  const listId = target instanceof Element
    ? target.closest('[data-slot="select-content"]')?.querySelector('[role="listbox"]')?.id : undefined;
  return Boolean(listId && Array.from(review.querySelectorAll('[aria-haspopup="listbox"][aria-controls]'))
    .some(trigger => trigger.getAttribute("aria-controls") === listId));
}

export function RecordReview({ runId, subject, cards, readOnly, discarded, approval, disabled, actionsDisabled, focusId, actions = {} }: RecordReviewProps) {
  const { onEditField, onCommit, onChange, onRestore } = actions;
  const records = cards.map(card => card.record);
  const shown = useProgressiveCount(cards.length, focusId === undefined ? 0 : records.findIndex(record => record.id === focusId));
  const focus = useReviewFocus(runId, cards, focusId, discarded);
  const { fullscreen } = focus;
  const restore = discarded && !disabled && !actionsDisabled ? onRestore : undefined;
  const flags = { readOnly, settled: readOnly && !discarded, disabled, selectionDisabled: actionsDisabled };
  return <section aria-label="OCR records" onBlurCapture={event => {
    focus.trackBlur(event.target, event.relatedTarget);
    if (!focusStaysInReview(event.currentTarget, event.relatedTarget)) onCommit?.();
  }} onKeyDown={event => {
    if (restore === undefined || !isUndoKey(event) || editableTarget(event)) return;
    event.preventDefault();
    restore();
    focus.refocus(event.target);
  }} className="-mx-[var(--ds-dialog-pad)] -mb-[var(--ds-dialog-body-pb)] -mt-[var(--ds-dialog-body-pt)] flex min-h-0 min-w-0 flex-1 flex-col text-ui-primary">
    {fullscreen && <ReviewSourcePreview key={`full:${fullscreen.record.id}`} ref={focus.fullscreenRef} recordId={`${runId}:${fullscreen.record.id}`}
      subject={subject} pages={fullscreen.pages} recordPage={fullscreen.record.page}
      fullscreen onFullscreenChange={() => focus.setFullscreen(undefined)}
      onPageChange={reviewPageChange(fullscreen.record, readOnly, onChange)} />}
    <div ref={focus.body} aria-label="Record review cards" tabIndex={0} className={cn("relative min-h-0 min-w-0 flex-1 scroll-pb-4 scroll-pt-24 divide-y divide-ui-stroke overflow-y-auto [container-type:size]", dsFocus, "-outline-offset-2", fullscreen && "hidden")}>
      {records.length === 0
        ? <div role="status" className="h-full"><EmptyState className="h-full" icon={<FileText aria-hidden />} title="No records extracted" /></div>
        : cards.slice(0, shown).map((card, index) => <ReviewRecordCard key={card.record.id} runId={runId} subject={subject} card={card} position={index + 1} flags={flags}
          onFocus={event => focus.trackFocus(card.record.id, event.target)} onFullscreen={() => focus.setFullscreen(card.record.id)}
          onEdit={(key, value) => onEditField?.(card.record.id, key, value)} onChange={onChange} />)}
    </div>
    {!discarded && !fullscreen && <ReviewFooter cards={cards} approval={approval} disabled={Boolean(disabled || actionsDisabled)}
      actions={actions} refocus={focus.refocus} openProblem={focus.openProblem} trackFocus={focus.trackFocus} />}
  </section>;
}
