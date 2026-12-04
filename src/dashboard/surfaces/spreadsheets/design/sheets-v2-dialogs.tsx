import { useState, type ReactNode } from 'react';
import { ConfirmDialog, Dialog, DialogBody, DialogContent, DialogFooter, Field, Input } from '../../../ds/ui.js';
import type { Sheet } from './sheets-v2-model.js';
import './sheets-v2.css';
import { Grey, V2Button } from './sheets-v2-ui.js';

export type DialogKind = 'rename' | 'link' | 'clone' | 'delete';

function Shell({ title, description, onClose, footer, children }: { title: string; description?: ReactNode; onClose: () => void; footer: ReactNode; children?: ReactNode }) {
  return <Dialog open onOpenChange={open => { if (!open) onClose(); }}><DialogContent className="sv2-dialog" size="sm" title={title} description={description}>
    {children && <DialogBody>{children}</DialogBody>}
    <DialogFooter>{footer}</DialogFooter>
  </DialogContent></Dialog>;
}
const Cancel = ({ onClose }: { onClose: () => void }) => <V2Button onClick={onClose}>Cancel</V2Button>;

export interface DialogActions {
  rename: (name: string) => void;
  clone: (name: string) => Promise<string | undefined>;
  link: (url: string) => void;
  remove: () => void;
}

export function SheetDialog({ kind, sheet, actions, onClose }: { kind: DialogKind; sheet: Sheet; actions: DialogActions; onClose: () => void }) {
  const [text, setText] = useState(kind === 'rename' ? sheet.name : kind === 'clone' ? `Copy of ${sheet.name}` : kind === 'link' ? sheet.sharePoint ?? '' : '');
  const [refusal, setRefusal] = useState('');
  const [busy, setBusy] = useState(false);
  const done = (run: () => void) => () => { run(); onClose(); };
  if (kind === 'rename') return <Shell title="Rename spreadsheet" onClose={onClose} footer={<><Cancel onClose={onClose} /><V2Button look="primary" disabled={!text.trim()} onClick={done(() => actions.rename(text.trim()))}>Rename</V2Button></>}>
    <Field label="Name"><Input value={text} onChange={event => setText(event.target.value)} /></Field></Shell>;
  if (kind === 'clone') {
    const send = () => { setBusy(true); void actions.clone(text.trim()).then(message => { if (message === undefined) onClose(); else { setRefusal(message); setBusy(false); } }); };
    return <Shell title="Clone spreadsheet" description={`A copy of ${sheet.name} as it is now.`} onClose={onClose} footer={<><Cancel onClose={onClose} /><V2Button look="primary" disabled={!text.trim() || busy} onClick={send}>Clone</V2Button></>}>
      <Field label="Name"><Input aria-label="Name" value={text} onChange={event => { setText(event.target.value); setRefusal(''); }} /></Field>
      {refusal && <Grey className="mt-2 block text-ui-danger">{refusal}</Grey>}</Shell>;
  }
  if (kind === 'link') return <Shell title={sheet.sharePoint ? 'Change SharePoint link' : 'Link to SharePoint'} description="Relay pulls this workbook in. It becomes read-only here." onClose={onClose}
    footer={<><Cancel onClose={onClose} /><V2Button look="primary" disabled={!/^https:\/\//u.test(text.trim())} onClick={done(() => actions.link(text.trim()))}>Link</V2Button></>}>
    <Field label="Workbook link"><Input placeholder="https://…sharepoint.com/…" value={text} onChange={event => setText(event.target.value)} /></Field></Shell>;
  return <ConfirmDialog open onOpenChange={open => { if (!open) onClose(); }} title={`Delete ${sheet.name}?`} confirmLabel="Delete spreadsheet" destructive onConfirm={done(actions.remove)}
    description="Runs that read it keep their results. SharePoint files are unchanged." />;
}
