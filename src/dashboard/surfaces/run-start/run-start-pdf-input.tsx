import { useRef, useState } from "react";
import { FileText, Plus, X } from "lucide-react";
import { Button, IconButton } from "../../ds/ui.js";
import { dsIcon } from "../../ds/theme/tokens.js";
import { RunListRow } from "../../ds/primitives/run-list.js";
import { READ_ONLY_REASONS } from "../../state/dashboard-access-model.js";
import { SpreadsheetSection } from "./run-spreadsheet-picker.js";

const PDFS_SHOWN = 5;
const LINE = "m-0 py-3 text-caption text-ui-muted";

function lineShown(empty: boolean, reading: boolean, readOnlyReason: string | undefined): string | null {
  if (readOnlyReason === undefined) return empty && !reading ? "Drop PDFs here" : null;
  return readOnlyReason === READ_ONLY_REASONS.loading || readOnlyReason === READ_ONLY_REASONS.unavailable ? null : readOnlyReason;
}

function PdfStatus({ count, reading, readOnlyReason }: { count: number; reading: boolean; readOnlyReason: string | undefined }) {
  const line = lineShown(count === 0, reading, readOnlyReason);
  const status = reading ? "Reading PDFs…" : count ? `${count} ${count === 1 ? "PDF" : "PDFs"} selected` : "No PDFs selected";
  const alone = line === null && (reading || count === 0);
  return <>
    <p role="status" className={alone ? LINE : "sr-only"}>{status}</p>
    {line !== null && <p className={LINE}>{line}</p>}
  </>;
}

export function WorkflowPdfInput({ files, busy, readOnlyReason, onChoose, onRemove, onClear }: {
  files: readonly { name: string; size: number }[]; busy: boolean; readOnlyReason: string | undefined;
  onChoose: (files: readonly File[]) => void; onRemove: (index: number) => void; onClear?: () => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [expanded, setExpanded] = useState(false);
  const shown = expanded ? files : files.slice(0, PDFS_SHOWN);
  const locked = readOnlyReason !== undefined;
  const blocked = busy || locked;
  const choose = (list: () => FileList | null) => {
    const chosen = blocked ? [] : Array.from(list() ?? []);
    if (chosen.length) onChoose(chosen);
  };
  const picker = <div className="flex items-center gap-2">
    {onClear !== undefined && files.length > 1 && <Button variant="ghost" disabled={busy} onClick={onClear}>Clear all</Button>}
    <Button variant="secondary" disabled={blocked} aria-description={readOnlyReason} icon={<Plus aria-hidden className={dsIcon.md} />}
      onClick={() => input.current?.click()}>Add PDFs</Button>
  </div>;
  return <div className="min-w-0"
    onDragOver={event => {
      event.preventDefault();
      if (locked) event.dataTransfer.dropEffect = "none";
    }}
    onDrop={event => {
      event.preventDefault();
      choose(() => event.dataTransfer.files);
    }}>
    <input ref={input} hidden name="documents" type="file" multiple accept="application/pdf,.pdf" disabled={blocked} onChange={event => {
      choose(() => event.currentTarget.files);
      event.currentTarget.value = "";
    }} />
    <SpreadsheetSection title="PDF documents" picker={picker}>
      <PdfStatus count={files.length} reading={busy && !locked} readOnlyReason={readOnlyReason} />
      {shown.map((file, index) => <RunListRow key={`${index}:${file.name}`} title={file.name} lead={<FileText aria-hidden className={`${dsIcon.md} shrink-0 text-ui-muted`} />}>
        <span className="text-[12px] tabular-nums text-ui-muted">{`${Math.ceil(file.size / 1024)} KB`}</span>
        <IconButton size="xs" label={`Remove ${file.name}`} disabled={busy} icon={<X aria-hidden className={dsIcon.md} />} onClick={() => onRemove(index)} />
      </RunListRow>)}
      {files.length > PDFS_SHOWN && <div className="flex min-h-[var(--ds-row-h-1)] items-center py-[var(--ds-row-pad-y-1)]">
        <Button size="sm" variant="ghost" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>{expanded ? "Show fewer" : `Show ${files.length - PDFS_SHOWN} more`}</Button></div>}
    </SpreadsheetSection>
  </div>;
}
