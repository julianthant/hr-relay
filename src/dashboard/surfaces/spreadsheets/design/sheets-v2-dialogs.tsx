import { useRef, useState, type ReactNode } from 'react';
import { ConfirmDialog, Dialog, DialogBody, DialogContent, DialogFooter, FailureNotice, Field, Input } from '../../../ds/ui.js';
import type { Sheet } from './sheets-v2-model.js';
import './sheets-v2.css';
import { V2Button } from './sheets-v2-ui.js';

export type DialogKind = 'rename' | 'link' | 'clone' | 'delete';

export function WorkbookLink({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  return <Field label="Workbook link"><Input aria-label="Workbook link" aria-description="Use a direct .xlsx or .csv link"
    placeholder="Direct .xlsx or .csv link" value={value} onChange={event => onChange(event.target.value)} /></Field>;
}

export function SpreadsheetDialog({ title, onClose, footer, children, refusal }: {
  title: string; onClose: () => void; footer: ReactNode; children: ReactNode; refusal?: string;
}) {
  return <Dialog open onOpenChange={open => { if (!open) onClose(); }}><DialogContent className="sv2-dialog" size="sm" title={title}>
    <DialogBody>
      <div className="mb-2 h-[42px] overflow-auto">{refusal && <FailureNotice form="row" sentence={shortRefusal(refusal)} />}</div>
      {children}
    </DialogBody>
    <DialogFooter>{footer}</DialogFooter>
  </DialogContent></Dialog>;
}
const shortRefusal = (text: string) => /^A spreadsheet (?:named .*|with this name) already exists/u.test(text) ? 'That name is already in use' : text;
const Cancel = ({ onClose }: { onClose: () => void }) => <V2Button onClick={onClose}>Cancel</V2Button>;

type Submit = Promise<string | undefined>;
export interface DialogActions {
  rename: (name: string) => Submit;
  clone: (name: string) => Submit;
  link: (url: string) => Submit;
  remove: () => Submit;
}

const COPY = {
  rename: { title: 'Rename spreadsheet', label: 'Name', submit: 'Rename' },
  clone: { title: 'Clone spreadsheet', label: 'Name', submit: 'Clone' },
  link: { title: 'Link to SharePoint', label: 'Workbook link', submit: 'Link' },
} as const;

function firstText(kind: DialogKind, sheet: Sheet) {
  if (kind === 'rename') return sheet.name;
  if (kind === 'clone') return `${sheet.name} copy`;
  return kind === 'link' ? sheet.sharePoint ?? '' : '';
}

export function SheetDialog({ kind, sheet, actions, onClose }: { kind: DialogKind; sheet: Sheet; actions: DialogActions; onClose: () => void }) {
  const [text, setText] = useState(() => firstText(kind, sheet));
  const [refusal, setRefusal] = useState('');
  const [busy, setBusy] = useState(false);
  const edit = useRef(0);
  const send = (run: () => Submit) => () => {
    if (busy) return;
    const submitted = edit.current;
    setBusy(true);
    setRefusal('');
    void run().then(message => {
      setBusy(false);
      if (message !== undefined) setRefusal(message.replace(/\.$/u, ''));
      else if (edit.current === submitted) onClose();
    });
  };
  if (kind === 'delete') return <ConfirmDialog open onOpenChange={open => { if (!open) onClose(); }} title={`Delete ${sheet.name}?`} confirmLabel="Delete spreadsheet"
    destructive onConfirm={send(actions.remove)}
    description={<><span className="mb-2 block h-[42px] overflow-auto">
      {refusal && <span role="alert" className="block rounded-[var(--ds-row-radius)] border border-ui-stroke px-4 py-2">{refusal}</span>}
    </span>Runs keep their results</>} />;
  const value = text.trim();
  const run = { rename: () => actions.rename(value), clone: () => actions.clone(value), link: () => actions.link(value) }[kind];
  const ready = kind === 'link' ? /^https:\/\//u.test(value) : value !== '';
  const link = kind === 'link';
  const footer = <><Cancel onClose={onClose} /><V2Button look="primary" disabled={!ready || busy} onClick={send(run)}>{COPY[kind].submit}</V2Button></>;
  const change = (value: string) => {
    edit.current += 1;
    setText(value);
    setRefusal('');
  };
  return <SpreadsheetDialog title={link && sheet.sharePoint ? 'Change SharePoint link' : COPY[kind].title} onClose={onClose} footer={footer} refusal={refusal}>
    {link ? <WorkbookLink value={text} onChange={change} /> : <Field label={COPY[kind].label}>
      <Input aria-label={COPY[kind].label} value={text} onChange={event => change(event.target.value)} />
    </Field>}
  </SpreadsheetDialog>;
}
