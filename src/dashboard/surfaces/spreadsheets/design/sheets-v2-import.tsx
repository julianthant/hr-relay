import { useMemo, useRef, useState, type MouseEvent, type RefObject } from 'react';
import { spreadsheetRowsWithoutEid } from '../spreadsheet-column-import-model.js';
import { ChevronDown, Link2, Plus, TriangleAlert, Upload } from 'lucide-react';
import { ConfirmDialog, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuItemCopy, DropdownMenuTrigger,
  Field as FormField, Input, PageHeading, Tooltip } from '../../../ds/ui.js';
import { dsIcon } from '../../../ds/theme/tokens.js';
import type { EditableWorkbook } from '../../../../rules/spreadsheets/workbook-io.js';
import { copyColumnMapping } from '../../../../rules/spreadsheets/column-mapping.js';
import { LibraryLink, SheetDetailGridSkeleton, WorkbookGrid } from './sheets-v2-detail.js';
import { SpreadsheetDialog, WorkbookLink } from './sheets-v2-dialogs.js';
import type { Field, ImportDraft } from './sheets-v2-model.js';
import { withSheetMapping } from './sheets-v2-dataset-model.js';
import { Tag, TagMenu, V2Button } from './sheets-v2-ui.js';
import './sheets-v2.css';

export function ImportFile({ input, readOnly, onFile }: { input: RefObject<HTMLInputElement | null>; readOnly: boolean; onFile: (file: File) => void }) {
  if (readOnly) return null;
  return <input ref={input} hidden type="file" accept=".xlsx,.csv" aria-label="Spreadsheet file" onChange={event => { const picked = event.currentTarget.files?.[0]; event.currentTarget.value = ''; if (picked) onFile(picked); }} />;
}

export function ImportMenu({ onBrowse, onSharePoint }: { onBrowse: () => void; onSharePoint: () => void }) {
  return <DropdownMenu>
    <DropdownMenuTrigger render={<V2Button look="primary" className="aria-expanded:bg-[var(--ds-accent)]" icon={<Plus aria-hidden className={dsIcon.md} />}
      iconAfter={<ChevronDown aria-hidden className={dsIcon.md} />}>Import</V2Button>} />
    <DropdownMenuContent align="end" className="w-max">
      <DropdownMenuItem onSelect={onBrowse}><Upload aria-hidden /><DropdownMenuItemCopy title="From this computer" description=".xlsx or .csv" /></DropdownMenuItem>
      <DropdownMenuItem onSelect={onSharePoint}><Link2 aria-hidden /><DropdownMenuItemCopy title="SharePoint link" description="Sync manually" /></DropdownMenuItem>
    </DropdownMenuContent>
  </DropdownMenu>;
}

function DraftNote({ pending, unusable }: { pending: string | undefined; unusable: number }) {
  if (pending === undefined && unusable === 0) return null;
  const sentence = pending ?? `${unusable} ${unusable === 1 ? 'row' : 'rows'} without a usable employee ID`;
  return <>
    <Tooltip content={sentence}><span role={pending === undefined ? 'status' : 'alert'} className="flex min-h-6 min-w-0 items-center gap-2">
      <TriangleAlert aria-hidden className={`${dsIcon.md} shrink-0 text-ui-muted`} />
      <span className="truncate">{sentence}</span>
    </span></Tooltip>
    <span aria-hidden>·</span>
  </>;
}

export function DraftDetail({ draft, bank, fields, adding, onChange, onDiscard, onAdd }: { draft: ImportDraft; bank: readonly string[]; fields: readonly Field[]; adding: boolean;
  onChange: (draft: ImportDraft) => void; onDiscard: () => void; onAdd: () => void }) {
  const { document } = draft;
  const [asking, setAsking] = useState(false);
  const opener = useRef<HTMLButtonElement>(null);
  const discard = ({ currentTarget }: MouseEvent<HTMLButtonElement>) => {
    opener.current = currentTarget;
    if (draft.edited) setAsking(true);
    else onDiscard();
  };
  const unusable = useMemo(() => document === undefined ? 0 : spreadsheetRowsWithoutEid(document), [document]);
  const edit = (next: EditableWorkbook) => onChange({ ...draft, document: next });
  return <div className="min-w-0">
    <LibraryLink name={draft.name.trim() ? draft.name : 'New spreadsheet'} disabled={adding} onClick={discard} />
    <PageHeading className="mb-[var(--ds-space-page-heading-content)]"
      title={<input aria-label="Name" value={draft.name} placeholder="Name" onChange={event => onChange({ ...draft, name: event.target.value })} className="w-full min-w-0 rounded-sm border border-transparent bg-transparent font-[inherit] text-[length:inherit] leading-[inherit] outline-none placeholder:text-ui-muted focus-visible:border-[color:var(--ds-field-focus-edge)]" />}
      description={<span className="flex min-w-0 items-center gap-1.5 whitespace-nowrap">
        <DraftNote pending={draft.pendingNote} unusable={unusable} />
        {draft.tags.map(tag => <Tag key={tag} onRemove={() => onChange({ ...draft, tags: draft.tags.filter(item => item !== tag) })}>{tag}</Tag>)}
        <TagMenu name={draft.name || 'the new spreadsheet'} text="Add tag" tags={draft.tags} bank={bank} onChange={tags => onChange({ ...draft, tags })} /></span>}
      actions={<><V2Button look="plain" disabled={adding} onClick={discard}>Discard</V2Button>
        <V2Button look="primary" disabled={!document || !draft.name.trim() || adding} onClick={onAdd}>Add to library</V2Button></>} />
    {document ? <WorkbookGrid document={document} fields={fields}
      onMap={(worksheet, patch) => edit(withSheetMapping(document, worksheet, patch))}
      onCopy={worksheet => edit(copyColumnMapping(document, worksheet))} />
      : <SheetDetailGridSkeleton name={draft.name} />}
    <ConfirmDialog open={asking} onOpenChange={setAsking} title="Discard this import?"
      description="Your changes will be lost"
      confirmLabel="Discard import" destructive onConfirm={onDiscard}
      onCloseAutoFocus={event => {
        event.preventDefault();
        opener.current?.focus();
      }} />
  </div>;
}

export function SharePointImport({ onClose, onAdd, onCheck }: {
  onClose: () => void; onCheck: () => void;
  onAdd: (request: { url: string; name: string }, current: () => boolean) => Promise<string | null | undefined>;
}) {
  const [link, setLink] = useState('');
  const [name, setName] = useState('');
  const [working, setWorking] = useState(false);
  const [problem, setProblem] = useState<string | null>();
  const active = useRef<HTMLDivElement>(null);
  const close = () => {
    active.current = null;
    onClose();
  };
  const add = async () => {
    const current = () => active.current !== null;
    setWorking(true);
    setProblem(undefined);
    const answer = await onAdd({ url: link.trim(), name: name.trim() }, current);
    if (!current()) return;
    if (answer === undefined) {
      close();
      return;
    }
    setWorking(false);
    setProblem(answer);
  };
  const footer = problem === null ? <V2Button onClick={() => {
    close();
    onCheck();
  }}>Check list</V2Button> : <><V2Button onClick={close}>Cancel</V2Button><V2Button look="primary" disabled={working || !name.trim() || !/^https:\/\//u.test(link.trim())}
    onClick={() => void add()}>Add</V2Button></>;
  return <SpreadsheetDialog title="Add a SharePoint link" onClose={close} footer={footer} refusal={problem === null ? 'Check the list before adding again' : problem}>
    <div ref={active} className="grid gap-3">
      <WorkbookLink value={link} onChange={setLink} />
      <FormField label="Name"><Input aria-label="Name" value={name} onChange={event => setName(event.target.value)} /></FormField>
    </div>
  </SpreadsheetDialog>;
}
