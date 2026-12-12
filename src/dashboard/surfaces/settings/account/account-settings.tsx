import { Pencil, Plus, RefreshCw, RotateCw, Trash2 } from "lucide-react";
import { useEffect, useRef, useState, type FormEvent, type ReactNode, type RefObject } from "react";
import type { z } from "zod";
import { BodySection, Button, Dialog, DialogBody, DialogContent, DialogFooter, Field, FormGroup, IconButton, Input, PageHeading, ResultRow, Skeleton, dsIcon, useToasts } from "../../../ds/ui.js";
import { operatorFailureSentence } from "../../../../models/failures/error-catalog.js";
import type { ProfileDetailsChangeRequestSchema, ProfileDetailsChangeResultSchema } from "../../../../models/profiles/public-profile.js";
import { formatDayTime, formatInstantDate } from "../../../lib/date-format.js";
import { readBack } from "../../../app/commands/command-readback.js";
import { DuoKeyNameSchema, type DuoKeyChange } from "../../../../models/config/duo-credential-store.js";
import { DUO_SECURITY_TARGET } from "../preflight/preflight-remedy-model.js";
import { EditTextDialog, PencilRow, RelayLoginRows, type RelayLogin } from "./account-pencil-rows.js";
import { sendKeyChange, withPending, type DuoKeysPort, type KeyList, type PendingKey, type SecurityKey } from "./duo-key-change-model.js";

export interface AccountValues {
  readonly ucpathUsername?: string;
  readonly name: string;
  readonly initials: string;
  readonly timekeeper: string;
  readonly timekeeperInitials: string;
  readonly lastSignedInAt: string;
  readonly username?: string | undefined;
}
export interface AccountPage { readonly values: AccountValues; readonly duoKeys?: DuoKeysPort; readonly onDuoSetup?: () => Promise<string | undefined>; readonly details: (request: ProfileDetailsChangeRequest) => Promise<ProfileDetailsChangeResult>; readonly readAccount?: (signal?: AbortSignal) => Promise<AccountValues | undefined>; readonly login: Omit<RelayLogin, "username"> }
export type ProfileDetailsChangeRequest = z.infer<typeof ProfileDetailsChangeRequestSchema>;
export type ProfileDetailsChangeResult = z.infer<typeof ProfileDetailsChangeResultSchema>;

function showsChange(request: ProfileDetailsChangeRequest, account: AccountValues | undefined): account is AccountValues {
  return account !== undefined && (request.name === undefined || account.name === `${request.name.firstName} ${request.name.lastName}`)
    && (request.initials === undefined || account.initials === request.initials)
    && (request.timekeeperName === undefined || account.timekeeper === request.timekeeperName)
    && (request.timekeeperInitials === undefined || account.timekeeperInitials === request.timekeeperInitials);
}

function Group({ label, description, notice, children }: { label: string; description?: string; notice?: ReactNode; children: ReactNode }) {
  return <BodySection title={label} description={description}>{notice !== undefined && <div className="my-[var(--ds-space-section)]">{notice}</div>}<FormGroup label={label}>{children}</FormGroup></BodySection>;
}

export function AccountSettings({ page, username, ucpath, credentialsNotice, deleteAccount }: { page: AccountPage; username: string | undefined; ucpath: ReactNode; credentialsNotice?: ReactNode; deleteAccount: ReactNode }) {
  const { duoKeys, onDuoSetup, login } = page;
  const [saved, setSaved] = useState<{ readonly base: string; readonly values: AccountValues } | undefined>();
  const base = JSON.stringify(page.values);
  const values = saved?.base === base ? saved.values : page.values;
  const { toast } = useToasts();
  const [read, setRead] = useState<AccountValues | undefined>();
  const readAccount = useRef(page.readAccount);
  useEffect(() => {
    let live = true;
    void readAccount.current?.().then(account => { if (live) setRead(account); }, () => undefined);
    return () => { live = false; };
  }, []);
  const save = async (request: ProfileDetailsChangeRequest, title: string): Promise<string | undefined> => {
    let result: ProfileDetailsChangeResult;
    try { result = await page.details(request); } catch { result = { state: "refused", code: "PROFILE_DETAILS_CHANGE_UNKNOWN" }; }
    if (result.state === "changed") { setSaved({ base, values: { ...values, ...result.account } }); return undefined; }
    if (result.code !== "PROFILE_DETAILS_CHANGE_UNKNOWN") return operatorFailureSentence(result.code);
    const read = page.readAccount;
    const served = read === undefined ? undefined : await readBack(read, account => showsChange(request, account));
    if (showsChange(request, served)) { setSaved({ base, values: { ...values, ...served } }); return undefined; }
    toast({ key: `account-details-${title}`, tone: "danger", title: `${title} not saved` });
    return undefined;
  };
  const details = (label: string, shown: string, request: (next: string) => ProfileDetailsChangeRequest, settingsPath?: string) => {
    const thing = label.toLowerCase();
    const row = <PencilRow label={label} shown={shown} pencilLabel={`Edit ${thing}`} title={`Edit ${thing}`}
      Form={EditTextDialog} formProps={{ label, value: shown, onSave: (next: string) => save(request(next), label) }} />;
    return settingsPath === undefined ? row : <div data-settings-path={settingsPath}>{row}</div>;
  };
  return <section className="settings-compact-page settings-account-page">
    <PageHeading title="Account" description="Sign-in details and protected workflow configuration." />
    <Group label="Relay account" description="How you sign in to Relay.">
      {details("Name", values.name, next => { const [firstName = "", ...rest] = next.split(/\s+/u); return { name: { firstName, lastName: rest.join(" ") } }; })}
      <RelayLoginRows login={{ ...login, username: read === undefined ? username : read.username }} />
      {details("Initials", values.initials, initials => ({ initials }))}
      <ResultRow label="Last signed in" value={<span className="text-ui-primary">{formatDayTime(values.lastSignedInAt)}</span>} />
    </Group>
    {ucpath}
    <Group label="Workflow configuration" description="Names workflows put on the forms they file." notice={credentialsNotice}>
      {details("Timekeeper name", values.timekeeper, timekeeperName => ({ timekeeperName }), "profile.displayName")}
      {details("Timekeeper initials", values.timekeeperInitials, timekeeperInitials => ({ timekeeperInitials }), "profile.initials")}
    </Group>
    <Group label="Security" description="Duo security keys for signing in.">
      <DuoSecurityKeys port={duoKeys} onSetup={onDuoSetup} />
    </Group>
    {deleteAccount}
  </section>;
}

type KeyDialog = { readonly owner: DuoKeysPort; readonly kind: DuoKeyChange["kind"]; readonly key: SecurityKey; readonly trigger: HTMLButtonElement };

function useDuoKeyList(port: DuoKeysPort | undefined) {
  const [list, setList] = useState<KeyList>();
  const [readAttempt, retry] = useState(0);
  const currentOwner = useRef<DuoKeysPort | undefined>(undefined);
  useEffect(() => {
    if (port === undefined) return;
    currentOwner.current = port;
    let cancelled = false;
    void port.read().then(snapshot => {
      if (!cancelled) setList({ owner: port, state: "ready", snapshot });
    }, () => {
      if (!cancelled) setList({ owner: port, state: "failed" });
    });
    return () => { cancelled = true; currentOwner.current = undefined; };
  }, [port, readAttempt]);
  const refresh = () => { setList(undefined); retry(value => value + 1); };
  return { list, setList, currentOwner, refresh };
}

function DuoRowValue({ loaded, unavailable, failedRead, ready, setupRef, onSetup, onRetry }: {
  loaded: boolean; unavailable: boolean; failedRead: boolean; ready: boolean;
  setupRef: RefObject<HTMLButtonElement | null>; onSetup: (() => void) | undefined; onRetry: () => void;
}) {
  return <span className="inline-flex items-center justify-end gap-3">
    {loaded ? null
      : unavailable ? <span>Duo keys unavailable</span>
      : <span role="status" aria-label="Loading Duo security keys"><Skeleton className="h-3 w-16" /></span>}
    {loaded && onSetup !== undefined && <IconButton ref={setupRef} label={ready ? "Set up again" : "Set up"} variant="ghost" size="sm"
      icon={ready ? <RefreshCw aria-hidden className={dsIcon.sm} /> : <Plus aria-hidden className={dsIcon.sm} />} onClick={onSetup} />}
    {failedRead && <IconButton label="Retry" variant="ghost" size="sm" icon={<RotateCw aria-hidden className={dsIcon.sm} />} onClick={onRetry} />}
  </span>;
}

function DuoKeyRow({ securityKey, onSelect }: { securityKey: SecurityKey; onSelect: (kind: DuoKeyChange["kind"], trigger: HTMLButtonElement) => void }) {
  const name = securityKey.name ?? `Key ${securityKey.shortId}`;
  const used = securityKey.lastUsedAt === undefined ? "" : ` · Last used ${formatInstantDate(securityKey.lastUsedAt)}`;
  return <ResultRow label={<span className="break-words">{name}</span>}
    description={`Added ${formatInstantDate(securityKey.addedAt)}${used}`}
    value={<span className="inline-flex items-center gap-2">
      <IconButton label={`Rename ${name}`} variant="ghost" size="sm" icon={<Pencil aria-hidden className={dsIcon.sm} />} onClick={event => onSelect("rename", event.currentTarget)} />
      <IconButton label={`Remove ${name}`} variant="ghost" size="sm" icon={<Trash2 aria-hidden className={dsIcon.sm} />} onClick={event => onSelect("remove", event.currentTarget)} />
    </span>} />;
}

function DuoSecurityKeys({ port, onSetup }: { port?: DuoKeysPort; onSetup?: () => Promise<string | undefined> }) {
  const { list, setList, currentOwner, refresh } = useDuoKeyList(port);
  const [selected, select] = useState<KeyDialog>();
  const setup = useRef<HTMLButtonElement>(null);
  const { toast } = useToasts();
  const [pending, setPending] = useState<readonly PendingKey[]>([]);
  const queued = useRef<Promise<number>>(Promise.resolve(0));
  const state = list?.owner === port ? list : undefined;
  const snapshot = state?.state === "ready" ? state.snapshot : undefined;
  const dialog = selected?.owner === port ? selected : undefined;
  const saving = pending.filter(change => change.owner === port);
  const keys = withPending(snapshot?.keys ?? [], saving);
  const change = (next: PendingKey, shownRevision: number): void => {
    const before = saving.length > 0 ? queued.current : Promise.resolve(shownRevision);
    setPending(current => [...current, next]);
    queued.current = before.then(revision => sendKeyChange(next, revision, { currentOwner, setList, refresh, toast })).finally(() => setPending(current => current.filter(item => item !== next)));
  };
  const openSetup = onSetup === undefined ? undefined : () => {
    void onSetup().then(failure => { if (failure !== undefined) toast({ tone: "danger", title: "Duo setup not opened", description: failure }); });
  };
  return <>
    <div data-settings-path={DUO_SECURITY_TARGET}><ResultRow label="Duo" value={<DuoRowValue loaded={snapshot !== undefined} unavailable={state?.state === "failed" || port === undefined}
      failedRead={state?.state === "failed"} ready={keys.length > 0} setupRef={setup} onSetup={openSetup} onRetry={refresh} />} /></div>
    {port !== undefined && keys.map(key => <DuoKeyRow key={key.id} securityKey={key} onSelect={(kind, trigger) => select({ owner: port, kind, key, trigger })} />)}
    {dialog !== undefined && snapshot !== undefined && <DuoKeyDialog active={dialog} close={() => select(current => current === dialog ? undefined : current)}
      focusFallback={() => setup.current?.focus({ preventScroll: true })} submit={name => change({ owner: dialog.owner, kind: dialog.kind, keyId: dialog.key.id, name }, snapshot.revision)} />}
  </>;
}

function DuoKeyDialog({ active, close, focusFallback, submit }: { active: KeyDialog; close: () => void; focusFallback: () => void;
  submit: (name: string) => void }) {
  const [draft, setDraft] = useState(active.key.name ?? "");
  const rename = active.kind === "rename";
  const name = draft.trim();
  const valid = !rename || name !== active.key.name && DuoKeyNameSchema.safeParse(name).success;
  const keyLabel = active.key.name ?? `Key ${active.key.shortId}`;
  const cancel = useRef<HTMLButtonElement>(null);
  const confirm = (event: FormEvent): void => {
    event.preventDefault();
    if (!valid) return;
    submit(name);
    close();
  };
  return <Dialog open onOpenChange={open => { if (!open) close(); }}>
    <DialogContent size="sm" title={rename ? "Rename security key" : "Remove security key?"}
      description={rename ? "Rename this key in Relay to match Duo." : undefined}
      onOpenAutoFocus={rename ? undefined : event => { event.preventDefault(); cancel.current?.focus(); }}
      onCloseAutoFocus={event => { event.preventDefault(); if (active.trigger.isConnected) active.trigger.focus({ preventScroll: true }); else focusFallback(); }}>
      <form onSubmit={confirm} className="flex min-h-0 flex-col">
        <DialogBody>{rename ? <Field label="Name"><Input autoFocus aria-label="Name" autoComplete="off" spellCheck={false}
          value={draft} maxLength={160} required onChange={event => setDraft(event.target.value)} /></Field>
          : <p className="break-words"><strong>{keyLabel}</strong> stays registered in Duo. To remove it there, open Manage Devices in Duo and remove the matching security key.</p>}</DialogBody>
        <DialogFooter>
          <Button ref={cancel} type="button" variant="secondary" onClick={close}>Cancel</Button>
          <Button type="submit" variant={rename ? "primary" : "danger"} disabled={!valid}>{rename ? "Save" : "Remove"}</Button>
        </DialogFooter>
      </form>
    </DialogContent>
  </Dialog>;
}
