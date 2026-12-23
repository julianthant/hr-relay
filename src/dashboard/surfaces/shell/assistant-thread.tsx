import { Fragment, useEffect, useId, useState } from "react";
import { ChevronRight, CornerDownRight, File, Pencil, RotateCw, Table, Trash2, TriangleAlert, X } from "lucide-react";
import { Button, EmptyState, Skeleton, Spinner, Tooltip } from "../../ds/ui.js";
import type { AssistantActivityWire, AssistantDataTarget, AssistantTurnQueue } from "../../../models/dashboard/assistant.js";
import { cn } from "../../lib/class-names.js";
import { formatTime } from "../../lib/date-format.js";
import { fileType, isPicture, isSheet, nameParts, type FilePreview } from "./assistant-file-model.js";
import type { ChatNoticeView, NoticeAction } from "./assistant-notices-model.js";
type Row = AssistantActivityWire["rows"][number];

export function AssistantReply({ children }: { children: React.ReactNode }) {
  return <div className="hub-assistant-line"><div className="hub-message">{children}</div></div>;
}

function FilePage({ name, thumbnail, reading }: { name: string; thumbnail: string | undefined; reading: boolean }) {
  if (reading) return <span className="hub-file-page"><Spinner label="Reading file" /></span>;
  if (thumbnail !== undefined) return <img className="hub-file-page" src={thumbnail} alt="" loading="lazy" />;
  return <span className="hub-file-page" aria-hidden>{isSheet(name) && <Table />}<small>{fileType(name) ?? <File />}</small></span>;
}

function TileNote({ problem, reading, detail }: { problem: string | undefined; reading: boolean; detail: string | undefined }) {
  if (problem !== undefined) return <small role="status">{problem}</small>;
  return <small>{reading ? "" : detail}</small>;
}

type FileTileProps = {
  name: string; preview?: FilePreview | undefined; reading?: boolean; problem?: string | undefined; note?: string;
  disabled?: boolean | undefined; onRetry?: (() => void) | undefined; onRemove?: () => void;
};

export function FileTile({ name, preview, reading = false, problem, note, disabled, onRetry, onRemove }: FileTileProps) {
  const picture = isPicture(name) && problem === undefined && (reading || preview?.thumbnail !== undefined);
  const [start, end] = nameParts(name);
  return <Tooltip content={[name, note].filter(Boolean).join(" · ")}><li className="hub-file" data-picture={picture || undefined} aria-busy={reading || undefined}>
    <FilePage name={name} thumbnail={preview?.thumbnail} reading={reading} />
    <span className={picture ? "sr-only" : "hub-file-copy"}>
      <span className="hub-file-name"><span>{start}</span><span>{end}</span></span>
      <TileNote problem={problem} reading={reading} detail={preview?.detail} />
      {note && <span className="sr-only">{note}</span>}
    </span>
    {onRetry && <Tooltip content="Retry"><button className="hub-icon" type="button" aria-label={`Retry ${name}`} onClick={onRetry}><RotateCw aria-hidden /></button></Tooltip>}
    {onRemove && <button className="hub-file-remove" type="button" aria-label={`Remove attachment ${name}`} disabled={disabled} onClick={onRemove}><X aria-hidden /></button>}
  </li></Tooltip>;
}

type SentFiles = readonly { readonly id: string; readonly name: string }[];

export function SentMessage({ files, children }: { files?: SentFiles | undefined; children: React.ReactNode }) {
  return <div className="operator hub-sent">
    {files !== undefined && files.length > 0 && <ul className="hub-files" aria-label="Files">{files.map(file => <FileTile key={file.id} name={file.name} />)}</ul>}
    <div className="hub-message operator">{children}</div>
  </div>;
}

function QueueAction({ label, icon: Icon, message, disabled, onClick }: { label: string; icon: typeof Pencil; message: string; disabled: boolean; onClick: () => void }) {
  return <Tooltip content={label}><button type="button" className="hub-icon" aria-label={label} aria-describedby={message} disabled={disabled} onClick={onClick}><Icon aria-hidden /></button></Tooltip>;
}

type QueuedItem = AssistantTurnQueue["items"][number];

export function QueueCard({ items, disabled, onEdit, onSteer, onRemove }: {
  items: readonly QueuedItem[]; disabled: boolean; onEdit: (item: QueuedItem) => void; onSteer?: (item: QueuedItem) => void; onRemove: (item: QueuedItem) => void;
}) {
  const id = useId();
  if (items.length === 0) return null;
  return <ul className="hub-queue" data-assistant-queued="" aria-label="Queued messages">{items.map(item => {
    const row = { message: `${id}-${item.messageId}`, disabled };
    return <li key={item.messageId}>
      <Tooltip content={<span className="line-clamp-12">{item.message}</span>} whenCut variant="wrap"><span id={row.message}>{item.message}</span></Tooltip>
      <QueueAction {...row} label="Edit" icon={Pencil} onClick={() => onEdit(item)} />
      {onSteer && <QueueAction {...row} label="Steer" icon={CornerDownRight} onClick={() => onSteer(item)} />}
      <QueueAction {...row} label="Remove" icon={Trash2} onClick={() => onRemove(item)} />
    </li>;
  })}</ul>;
}

export function ChatNotice({ notice: { title, detail, live, action } }: { notice: ChatNoticeView }) {
  return <div role={live} data-notice="" className="hub-chat-notice">
    <TriangleAlert aria-hidden strokeWidth={1.5} />
    <Tooltip content={detail === undefined ? title : `${title}. ${detail}`} whenCut variant="wrap">
      <div className="hub-chat-notice-copy"><span>{title}<span className="sr-only">. </span></span>{detail && <span>{detail}</span>}</div>
    </Tooltip>
    {action && (action.label === "Retry"
      ? <Tooltip content="Retry"><button type="button" className="hub-icon" aria-label="Retry" onClick={action.onClick}><RotateCw aria-hidden /></button></Tooltip>
      : <button type="button" className="hub-chat-notice-action" onClick={action.onClick}>{action.label}</button>)}
  </div>;
}

export function CenteredNotice({ title, action }: { title: string; action: NoticeAction | undefined }) {
  return <div role="alert" data-notice="" className="m-auto">
    <EmptyState icon={<TriangleAlert aria-hidden strokeWidth={1.5} className="size-6" />} title={title}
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
