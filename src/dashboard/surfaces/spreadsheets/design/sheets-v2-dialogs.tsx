import { useRef, useState, type ReactNode } from 'react';
import { ConfirmDialog, Dialog, DialogBody, DialogContent, DialogFooter, Field, Input } from '../../../ds/ui.js';
import type { Sheet } from './sheets-v2-model.js';
import './sheets-v2.css';
import { V2Button } from './sheets-v2-ui.js';

export type DialogKind = 'rename' | 'link' | 'clone' | 'delete';

const SHAREPOINT_DESCRIPTION = 'Use a direct .xlsx or .csv link. Sharing and viewer links won’t work. Sync now updates only Relay’s copy.';

export function SpreadsheetDialog({ title, description, sharePoint, onClose, footer, children }: {
  title: string; description?: string; sharePoint?: boolean; onClose: () => void; footer: ReactNode; children?: ReactNode;
}) {
  return <Dialog open onOpenChange={open => { if (!open) onClose(); }}><DialogContent className="sv2-dialog" size="sm" title={title} description={sharePoint ? SHAREPOINT_DESCRIPTION : description}>
    {children && <DialogBody>{children}</DialogBody>}
    <DialogFooter>{footer}</DialogFooter>
  </DialogContent></Dialog>;
}
const Cancel = ({ onClose }: { onClose: () => void }) => <V2Button onClick={onClose}>Cancel</V2Button>;
const Refusal = ({ text }: { text: string }) => <span role="alert" className="block">{text && <span className="mt-2 block ds-text-body text-ui-danger">{text}</span>}</span>;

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
      if (message !== undefined) setRefusal(message);
      else if (edit.current === submitted) onClose();
    });
  };
  if (kind === 'delete') return <ConfirmDialog open onOpenChange={open => { if (!open) onClose(); }} title={`Delete ${sheet.name}?`} confirmLabel="Delete spreadsheet"
    destructive onConfirm={send(actions.remove)}
    description={<>Runs that read it keep their results. SharePoint files are unchanged.<Refusal text={refusal} /></>} />;
  const value = text.trim();
  const run = { rename: () => actions.rename(value), clone: () => actions.clone(value), link: () => actions.link(value) }[kind];
  const ready = kind === 'link' ? /^https:\/\//u.test(value) : value !== '';
  const link = kind === 'link';
  const description = kind === 'clone' ? `A copy of ${sheet.name} as it is now.` : undefined;
  const footer = <><Cancel onClose={onClose} /><V2Button look="primary" disabled={!ready || busy} onClick={send(run)}>{COPY[kind].submit}</V2Button></>;
  return <SpreadsheetDialog title={link && sheet.sharePoint ? 'Change SharePoint link' : COPY[kind].title} description={description} sharePoint={link} onClose={onClose} footer={footer}>
    <Field label={COPY[kind].label}>
      <Input aria-label={COPY[kind].label} placeholder={link ? 'https://…sharepoint.com/…' : undefined} value={text}
        onChange={event => {
          edit.current += 1;
          setText(event.target.value);
          setRefusal('');
        }} />
    </Field>
    <Refusal text={refusal} /></SpreadsheetDialog>;
}
