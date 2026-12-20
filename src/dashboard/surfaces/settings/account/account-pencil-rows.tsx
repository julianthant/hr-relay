import { Pencil } from "lucide-react";
import { useContext, useRef, useState, type ComponentType, type FormEvent } from "react";
import type { z } from "zod";
import { Button, Dialog, DialogBody, DialogContent, DialogFooter, Field, IconButton, Input, ResultRow, SecretField } from "../../../ds/ui.js";
import { DashboardAccessContext } from "../../../state/client-context-model.js";
import { dsIcon } from "../../../ds/theme/tokens.js";
import { useToasts } from "../../../ds/primitives/toast-model.js";
import type { ErrorCatalogCode } from "../../../../models/failures/error-catalog.js";
import { isRelayUsername, RELAY_SIGN_IN_FIELD_MAX, type ProfileLoginChangeResultSchema } from "../../../../models/profiles/public-profile.js";
import { readBack } from "../../../app/commands/command-readback.js";
import { useSavedDialog, type Save } from "./account-settings-model.js";

export type ProfileLoginChangeResult = z.infer<typeof ProfileLoginChangeResultSchema>;
export interface RelayLogin {
  readonly username: string | undefined;
  readonly changePassword: (request: { currentPassword: string; newPassword: string }) => Promise<ProfileLoginChangeResult>;
  readonly changeUsername: (request: { currentPassword: string; newUsername: string }) => Promise<ProfileLoginChangeResult>;
  readonly readUsername?: (signal?: AbortSignal) => Promise<string | undefined>;
}

type Close = Readonly<{ close: () => void }>;

export function PencilRow<P extends object>({ label, description, shown, pencilLabel, title, Form, formProps }: {
  label: string; description?: string; shown: string; pencilLabel: string; title: string;
  Form: ComponentType<P & Close>; formProps: P;
}) {
  const [open, setOpen] = useState(false);
  const readOnly = useContext(DashboardAccessContext) !== "installed";
  if (readOnly && open) setOpen(false);
  const pencil = useRef<HTMLButtonElement>(null);
  const close = (): void => setOpen(false);
  return <>
    <ResultRow label={label} description={description} value={<span className="inline-flex items-center justify-end gap-3">
      <span className="text-ui-primary">{shown}</span>
      <IconButton ref={pencil} type="button" label={pencilLabel} variant="ghost" size="sm" disabled={readOnly} icon={<Pencil aria-hidden className={dsIcon.sm} />} onClick={() => setOpen(true)} />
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
    <DialogBody><Field label={label} error={problem}><Input autoFocus aria-label={label} autoComplete="off" spellCheck={false} value={draft} onChange={event => {
      setDraft(event.target.value);
      setProblem(undefined);
    }} /></Field></DialogBody>
    <DialogFooter>
      <Button type="button" variant="secondary" onClick={close}>Cancel</Button>
      <Button type="submit" variant="primary" disabled={next === "" || next === value || saving}>Save</Button>
    </DialogFooter>
  </form>;
}

type Kind = "username" | "password";
const LABEL: Record<Kind, string> = { username: "Relay username", password: "Relay password" };

export function RelayLoginRows({ login }: { login: RelayLogin }) {
  const { toast } = useToasts();
  const [changedUsername, setChangedUsername] = useState<string | undefined>();
  const username = changedUsername ?? login.username;
  const apply = async (kind: Kind, currentPassword: string, next: string): Promise<ErrorCatalogCode | undefined> => {
    let result: ProfileLoginChangeResult;
    try {
      result = kind === "password" ? await login.changePassword({ currentPassword, newPassword: next }) : await login.changeUsername({ currentPassword, newUsername: next });
    } catch { result = { state: "unknown", code: "PROFILE_LOGIN_CHANGE_UNKNOWN" }; }
    const key = `account-${kind}`;
    if (result.state === "changed") {
      if (kind === "username") setChangedUsername(next);
      toast({ key, tone: "success", title: `${LABEL[kind]} changed`, duration: 3000 });
      return undefined;
    }
    if (result.state === "refused") return result.code;
    if (kind === "username" && login.readUsername !== undefined) {
      const read = login.readUsername;
      const served = await readBack(read, now => now === next);
      if (served === next) {
        setChangedUsername(next);
        return undefined;
      }
      toast({ key, tone: "danger", title: served === undefined ? `${LABEL[kind]} change not confirmed` : `${LABEL[kind]} not changed` });
      return undefined;
    }
    toast({ key, tone: "danger", title: `${LABEL[kind]} change not confirmed` });
    return undefined;
  };
  return <>
    <PencilRow label="Username" shown={username ?? "Shown after your next sign-in"} pencilLabel="Edit username" title="Edit username"
      Form={UsernameDialog} formProps={{ onSave: (current: string, next: string) => apply("username", current, next) }} />
    <PencilRow label="Password" shown="••••••••" pencilLabel="Change Relay password" title="Change password"
      Form={PasswordDialog} formProps={{ onSave: (current: string, next: string) => apply("password", current, next) }} />
  </>;
}

function UsernameDialog({ close, onSave }: { close: () => void; onSave: Save }) {
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [problem, setProblem] = useState<string | undefined>();
  const saved = useSavedDialog(close, onSave);
  const submit = (event: FormEvent): void => {
    event.preventDefault();
    if (!isRelayUsername(next)) {
      setProblem("Use one @ucsd.edu email with no spaces.");
      return;
    }
    void saved.run(current, next);
  };
  return <form autoComplete="off" onSubmit={submit} className="flex min-h-0 flex-col">
    <DialogBody className="flex flex-col gap-3">
      <Field label="Current password" error={saved.onCurrent}><SecretField label="Current password" name="currentPassword" autoFocus required maxLength={1024} autoComplete="current-password" value={current} onChange={event => {
        setCurrent(event.target.value);
        saved.clear();
      }} /></Field>
      <Field label="New username" error={problem ?? saved.onNew}><Input type="text" name="newUsername" required maxLength={RELAY_SIGN_IN_FIELD_MAX} spellCheck={false} autoComplete="username" value={next} onChange={event => {
        setNext(event.target.value);
        setProblem(undefined);
        saved.clear();
      }} /></Field>
    </DialogBody>
    <DialogFooter>
      <Button type="button" variant="secondary" onClick={close}>Cancel</Button>
      <Button type="submit" variant="primary" disabled={current === "" || next.trim() === "" || saved.saving}>Save</Button>
    </DialogFooter>
  </form>;
}

function PasswordDialog({ close, onSave }: { close: () => void; onSave: Save }) {
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [again, setAgain] = useState("");
  const saved = useSavedDialog(close, onSave);
  const mismatch = again !== "" && again !== next;
  const submit = (event: FormEvent): void => {
    event.preventDefault();
    void saved.run(current, next);
  };
  return <form autoComplete="off" onSubmit={submit} className="flex min-h-0 flex-col">
    <DialogBody className="flex flex-col gap-3">
      <Field label="Current password" error={saved.onCurrent}><SecretField label="Current password" name="currentPassword" autoFocus maxLength={1024} autoComplete="current-password" value={current} onChange={event => {
        setCurrent(event.target.value);
        saved.clear();
      }} /></Field>
      <Field label="New password" error={saved.onNew}><SecretField label="New password" name="newPassword" maxLength={RELAY_SIGN_IN_FIELD_MAX} autoComplete="new-password" value={next} onChange={event => {
        setNext(event.target.value);
        saved.clear();
      }} /></Field>
      <Field label="Confirm new password" error={mismatch ? "The passwords don’t match." : undefined}>
        <SecretField label="Confirm new password" name="confirmPassword" maxLength={RELAY_SIGN_IN_FIELD_MAX} autoComplete="new-password" value={again}
          onChange={event => setAgain(event.target.value)} />
      </Field>
    </DialogBody>
    <DialogFooter>
      <Button type="button" variant="secondary" onClick={close}>Cancel</Button>
      <Button type="submit" variant="primary" disabled={current === "" || next === "" || next !== again || saved.saving}>Save</Button>
    </DialogFooter>
  </form>;
}
