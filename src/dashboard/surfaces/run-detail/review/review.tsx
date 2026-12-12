import { useMemo, type KeyboardEvent } from "react";
import type { DelegatedRecordRef } from "../../../../models/workflow/delegated-record.js";
import { useDashboardClient, useDashboardCommandBinding } from "../../../state/client-context.js";
import { useOcrReviewEditor } from "../../../state/review-wiring-adapter.js";
import type { LogSelection } from "../logs/log-selection-model.js";
import { Badge, Button, dsFocus, Notice, FailureNotice } from "../../../ds/ui.js";
import { LogSkeleton } from "../../shared/loading/loading.js";
import { cn } from "../../../lib/utils.js";
import { useProgressiveCount } from "./review-progressive.js";
import { ocrReviewCards } from "./review-model.js";
import { approvalSummary, reviewActions, type OcrEditor } from "./review-approval-model.js";
import { useReviewFocus } from "./review-focus-model.js";
import { ReviewRecordCard } from "./review-record-card.js";
import { ReviewSourcePreview } from "./review-source-preview.js";
import { reviewPageChange, type RecordReviewActions, type RecordReviewCard, type RecordReviewProps } from "./review-record-model.js";

const NO_ACTIONS: RecordReviewActions = {};

function ReviewNotices({ resource }: { resource: OcrEditor }) {
  const recover = resource.check ?? resource.reload;
  return <>
    {resource.state === "failed" ? <FailureNotice sentence={`Review unavailable: ${resource.error}`} /> : resource.state === "loading" ? <Badge tone="neutral">Refreshing</Badge> : undefined}
    {resource.feedback && <Notice tone="warning" title={resource.feedback} />}
    {resource.feedback && recover && <Button variant="secondary" className="self-start" onClick={recover}>{resource.check ? "Check result" : "Discard local changes"}</Button>}
  </>;
}

export function RunReview({ selection, focus }: { selection: LogSelection; focus?: DelegatedRecordRef }) {
  const client = useDashboardClient();
  const binding = useDashboardCommandBinding();
  const resource = useOcrReviewEditor(client, selection, binding);
  const cards = useMemo(() => resource.page?.ocr === undefined ? undefined : ocrReviewCards(resource.page, (runId, revision, page) => client.ocrSourcePageUrl(runId, revision, page), resource.drafts, resource.includes), [resource.page, client, resource.drafts, resource.includes]);
  const missing = focus !== undefined && cards !== undefined
    && (focus.runId !== selection.row.runId || !cards.some(card => card.record.id === focus.recordId));
  if (resource.page !== undefined && resource.page.ocr === undefined) return <FailureNotice sentence="Review unavailable: OCR review authority is unavailable." />;
  if (missing) return <FailureNotice sentence="Record unavailable: not part of this review." />;
  if (cards === undefined) return resource.state === "failed" ? <FailureNotice sentence={`Review unavailable: ${resource.error}`} /> : <LogSkeleton />;
  const { discarded } = resource;
  return <>
    <ReviewNotices resource={resource} />
    <RecordReview runId={selection.row.runId} subject={selection.row.title} readOnly={resource.readOnly || discarded} discarded={discarded}
      cards={cards.map(card => ({ ...card, disposition: resource.readOnly ? card.disposition : discarded ? { label: "Discarded", tone: "neutral" } : undefined }))}
      disabled={resource.disabled} actionsDisabled={resource.actionsDisabled} focusId={focus?.recordId}
      approval={approvalSummary(resource.page?.ocr, resource.includes)} actions={reviewActions(resource, cards, resource.page?.ocr)} />
  </>;
}

const editableTarget = (event: KeyboardEvent<HTMLElement>): boolean => event.target instanceof HTMLElement
  && Boolean(event.target.closest('input, textarea, select, [contenteditable="true"]') || event.currentTarget.contains(event.target.closest('[role="dialog"]')));
const isUndoKey = (event: KeyboardEvent<HTMLElement>): boolean => !(event.defaultPrevented || event.repeat || event.altKey || event.shiftKey)
  && (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "z";

function ReviewFooter({ approval, blocked, disabled, actionsDisabled, actions, refocus }: {
  approval: RecordReviewProps["approval"]; blocked: readonly RecordReviewCard[]; disabled?: boolean; actionsDisabled?: boolean; actions: RecordReviewActions; refocus: () => void;
}) {
  const { selectedCount: count, error } = approval;
  const { onApprove, onDiscard } = actions;
  return <footer className="flex shrink-0 flex-wrap items-center gap-3 border-t border-ui-stroke bg-ui-table px-3 py-3">
    {onApprove && <div className="min-w-0 flex-1 text-caption"><span className="text-ui-muted">{count} selected for approval</span>{error && <p role="status" className="m-0 mt-1 text-ui-warning">{error}</p>}{blocked.length > 0 && <ul aria-label="Blocking records" className="m-0 mt-1 list-none space-y-0.5 p-0 text-ui-warning">{blocked.map(({ record, name }) => <li key={record.id}>Page {record.page} · {name}: {record.blockers?.join("; ")}</li>)}</ul>}</div>}
    <div className="ml-auto flex flex-wrap items-center gap-2">
      {onDiscard && <Button disabled={disabled || actionsDisabled} onClick={() => { onDiscard(); refocus(); }}>Discard</Button>}
      {onApprove && <Button variant="primary" disabled={actionsDisabled || disabled || count === 0 || Boolean(error)} onClick={() => { onApprove(); refocus(); }}>Approve records</Button>}
    </div>
  </footer>;
}

export function RecordReview({ runId, subject, cards, readOnly, discarded, approval, disabled, actionsDisabled, focusId, actions = NO_ACTIONS }: RecordReviewProps) {
  const { onEditField, onCommit, onChange, onApprove, onDiscard, onRestore } = actions;
  const records = cards.map(card => card.record);
  const shown = useProgressiveCount(cards.length, focusId === undefined ? 0 : records.findIndex(record => record.id === focusId));
  const focus = useReviewFocus({ runId, cards, requestedFocus: focusId });
  const { fullscreen } = focus;
  const restore = discarded && !disabled && !actionsDisabled ? onRestore : undefined;
  const flags = { readOnly, settled: readOnly && !discarded, disabled, selectionDisabled: actionsDisabled };
  return <section aria-label="OCR records" onBlurCapture={event => {
    if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) onCommit?.();
  }} onKeyDown={event => {
    if (restore === undefined || !isUndoKey(event) || editableTarget(event)) return;
    event.preventDefault();
    restore();
    focus.refocus();
  }} className="flex min-h-0 min-w-0 flex-1 flex-col text-ui-primary">
    {fullscreen && <ReviewSourcePreview key={`full:${fullscreen.record.id}`} recordId={`${runId}:${fullscreen.record.id}`} subject={subject} pages={fullscreen.pages} recordPage={fullscreen.record.page} fullscreen onFullscreenChange={focus.exitFullscreen}
      onPageChange={reviewPageChange(fullscreen.record, readOnly, onChange)} />}
    <div ref={focus.body} aria-label="Record review cards" tabIndex={0} className={cn("min-h-0 min-w-0 flex-1 space-y-3 overflow-y-auto p-3", dsFocus, fullscreen && "hidden")}>
      {records.length === 0 ? <div role="status" className="flex h-full items-center justify-center text-body text-ui-muted">No records extracted</div> : cards.slice(0, shown).map(card => <ReviewRecordCard key={card.record.id} runId={runId} subject={subject} card={card} flags={flags}
        onFocus={() => focus.trackFocus(card.record.id)} onFullscreen={() => focus.enterFullscreen(card.record.id)} onEditField={(key, value) => onEditField?.(card.record.id, key, value)} onChange={onChange} />)}
    </div>
    {(onApprove || onDiscard) && !discarded && !fullscreen && <ReviewFooter approval={approval} blocked={cards.filter(card => card.record.selected && (card.record.blockers?.length ?? 0) > 0)} disabled={disabled} actionsDisabled={actionsDisabled} actions={actions} refocus={focus.refocus} />}
  </section>;
}
