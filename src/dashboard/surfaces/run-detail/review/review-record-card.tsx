import { Fragment, useId, type FocusEventHandler } from "react";
import { Badge, BareButton, Checkbox, Field, Input, Select, Textarea } from "../../../ds/ui.js";
import { dsFocus, dsLayer, dsText } from "../../../ds/theme/tokens.js";
import { cn } from "../../../lib/class-names.js";
import { displayExtractedDate } from "../../../lib/date-format.js";
import { focusFirstProblem, useHeadingFocusOnSwap } from "./review-focus-model.js";
import { ReviewSourcePreview } from "./review-source-preview.js";
import { halfWidthFields, reviewFieldBlocks, reviewFieldGroups, reviewFieldPresentation, reviewPageChange, REVIEW_RELATIONSHIPS, type RecordReviewCard, type ReviewField, type ReviewRecordView } from "./review-record-model.js";

type ReviewCardFlags = Readonly<{ readOnly: boolean; settled?: boolean; disabled?: boolean; selectionDisabled?: boolean }>;

type EditField = (key: string, value: string) => void;

const controlLook = ({ problem }: ReviewField) => cn("bg-[var(--ds-control-bg)]", problem !== undefined && "border-ui-warning");

const booleanText = (item: ReviewField) => item.value === "true" ? "Yes" : item.value === "false" ? "No" : item.value || "—";
const readOnlyText = (item: ReviewField) => item.kind === "contact-address-mode"
  ? (item.value === "explicit" ? "Separate contact address" : item.value === "same-as-employee" ? "Use employee address" : "Unverified")
  : item.kind === "boolean" ? booleanText(item) : (item.kind === "date" ? displayExtractedDate(item.value) : item.value) || "—";

const pageChoice = (record: ReviewRecordView, item: ReviewField) => record.manualEntry && /^section[12]$/u.test(item.key);

const heldChoice = ({ record, selectionHeld }: RecordReviewCard, item: ReviewField) =>
  selectionHeld && (item.kind !== undefined && item.kind !== "date" || pageChoice(record, item));

function renderControl(item: ReviewField, record: ReviewRecordView, disabled: boolean | undefined, onEdit: EditField) {
  const { multiline } = reviewFieldPresentation(item);
  const className = controlLook(item);
  const selectClass = cn("bg-[var(--ds-control-bg)]! hover:bg-[var(--ds-picker-bg-hover)]!", item.problem !== undefined && "border-ui-warning!");
  if (pageChoice(record, item)) return <Select className={selectClass} disabled={disabled}
    aria-label={item.label} value={item.value} onChange={event => onEdit(item.key, event.target.value)}>
    {Array.from({ length: record.sourcePageCount ?? 1 }, (_, index) => <option key={index + 1} value={index + 1}>Page {index + 1}</option>)}
  </Select>;
  if (item.kind === "contact-address-mode") return <Select className={selectClass} disabled={disabled} aria-label={item.label} name={item.key} value={item.value} onChange={event => onEdit(item.key, event.target.value)}>
    <option value="" disabled>Select address mode</option>
    <option value="same-as-employee">Use employee address</option>
    <option value="explicit">Separate contact address</option>
  </Select>;
  if (item.kind === "relationship") return <Select className={selectClass} disabled={disabled} aria-label={item.label} value={item.value} onChange={event => onEdit(item.key, event.target.value)}>
    {!REVIEW_RELATIONSHIPS.includes(item.value) && <option value={item.value}>{item.value || "Unspecified"}</option>}
    {REVIEW_RELATIONSHIPS.map(value => <option key={value} value={value}>{value}</option>)}
  </Select>;
  if (multiline) return <Textarea className={className} disabled={disabled}
    aria-label={item.label} name={item.key} rows={2} value={item.value} onChange={event => onEdit(item.key, event.target.value)} />;
  return <Input className={className} disabled={disabled} aria-label={item.label} name={item.key} spellCheck={item.key === "employeeId" ? false : undefined} type="text"
    placeholder={item.kind === "date" ? "MM/DD/YYYY" : undefined}
    value={item.kind === "date" ? displayExtractedDate(item.value) : item.value} onChange={event => onEdit(item.key, event.target.value)} />;
}

const problemText = ({ problem }: ReviewField) => problem === undefined ? undefined : <span className="text-caption text-ui-warning">{problem}</span>;

function fieldLabel(item: ReviewField, original: RecordReviewCard["original"]) {
  const prior = original?.fields.find(field => field.key === item.key);
  return <span className="inline-flex flex-wrap items-center gap-x-2">{item.label}
    {prior && prior.value !== item.value && <span className="text-caption font-normal text-ui-info">Edited</span>}
  </span>;
}

function renderField(item: ReviewField, card: RecordReviewCard, flags: ReviewCardFlags, onEdit: EditField) {
  const { record, original } = card;
  const { readOnly, disabled } = flags;
  const fixed = readOnly || item.readOnly;
  const label = fixed ? item.label : fieldLabel(item, original);
  if (fixed || (disabled && heldChoice(card, item))) return <dl className="m-0 min-w-0">
    <dt className={fixed ? "text-caption text-ui-muted" : "ds-field-label ds-text-meta font-medium text-ui-secondary"}>{label}</dt>
    <dd className={cn("m-0 whitespace-pre-wrap break-words",
      fixed ? "mt-1 text-body" : "ds-text-ui mt-[var(--ds-space-tight)] flex min-h-[var(--ds-h-md)] items-center pl-[11px]")}>{readOnlyText(item)}</dd>
    {item.problem !== undefined && <dd className="m-0 mt-1">{problemText(item)}</dd>}
  </dl>;
  if (item.kind === "boolean") return <Checkbox disabled={disabled} label={item.label} description={problemText(item)}
    checked={item.value === "true" ? true : item.value === "false" ? false : "indeterminate"} onCheckedChange={value => onEdit(item.key, String(value === true))} />;
  return <Field description={problemText(item) ?? item.description} label={label}>
    {renderControl(item, record, disabled, onEdit)}
  </Field>;
}

function renderGroup(group: ReturnType<typeof reviewFieldGroups>[number], card: RecordReviewCard, flags: ReviewCardFlags, onEdit: EditField) {
  const half = halfWidthFields(group.fields);
  const view = (item: ReviewField) => <div key={item.key} data-review-problem={item.problem} tabIndex={item.problem === undefined ? undefined : -1}
    className={cn("min-w-0 rounded-sm", !half.has(item.key) && "col-span-full", dsFocus)}>{renderField(item, card, flags, onEdit)}</div>;
  return <section>
    <h4 className="mb-2 mt-0 text-body font-medium">{group.title}</h4>
    <div role="group" aria-label={group.title} className="grid grid-cols-1 gap-x-2 gap-y-3 @min-[16rem]/record:grid-cols-2">
      {reviewFieldBlocks(group.fields).map(block => block[0].kind === "boolean"
        ? <div key={block[0].key} className="col-span-full flex flex-wrap items-center gap-x-4 gap-y-2 py-1">{block.map(view)}</div>
        : view(block[0]))}
    </div>
  </section>;
}

function RecordCaption({ position, selected, selectionHeld, selectionId }: { position: number; selected: boolean; selectionHeld?: boolean; selectionId: string }) {
  return <p className="m-0 whitespace-nowrap text-caption text-ui-muted">Record {position}{selectionHeld && <> · <span id={selectionId}>{selected ? "Selected" : "Not selected"}</span></>}</p>;
}

function RecordNotes({ card, position, readOnly, selectionId }: { card: RecordReviewCard; position: number; readOnly: boolean; selectionId: string }) {
  const { record, approvalError, selectionHeld } = card;
  const problems = record.fields.filter(field => field.problem !== undefined).length;
  return <div className="px-[var(--ds-dialog-pad)] pb-3">
    <RecordCaption position={position} selected={record.selected} selectionHeld={selectionHeld} selectionId={selectionId} />
    {record.unconfirmed !== undefined && <p role="status" className="m-0 text-caption text-ui-warning">Identity not confirmed: {record.unconfirmed}</p>}
    {record.warnings.length > 0 && <div role="status">{record.warnings.map(warning => <p key={warning} className="m-0 text-caption text-ui-warning">{warning}</p>)}</div>}
    {!readOnly && record.selected && approvalError !== undefined && <p role="status" className="m-0 text-caption text-ui-warning">{approvalError}</p>}
    {problems > 0 && <p role="status" className="m-0 text-caption text-ui-warning">
      <BareButton type="button" className={cn("underline underline-offset-2", dsFocus)} onClick={event => focusFirstProblem(event.currentTarget.closest<HTMLElement>("[data-review-record-id]"))}>
        {problems === 1 ? "1 field to check" : `${problems} fields to check`}
      </BareButton>
    </p>}
  </div>;
}

function RecordSelection({ card, position, flags, onChange }: {
  card: RecordReviewCard; position: number; flags: ReviewCardFlags; onChange?: (record: ReviewRecordView) => void;
}) {
  const content = useHeadingFocusOnSwap();
  const selectionId = useId();
  const { record, name, disposition, selectionHeld } = card;
  const { readOnly, settled, disabled, selectionDisabled } = flags;
  const heading = <span data-ocr-review-heading aria-describedby={selectionHeld ? selectionId : undefined}
    {...(settled || selectionHeld ? { role: "heading", "aria-level": 3, tabIndex: 0 } : { tabIndex: -1 })}
    className={cn("inline-block min-w-0 break-words rounded-sm text-body font-medium", !record.selected && !readOnly && "text-ui-muted", dsFocus)}>{name}</span>;
  return <>
    <div role="group" aria-label="Record selection" className={cn("sticky top-0 flex min-h-11 items-start gap-2 bg-[var(--ds-dialog-bg)] px-[var(--ds-dialog-pad)] py-3", dsLayer.sticky)}>
      <div key={selectionHeld ? 1 : 0} ref={content} className="min-w-0 flex-1">{selectionHeld
        ? <div className="ds-checkbox-copy flex min-w-0 flex-col pl-[calc(1rem+var(--ds-space-base))]"><span className={cn("ds-checkbox-label", dsText.ui)}>{heading}</span></div>
        : <Checkbox checked={record.selected} disabled={disabled || selectionDisabled || readOnly || record.unknown}
          label={<><span className="sr-only">Include </span>{heading}</>}
          onCheckedChange={selected => onChange?.({ ...record, selected: selected === true })} />}</div>
      {disposition && <Badge tone={disposition.tone}>{disposition.label}</Badge>}
    </div>
    <RecordNotes card={card} position={position} readOnly={readOnly} selectionId={selectionId} />
  </>;
}

export function ReviewRecordCard({ runId, subject, card, position, flags, onChange, onEdit, onFocus, onFullscreen }: {
  runId: string; subject: string; card: RecordReviewCard; position: number; flags: ReviewCardFlags;
  onChange?: (record: ReviewRecordView) => void; onEdit: EditField; onFocus: FocusEventHandler<HTMLElement>; onFullscreen: () => void;
}) {
  const { record, pages } = card;
  const { readOnly, settled } = flags;
  return <section aria-label={`Record ${position}`} data-review-record-id={record.id} data-settled={settled || undefined}
    onFocusCapture={onFocus} className="grid min-w-0 grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
    <ReviewSourcePreview key={JSON.stringify([runId, pages.map(page => page.identity ?? page.imageUrl)])} recordId={`${runId}:${record.id}`} subject={subject} pages={pages} recordPage={record.page}
      onPageChange={reviewPageChange(record, readOnly, onChange)} onFullscreenChange={onFullscreen} />
    <div data-review-fields className="@container/record min-w-0 border-l border-ui-stroke">
      <RecordSelection card={card} position={position} flags={flags} onChange={onChange} />
      <div className="space-y-6 px-[var(--ds-dialog-pad)] pb-6 pt-1">
        {reviewFieldGroups(record).map(group => <Fragment key={group.fields[0].key}>{renderGroup(group, card, flags, onEdit)}</Fragment>)}
      </div>
    </div>
  </section>;
}
