import { Fragment, useId } from "react";
import { Badge, Checkbox, Field, Input, Panel, PanelBody, Select, Textarea } from "../../../ds/ui.js";
import { dsFocus, dsText } from "../../../ds/theme/tokens.js";
import { cn } from "../../../lib/class-names.js";
import { displayExtractedDate } from "../../../lib/date-format.js";
import { useHeadingFocusOnSwap } from "./review-focus-model.js";
import { ReviewSourcePreview } from "./review-source-preview.js";
import { reviewFieldBlocks, reviewFieldGroups, reviewFieldPresentation, reviewPageChange, REVIEW_RELATIONSHIPS, type RecordReviewCard, type ReviewField, type ReviewRecordView } from "./review-record-model.js";

type ReviewCardFlags = Readonly<{ readOnly: boolean; settled?: boolean; disabled?: boolean; selectionDisabled?: boolean }>;

type EditField = (key: string, value: string) => void;

const booleanText = (item: ReviewField) => item.value === "true" ? "Yes" : item.value === "false" ? "No" : item.value || "—";
const readOnlyText = (item: ReviewField) => item.kind === "contact-address-mode"
  ? (item.value === "explicit" ? "Separate contact address" : item.value === "same-as-employee" ? "Use employee address" : "Unverified")
  : item.kind === "boolean" ? booleanText(item) : (item.kind === "date" ? displayExtractedDate(item.value) : item.value) || "—";

function renderControl(item: ReviewField, record: ReviewRecordView, disabled: boolean | undefined, onEdit: EditField) {
  const { multiline } = reviewFieldPresentation(item);
  if (record.manualEntry && /^section[12]$/u.test(item.key)) return <Select disabled={disabled} aria-label={item.label} value={item.value} onChange={event => onEdit(item.key, event.target.value)}>
    {Array.from({ length: record.sourcePageCount ?? 1 }, (_, index) => <option key={index + 1} value={index + 1}>Page {index + 1}</option>)}
  </Select>;
  if (item.kind === "contact-address-mode") return <Select disabled={disabled} aria-label={item.label} name={item.key} value={item.value} onChange={event => onEdit(item.key, event.target.value)}>
    <option value="" disabled>Select address mode</option>
    <option value="same-as-employee">Use employee address</option>
    <option value="explicit">Separate contact address</option>
  </Select>;
  if (item.kind === "relationship") return <Select disabled={disabled} aria-label={item.label} value={item.value} onChange={event => onEdit(item.key, event.target.value)}>
    {!REVIEW_RELATIONSHIPS.includes(item.value) && <option value={item.value}>{item.value || "Unspecified"}</option>}
    {REVIEW_RELATIONSHIPS.map(value => <option key={value} value={value}>{value}</option>)}
  </Select>;
  if (multiline) return <Textarea disabled={disabled} aria-label={item.label} name={item.key} rows={2} value={item.value} onChange={event => onEdit(item.key, event.target.value)} />;
  return <Input disabled={disabled} aria-label={item.label} name={item.key} spellCheck={item.key === "employeeId" ? false : undefined} type="text"
    placeholder={item.kind === "date" ? "MM/DD/YYYY" : undefined}
    value={item.kind === "date" ? displayExtractedDate(item.value) : item.value} onChange={event => onEdit(item.key, event.target.value)} />;
}

function renderField(item: ReviewField, card: RecordReviewCard, flags: ReviewCardFlags, onEdit: EditField) {
  const { record, original } = card;
  const { readOnly, disabled } = flags;
  const { wide } = reviewFieldPresentation(item);
  if (readOnly || item.readOnly) return <dl className={cn("m-0 min-w-0", wide && "col-span-full")}><dt className="text-caption text-ui-muted">{item.label}</dt><dd className="m-0 mt-1 whitespace-pre-wrap break-words text-body">{readOnlyText(item)}</dd></dl>;
  if (item.kind === "boolean") return <Checkbox disabled={disabled} label={item.label}
    checked={item.value === "true" ? true : item.value === "false" ? false : "indeterminate"} onCheckedChange={value => onEdit(item.key, String(value === true))} />;
  const prior = original?.fields.find(field => field.key === item.key);
  const changed = prior !== undefined && prior.value !== item.value;
  return <Field className={wide ? "col-span-full" : undefined} description={item.description}
    label={<span className="inline-flex flex-wrap items-center gap-x-2">{item.label}
      {changed && original && <span className="text-caption font-normal text-ui-info">Edited</span>}
    </span>}>
    {renderControl(item, record, disabled, onEdit)}
  </Field>;
}

function renderGroup(group: ReturnType<typeof reviewFieldGroups>[number], card: RecordReviewCard, flags: ReviewCardFlags, onEdit: EditField) {
  const view = (item: ReviewField) => <Fragment key={item.key}>{renderField(item, card, flags, onEdit)}</Fragment>;
  return <section>
    <h4 className="mb-2 mt-0 text-body font-medium">{group.title}</h4>
    <Panel variant="card" role="group" aria-label={group.title}><PanelBody variant="card" className="p-3"><div className="grid grid-cols-1 gap-2 @min-[16rem]/record:grid-cols-2">
      {reviewFieldBlocks(group.fields).map(block => block[0].kind === "boolean"
        ? <div key={block[0].key} className="col-span-full flex flex-wrap items-center gap-x-4 gap-y-2 py-1">{block.map(view)}</div>
        : view(block[0]))}
    </div></PanelBody></Panel>
  </section>;
}

function RecordCaption({ position, selected, selectionHeld, selectionId }: { position: number; selected: boolean; selectionHeld?: boolean; selectionId: string }) {
  return <p className="m-0 text-caption text-ui-muted">Record {position}{selectionHeld && <> · <span id={selectionId}>{selected ? "Selected" : "Not selected"}</span></>}</p>;
}

function RecordSelection({ card, position, flags, onChange }: {
  card: RecordReviewCard; position: number; flags: ReviewCardFlags; onChange?: (record: ReviewRecordView) => void;
}) {
  const content = useHeadingFocusOnSwap();
  const selectionId = useId();
  const { record, name, disposition, approvalError, selectionHeld } = card;
  const { readOnly, settled, disabled, selectionDisabled } = flags;
  const heading = <span data-ocr-review-heading aria-describedby={selectionHeld ? selectionId : undefined} {...(settled ? { role: "heading", "aria-level": 3, tabIndex: 0 } : { tabIndex: -1 })}
    className={cn("inline-block min-w-0 break-words rounded-sm text-body font-medium", dsFocus)}>{name}</span>;
  return <Panel variant="card" role="group" aria-label="Record selection">
    <PanelBody variant="card" className="space-y-2 p-3">
      <RecordCaption position={position} selected={record.selected} selectionHeld={selectionHeld} selectionId={selectionId} />
      <div className="flex flex-wrap items-center gap-2">
        <div key={selectionHeld ? 1 : 0} ref={content} className="min-w-0 flex-1">{selectionHeld
          ? <div className="ds-checkbox-copy flex min-w-0 flex-col pl-[calc(1rem+var(--ds-space-base))]"><span className={cn("ds-checkbox-label", dsText.ui)}>{heading}</span></div>
          : <Checkbox checked={record.selected} disabled={disabled || selectionDisabled || readOnly || record.unknown}
            label={<><span className="sr-only">Include </span>{heading}</>}
            onCheckedChange={selected => onChange?.({ ...record, selected: selected === true })} />}</div>
        {record.unconfirmed !== undefined && <span className="text-caption text-ui-secondary">Unconfirmed</span>}
        {disposition && <Badge tone={disposition.tone}>{disposition.label}</Badge>}
      </div>
      {record.unconfirmed !== undefined && <p role="status" className="m-0 text-caption text-ui-warning">Identity not confirmed: {record.unconfirmed}</p>}
      {record.warnings.length > 0 && <div role="status">{record.warnings.map(warning => <p key={warning} className="m-0 text-caption text-ui-warning">{warning}</p>)}</div>}
      {!readOnly && record.selected && approvalError !== undefined && <p role="status" className="m-0 text-caption text-ui-warning">{approvalError}</p>}
    </PanelBody>
  </Panel>;
}

export function ReviewRecordCard({ runId, subject, card, position, flags, onChange, onEdit, onFocus, onFullscreen }: {
  runId: string; subject: string; card: RecordReviewCard; position: number; flags: ReviewCardFlags;
  onChange?: (record: ReviewRecordView) => void; onEdit: EditField; onFocus: () => void; onFullscreen: () => void;
}) {
  const { record, pages } = card;
  const { readOnly, settled } = flags;
  return <section aria-label={`Record ${position}`} data-review-record-id={record.id} data-settled={settled || undefined}
    onFocusCapture={onFocus} className="grid min-w-0 grid-cols-[minmax(0,3fr)_minmax(0,2fr)] overflow-hidden rounded-lg border border-ui-stroke bg-ui-panel">
    <ReviewSourcePreview key={JSON.stringify([runId, pages.map(page => page.identity ?? page.imageUrl)])} recordId={`${runId}:${record.id}`} subject={subject} pages={pages} recordPage={record.page}
      onPageChange={reviewPageChange(record, readOnly, onChange)} onFullscreenChange={onFullscreen} />
    <div data-review-fields className="@container/record min-w-0 space-y-3 bg-ui-table p-3">
      <RecordSelection card={card} position={position} flags={flags} onChange={onChange} />
      {reviewFieldGroups(record).map(group => <Fragment key={group.fields[0].key}>{renderGroup(group, card, flags, onEdit)}</Fragment>)}
    </div>
  </section>;
}
