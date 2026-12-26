import { Pencil } from "lucide-react";
import { useContext, useRef, useState, type ComponentType, type FormEvent } from "react";
import { Button, Dialog, DialogBody, DialogContent, DialogFooter, FailureNotice, Field, IconButton, Input, ResultRow, Tooltip } from "../../../ds/ui.js";
import { DashboardAccessContext } from "../../../state/client-context-model.js";
import { dsIcon } from "../../../ds/theme/tokens.js";

type Close = Readonly<{ close: () => void }>;

export function PencilRow<P extends object>({ label, description, shown, pencilLabel, title, Form, formProps }: {
  label: string; description?: string; shown: string; pencilLabel: string; title: string;
  Form: ComponentType<P & Close>; formProps: P;
}) {
  const [open, setOpen] = useState<object>();
  const readOnly = useContext(DashboardAccessContext) !== "installed";
  if (readOnly && open) setOpen(undefined);
  const pencil = useRef<HTMLButtonElement>(null);
  const close = (): void => setOpen(current => current === open ? undefined : current);
  return <>
    <ResultRow label={label} description={description} value={<span className="inline-flex max-w-full items-center justify-end gap-3">
      <Tooltip content={shown} whenCut variant="wrap"><span className="min-w-0 truncate">{shown}</span></Tooltip>
      <IconButton ref={pencil} type="button" label={pencilLabel} variant="ghost" size="sm" disabled={readOnly} icon={<Pencil aria-hidden className={dsIcon.sm} />} onClick={() => setOpen({})} />
    </span>} />
    {open && !readOnly && <Dialog open onOpenChange={next => { if (!next) close(); }}>
      <DialogContent size="sm" className="settings-edit-dialog" title={title} onCloseAutoFocus={event => {
        event.preventDefault();
        pencil.current?.focus({ preventScroll: true });
      }}>
        <Form {...formProps} close={close} />
      </DialogContent>
    </Dialog>}
  </>;
}

export function EditTextDialog({ label, value, close, onSave }: { label: string; value: string; close: () => void; onSave: (next: string) => Promise<string | undefined> }) {
  const [draft, setDraft] = useState(value);
  const [problem, setProblem] = useState<string | undefined>();
  const [saving, setSaving] = useState(false);
  const next = draft.trim();
  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (saving) return;
    if (next === value) {
      close();
      return;
    }
    setSaving(true);
    const refusal = await onSave(next);
    if (refusal === undefined) {
      close();
      return;
    }
    setSaving(false);
    setProblem(refusal);
  };
  return <form onSubmit={event => { void submit(event); }} className="flex min-h-0 flex-col">
    <DialogBody>
      <div className="h-11">{problem && <FailureNotice form="row" sentence={problem.replace(/\.$/u, "")} />}</div>
      <Field label={label}><Input autoFocus readOnly={saving} aria-label={label} aria-invalid={!!problem} autoComplete="off" spellCheck={false} value={draft} onChange={event => {
      setDraft(event.target.value);
      setProblem(undefined);
    }} /></Field></DialogBody>
    <DialogFooter>
      <Button type="button" variant="secondary" onClick={close}>Cancel</Button>
      <Button type="submit" variant="primary" aria-disabled={saving || undefined} disabled={next === "" || next === value}>Save</Button>
    </DialogFooter>
  </form>;
}
