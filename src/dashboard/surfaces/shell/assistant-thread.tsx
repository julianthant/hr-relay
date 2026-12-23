import { Fragment, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { ChevronRight, File, FileImage, FileSpreadsheet, FileText, TriangleAlert } from "lucide-react";
import { Button, EmptyState, Skeleton, Textarea } from "../../ds/ui.js";
import type { AssistantActivityWire, AssistantDataTarget, AssistantTurnQueue } from "../../../models/dashboard/assistant.js";
import { cn } from "../../lib/class-names.js";
import { formatTime } from "../../lib/date-format.js";
import type { ChatNoticeView, NoticeAction } from "./assistant-notices-model.js";
type Row = AssistantActivityWire["rows"][number];

export function AssistantReply({ children }: { children: React.ReactNode }) {
  return <div className="hub-assistant-line"><div className="hub-message">{children}</div></div>;
}

type SentFiles = readonly { readonly id: string; readonly name: string }[];
const FILE_ICONS = [
  { icon: FileSpreadsheet, tone: "sheet", types: ["XLSX", "XLSM", "XLS", "CSV"] },
  { icon: FileText, tone: "pdf", types: ["PDF"] },
  { icon: FileImage, tone: "image", types: ["PNG", "JPG", "JPEG", "GIF", "WEBP", "HEIC"] },
] as const;

function SentFile({ name }: { name: string }) {
  const type = /\.([a-z\d]{1,5})$/iu.exec(name)?.[1].toUpperCase();
  const known = FILE_ICONS.find(({ types }) => types.some(entry => entry === type));
  const Icon = known?.icon ?? File;
  return <li className="hub-sent-file"><span className="hub-sent-file-icon" data-tone={known?.tone}><Icon aria-hidden /></span>
    <span className="hub-sent-file-copy"><span title={name}>{name}</span>{type && <small>{type}</small>}</span></li>;
}

export function SentMessage({ files, children }: { files?: SentFiles | undefined; children: React.ReactNode }) {
  return <div className="operator hub-sent">
    {files !== undefined && files.length > 0 && <ul className="hub-sent-files" aria-label="Files">{files.map(file => <SentFile key={file.id} name={file.name} />)}</ul>}
    <div className="hub-message operator">{children}</div>
  </div>;
}

export function QueuedAssistantMessage({ item, disabled, origin, onEdit, onRemove }: {
  item: AssistantTurnQueue['items'][number]; disabled: boolean; origin?: string; onEdit: (message: string) => Promise<boolean>; onRemove: () => void;
}) {
  const [draft, setDraft] = useState<string>();
  const id = useId();
  const editor = useRef<HTMLTextAreaElement>(null), edit = useRef<HTMLButtonElement>(null);
  const editing = draft !== undefined, restoreFocus = useRef(false);
  useLayoutEffect(() => { if (editing) editor.current?.focus(); }, [editing]);
  useLayoutEffect(() => {
    if (!editing && !disabled && restoreFocus.current) { restoreFocus.current = false; edit.current?.focus(); }
  }, [editing, disabled]);
  const finish = () => { restoreFocus.current = true; setDraft(undefined); };
  return <div className="operator hub-queued" data-assistant-queued="">
    <SentMessage files={item.attachments}>{draft === undefined ? item.message : <form onSubmit={event => {
      event.preventDefault();
      if (!disabled && draft.trim()) void onEdit(draft).then(saved => { if (saved) finish(); });
    }} onKeyDown={event => { if (event.key === 'Escape' && !disabled) { event.preventDefault(); finish(); } }}>
      <label className="hub-sr-only" htmlFor={id}>Edit queued message</label>
      <Textarea id={id} name="queuedMessage" ref={editor} rows={3} maxLength={4000} value={draft} onChange={event => setDraft(event.target.value)} />
      <div className="hub-queued-controls">
        <Button type="button" size="sm" variant="ghost" onClick={finish}>Cancel</Button>
        <Button type="submit" size="sm" variant="secondary" disabled={disabled || !draft.trim()}>Save</Button>
      </div>
    </form>}</SentMessage>
    <div className="hub-queued-controls">
      <span className="hub-caption" data-assistant-origin={origin ? "" : undefined}>{origin ? `Queued · ${origin}` : 'Queued'}</span>
      {!editing && <>
        <Button ref={edit} type="button" size="sm" variant="ghost" aria-label="Edit queued message" disabled={disabled} onClick={() => setDraft(item.message)}>Edit</Button>
        <Button type="button" size="sm" variant="ghost" aria-label="Remove queued message" disabled={disabled} onClick={onRemove}>Remove</Button>
      </>}
    </div>
  </div>;
}

export function ChatNotice({ notice: { title, detail, live, action }, className }: { notice: ChatNoticeView; className?: string }) {
  return <div role={live} data-notice="" className={cn("hub-chat-notice", className)}>
    <TriangleAlert aria-hidden />
    <div className="hub-chat-notice-body">
      <div className="hub-chat-notice-copy"><strong>{title}<span className="sr-only">{detail ? ". " : "."}</span></strong>{detail && <span>{detail}</span>}</div>
      {action && <Button size="sm" variant="secondary" onClick={action.onClick}>{action.label}</Button>}
    </div>
  </div>;
}

export function CenteredNotice({ title, action }: { title: string; action: NoticeAction | undefined }) {
  return <div role="alert" data-notice="" className="m-auto">
    <EmptyState icon={<TriangleAlert aria-hidden className="size-6" />} title={title}
      action={action && <Button size="sm" variant="secondary" onClick={action.onClick}>{action.label}</Button>} />
  </div>;
}

function Inline({ text }: { text: string }) {
  return <>{text.split(/(\*\*.+?\*\*)/u).map((part, index) => part.startsWith("**") && part.endsWith("**") && part.length > 4
    ? <strong key={index} className="font-medium">{part.slice(2, -2)}</strong> : <Fragment key={index}>{part}</Fragment>)}</>;
}

export function AssistantText({ text }: { text: string }) {
  const blocks: (string | string[])[] = [];
  for (const line of text.split("\n")) {
    const last = blocks.at(-1);
    if (!line.startsWith("- ")) blocks.push(line);
    else if (Array.isArray(last)) last.push(line.slice(2));
    else blocks.push([line.slice(2)]);
  }
  return <AssistantReply>{blocks.map((block, index) => Array.isArray(block)
    ? <ul key={index} className="reply-bullets">{block.map(line => <li key={line}><Inline text={line}/></li>)}</ul>
    : <p key={index} className="m-0"><Inline text={block}/></p>)}</AssistantReply>;
}

function Rows({ rows, onOpen }: { rows: readonly Row[]; onOpen?: (target: AssistantDataTarget) => void }) {
  return <div className="flex flex-col">{rows.map((row, index) => {
    const { target } = row;
    const open = target !== undefined && onOpen !== undefined ? () => onOpen(target) : undefined;
    const Tag = open ? "button" : "div";
    return <Tag key={row.id} {...(open ? { type: "button" as const, onClick: open } : {})} className={cn("flex w-full min-w-0 items-start gap-3 border-0 bg-transparent py-2.5 text-left text-body text-inherit", open && "cursor-pointer", index > 0 && "border-t border-solid border-ui-stroke")}>
    <span className="flex min-w-0 flex-1 flex-col"><span className="truncate font-medium">{row.label}</span></span>
    <span className="shrink-0 tabular-nums text-ui-secondary">{formatTime(row.at)}</span>
    {open && <ChevronRight aria-hidden className="mt-0.5 size-3.5 shrink-0 text-ui-muted" />}
  </Tag>;
  })}</div>;
}

function ActivitySkeleton() {
  return <div className="flex flex-col" role="status" aria-label="Loading activity">{[0, 1, 2, 3].map(index =>
    <div key={index} className={cn("flex w-full items-start gap-3 py-2.5", index > 0 && "border-t border-solid border-ui-stroke")}>
      <span className="flex min-w-0 flex-1 flex-col"><Skeleton className="my-1 h-4 w-2/3" /></span><Skeleton className="my-1 h-4 w-10 shrink-0" /></div>)}</div>;
}

export function AssistantServedActivity({ query, read, onOpen, onFailed }: { query: string; read: (signal: AbortSignal) => Promise<AssistantActivityWire>;
  onOpen?: (target: AssistantDataTarget) => void; onFailed?: (failed: boolean) => void }) {
  const [rows, setRows] = useState<readonly Row[] | "failed">();
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const abort = new AbortController();
    setRows(undefined);
    onFailed?.(false);
    read(abort.signal).then(view => { if (!abort.signal.aborted) setRows(view.rows); }, () => {
      if (abort.signal.aborted) return;
      setRows("failed");
      onFailed?.(true);
    });
    return () => abort.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the read happens once per opening and once per Retry
  }, [attempt]);
  if (rows === undefined) return <ActivitySkeleton />;
  if (rows === "failed") return <CenteredNotice title="Could not load activity" action={{ label: "Retry", onClick: () => setAttempt(count => count + 1) }} />;
  const needle = query.trim().toLowerCase(), shown = rows.filter(row => row.label.toLowerCase().includes(needle));
  if (rows.length === 0) return <EmptyState title="No activity today" />;
  return shown.length === 0 ? <div className="hub-empty">No matching activity.</div> : <Rows rows={shown} onOpen={onOpen} />;
}
