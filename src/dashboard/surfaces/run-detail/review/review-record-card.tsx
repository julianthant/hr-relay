import { Badge, Checkbox, Field, Input, Panel, PanelBody, Select, Textarea, dsFocus } from "../../../ds/ui.js";
import { cn } from "../../../lib/utils.js";
import { displayExtractedDate } from "../../../lib/date-format.js";
import { ReviewSourcePreview } from "./review-source-preview.js";
import { reviewFieldBlocks, reviewFieldGroups, reviewFieldPresentation, reviewPageChange, REVIEW_RELATIONSHIPS, type RecordReviewCard, type ReviewField, type ReviewRecordView } from "./review-record-model.js";

type ReviewCardFlags = Readonly<{ readOnly: boolean; settled?: boolean; disabled?: boolean; selectionDisabled?: boolean }>;

type EditField = (key: string, value: string) => void;

const booleanText = (item: ReviewField) => item.value === "true" ? "Yes" : item.value === "false" ? "No" : item.value || "—";
const readOnlyText = (item: ReviewField) => item.kind === "boolean" ? booleanText(item) : (item.kind === "date" ? displayExtractedDate(item.value) : item.value) || "—";

function FieldControl({ item, record, disabled, onEdit }: { item: ReviewField; record: ReviewRecordView; disabled?: boolean; onEdit: EditField }) {
  const { multiline } = reviewFieldPresentation(item);
  if (record.manualEntry && /^section[12]$/u.test(item.key)) return <Select disabled={disabled} aria-label={item.label} value={item.value} onChange={event => onEdit(item.key, event.target.value)}>{Array.from({ length: record.sourcePageCount ?? 1 }, (_, index) => <option key={index + 1} value={index + 1}>Page {index + 1}</option>)}</Select>;
  if (item.kind === "relationship") return <Select disabled={disabled} aria-label={item.label} value={item.value} onChange={event => onEdit(item.key, event.target.value)}>{!REVIEW_RELATIONSHIPS.includes(item.value) && <option value={item.value}>{item.value || "Unspecified"}</option>}{REVIEW_RELATIONSHIPS.map(value => <option key={value} value={value}>{value}</option>)}</Select>;
  if (multiline) return <Textarea disabled={disabled} aria-label={item.label} name={item.key} rows={2} value={item.value} onChange={event => onEdit(item.key, event.target.value)} />;
  return <Input disabled={disabled} aria-label={item.label} name={item.key} spellCheck={item.key === "employeeId" ? false : undefined} type="text" placeholder={item.kind === "date" ? "MM/DD/YYYY" : undefined} value={item.kind === "date" ? displayExtractedDate(item.value) : item.value} onChange={event => onEdit(item.key, event.target.value)} />;
}

function ReviewFieldView({ item, record, original, readOnly, disabled, onEdit }: { item: ReviewField; record: ReviewRecordView; original?: ReviewRecordView; readOnly: boolean; disabled?: boolean; onEdit: EditField }) {
  const { wide } = reviewFieldPresentation(item);
  if (readOnly || item.readOnly) return <dl className={cn("m-0 min-w-0", wide && "col-span-full")}><dt className="text-caption text-ui-muted">{item.label}</dt><dd className="m-0 mt-1 whitespace-pre-wrap break-words text-body">{readOnlyText(item)}</dd></dl>;
  if (item.kind === "boolean") return <Checkbox disabled={disabled} label={item.label} checked={item.value === "true" ? true : item.value === "false" ? false : "indeterminate"} onCheckedChange={value => onEdit(item.key, String(value === true))} />;
  const changed = original?.fields.find(field => field.key === item.key)?.value !== item.value;
  return <Field className={wide ? "col-span-full" : undefined} label={<span className="inline-flex flex-wrap items-center gap-x-2">{item.label}{changed && original && <span className="text-caption font-normal text-ui-info">Edited</span>}</span>}>
    <FieldControl item={item} record={record} disabled={disabled} onEdit={onEdit} />
  </Field>;
}

function ReviewFieldGroup({ group, record, original, readOnly, disabled, onEdit }: { group: ReturnType<typeof reviewFieldGroups>[number]; record: ReviewRecordView; original?: ReviewRecordView; readOnly: boolean; disabled?: boolean; onEdit: EditField }) {
  const view = (item: ReviewField) => <ReviewFieldView key={item.key} item={item} record={record} original={original} readOnly={readOnly} disabled={disabled} onEdit={onEdit} />;
  return <section><h4 className="mb-2 mt-0 text-body font-medium">{group.title}</h4><Panel variant="card" role="group" aria-label={group.title}><PanelBody variant="card" className="p-3"><div className="grid grid-cols-1 gap-2 @min-[16rem]/record:grid-cols-2">{reviewFieldBlocks(group.fields).map(block => block[0].kind === "boolean" ? <div key={block[0].key} className="col-span-full flex flex-wrap items-center gap-x-4 gap-y-2 py-1">{block.map(view)}</div> : view(block[0]))}</div></PanelBody></Panel></section>;
}

function RecordSelection({ card, flags, onChange }: { card: RecordReviewCard; flags: ReviewCardFlags; onChange?: (record: ReviewRecordView) => void }) {
  const { record, name, disposition, approvalError } = card;
  const { readOnly, settled, disabled, selectionDisabled } = flags;
  return <Panel variant="card" role="group" aria-label="Record selection">
    <PanelBody variant="card" className="space-y-2 p-3">
      <div className="flex flex-wrap items-center gap-2">
        <Checkbox className="min-w-0 flex-1" label={<><span className="sr-only">Include </span><span data-ocr-review-heading {...(settled ? { role: "heading", "aria-level": 3, tabIndex: 0 } : { tabIndex: -1 })} className={cn("inline-block min-w-0 break-words rounded-sm text-body font-medium", dsFocus)}>{name}</span></>} checked={record.selected} disabled={disabled || selectionDisabled || readOnly || record.unknown} onCheckedChange={selected => onChange?.({ ...record, selected: selected === true })} />
        {record.unconfirmed !== undefined && <Badge tone="warning">Unconfirmed</Badge>}
        {disposition && <Badge tone={disposition.tone}>{disposition.label}</Badge>}
      </div>
      {record.unconfirmed !== undefined && <p role="status" className="m-0 text-caption text-ui-warning">Identity not confirmed: {record.unconfirmed}</p>}
      {record.warnings.length > 0 && <div role="status">{record.warnings.map(warning => <p key={warning} className="m-0 text-caption text-ui-warning">{warning}</p>)}</div>}
      {!readOnly && record.selected && approvalError !== undefined && <p role="status" className="m-0 text-caption text-ui-warning">{approvalError}</p>}
    </PanelBody>
  </Panel>;
}

export function ReviewRecordCard({ runId, subject, card, flags, onChange, onEditField, onFocus, onFullscreen }: {
  runId: string; subject: string; card: RecordReviewCard; flags: ReviewCardFlags;
  onChange?: (record: ReviewRecordView) => void; onEditField?: EditField; onFocus?: () => void; onFullscreen?: () => void;
}) {
  const { record, original, pages } = card;
  const { readOnly, settled, disabled } = flags;
  const onEdit: EditField = (key, value) => onEditField?.(key, value);
  return <section aria-label={`Record ${record.id}`} data-review-record-id={record.id} data-settled={settled || undefined} onFocusCapture={onFocus} className="grid min-w-0 grid-cols-[minmax(0,3fr)_minmax(0,2fr)] overflow-hidden rounded-lg border border-ui-stroke bg-ui-panel">
    <ReviewSourcePreview key={JSON.stringify([runId, pages.map(page => page.identity ?? page.imageUrl)])} recordId={`${runId}:${record.id}`} subject={subject} pages={pages} recordPage={record.page} onPageChange={reviewPageChange(record, readOnly, onChange)} onFullscreenChange={onFullscreen && (() => onFullscreen())} />
    <div data-review-fields className="@container/record min-w-0 space-y-3 bg-ui-table p-3">
      <RecordSelection card={card} flags={flags} onChange={onChange} />
      {reviewFieldGroups(record).map(group => <ReviewFieldGroup key={group.fields[0].key} group={group} record={record} original={original} readOnly={readOnly} disabled={disabled} onEdit={onEdit} />)}
    </div>
  </section>;
}
