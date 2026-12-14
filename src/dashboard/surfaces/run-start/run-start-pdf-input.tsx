import { useRef, useState } from "react";
import { FileText, Plus, X } from "lucide-react";
import { Button, IconButton } from "../../ds/ui.js";
import { dsIcon } from "../../ds/theme/tokens.js";
import { RunListRow } from "../../ds/primitives/run-list.js";
import { SpreadsheetSection } from "./run-spreadsheet-picker.js";

/** PDFs listed before "Show more", so a large pick keeps the dialog's other controls in view. */
const PDFS_SHOWN = 5;

export function WorkflowPdfInput({ files, busy, onChoose, onRemove, onClear }: {
  files: readonly { name: string; size: number }[]; busy: boolean;
  onChoose: (files: readonly File[]) => void; onRemove: (index: number) => void; onClear?: () => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [expanded, setExpanded] = useState(false);
  const shown = expanded ? files : files.slice(0, PDFS_SHOWN);
  const status = busy ? "Reading PDFs…" : files.length ? `${files.length} ${files.length === 1 ? "PDF" : "PDFs"} selected` : "No PDFs selected";
  const picker = <div className="flex items-center gap-2">
    {onClear !== undefined && files.length > 1 && <Button variant="ghost" disabled={busy} onClick={onClear}>Clear all</Button>}
    <Button variant="secondary" disabled={busy} icon={<Plus aria-hidden className={dsIcon.md} />} onClick={() => input.current?.click()}>Add PDFs</Button>
  </div>;
  // A drop always stays in the dialog: the browser would otherwise open the file over it.
  return <div className="min-w-0"
    onDragOver={event => event.preventDefault()}
    onDrop={event => { event.preventDefault(); const dropped = Array.from(event.dataTransfer.files); if (!busy && dropped.length) onChoose(dropped); }}>
    <input ref={input} hidden name="documents" type="file" multiple accept="application/pdf,.pdf" disabled={busy} onChange={event => { const selected = Array.from(event.currentTarget.files ?? []); if (selected.length) onChoose(selected); event.currentTarget.value = ""; }} />
    <SpreadsheetSection title="PDF documents" description="One run for all files." picker={picker}>
      <p role="status" className={busy ? "m-0 py-3 text-caption text-ui-muted" : "sr-only"}>{status}</p>
      {files.length === 0 && !busy && <p className="m-0 py-3 text-caption text-ui-muted">Drop PDFs here</p>}
      {shown.map((file, index) => <RunListRow key={`${index}:${file.name}`} title={file.name} lead={<FileText aria-hidden className={`${dsIcon.md} shrink-0 text-ui-muted`} />}>
        <span className="text-[12px] tabular-nums text-ui-muted">{`${Math.ceil(file.size / 1024)} KB`}</span>
        <IconButton size="xs" label={`Remove ${file.name}`} disabled={busy} icon={<X aria-hidden className={dsIcon.md} />} onClick={() => onRemove(index)} />
      </RunListRow>)}
      {files.length > PDFS_SHOWN && <div className="flex min-h-[var(--ds-row-h-1)] items-center py-[var(--ds-row-pad-y-1)]">
        <Button size="sm" variant="ghost" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>{expanded ? "Show fewer" : `Show ${files.length - PDFS_SHOWN} more`}</Button></div>}
    </SpreadsheetSection>
  </div>;
}
