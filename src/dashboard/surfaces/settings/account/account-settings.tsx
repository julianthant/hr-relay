import { Pencil, Plus, RefreshCw, RotateCw, Trash2 } from "lucide-react";
import { useContext, useRef, useState, type FormEvent, type ReactNode, type RefObject } from "react";
import type { z } from "zod";
import { BodySection, Button, Dialog, DialogBody, DialogContent, DialogFooter, FailureNotice, Field, FormGroup, IconButton, Input, PageHeading, ResultRow, Skeleton, Tooltip } from "../../../ds/ui.js";
import type { SettingsExitGuard } from "../../../app/navigation/navigation-model.js";
import { FirstScreenRevealedContext } from "../../../app/startup/first-screen.js";
import { DashboardAccessContext } from "../../../state/client-context-model.js";
import { dsIcon } from "../../../ds/theme/tokens.js";
import { useToasts } from "../../../ds/primitives/toast-model.js";
import { operatorFailureSentence } from "../../../../models/failures/error-catalog.js";
import type { ProfileDetailsChangeRequestSchema, ProfileDetailsChangeResultSchema } from "../../../../models/profiles/public-profile.js";
import { formatInstantDate } from "../../../lib/date-format.js";
import { readBack } from "../../../app/commands/command-readback.js";
import { DuoKeyNameSchema, type DuoKeyChange } from "../../../../models/config/duo-credential-store.js";
import { DUO_SECURITY_TARGET } from "../preflight/preflight-remedy-model.js";
import { SettingsSearchTargetContext } from "../navigation/settings-search-target-model.js";
import { EditTextDialog, PencilRow } from "./account-pencil-rows.js";
import type { SettingsSaveProblemRow } from "../editor/settings-save-problem-model.js";
import { sendKeyChange, useDuoKeyList, useSetupStart, withPending, type DuoKeysPort, type KeyList, type PendingKey, type SecurityKey } from "./duo-key-change-model.js";

export interface AccountValues {
  readonly ucpathUsername?: string;
  readonly name?: string;
  readonly initials?: string;
  readonly timekeeper?: string;
  readonly timekeeperInitials?: string;
}
export interface AccountPage {
  readonly values: AccountValues;
  readonly returnFocus?: RefObject<boolean>;
  readonly checkingStart?: boolean;
  readonly duoNotSetUp?: boolean;
  readonly duoKeys?: DuoKeysPort;
  readonly onDuoSetup?: (present?: () => boolean, requestExit?: SettingsExitGuard) => Promise<string | undefined>;
  readonly details: (request: ProfileDetailsChangeRequest) => Promise<ProfileDetailsChangeResult>;
  readonly readAccount?: (signal?: AbortSignal) => Promise<AccountValues | undefined>;
}
export type ProfileDetailsChangeRequest = z.infer<typeof ProfileDetailsChangeRequestSchema>;
export type ProfileDetailsChangeResult = z.infer<typeof ProfileDetailsChangeResultSchema>;
function showsChange(request: ProfileDetailsChangeRequest, account: AccountValues | undefined): account is AccountValues {
  return account !== undefined && (request.name === undefined || account.name === `${request.name.firstName} ${request.name.lastName}`)
    && (request.initials === undefined || account.initials === request.initials)
    && (request.timekeeperName === undefined || account.timekeeper === request.timekeeperName)
    && (request.timekeeperInitials === undefined || account.timekeeperInitials === request.timekeeperInitials);
}
function Group({ label, children }: { label: string; children: ReactNode }) {
  return <BodySection title={label}><FormGroup label={label}>{children}</FormGroup></BodySection>;
}

export function AccountSettings({ page, saveProblem, ucpath, credentialsNotice, credentialsReady, deleteAccount }: {
  page: AccountPage; saveProblem: SettingsSaveProblemRow; credentialsReady?: boolean | "unknown"; ucpath: ReactNode; credentialsNotice?: ReactNode; deleteAccount: ReactNode }) {
  const { duoKeys, duoNotSetUp, onDuoSetup } = page;
  const access = useContext(DashboardAccessContext);
  const revealed = useContext(FirstScreenRevealedContext);
  const { target } = useContext(SettingsSearchTargetContext);
  const [saved, setSaved] = useState<{ readonly base: string; readonly values: AccountValues } | undefined>();
  const latest = useRef(new Map<string, object>());
  const base = JSON.stringify(page.values);
  const values = saved?.base === base ? saved.values : page.values;
  const save = async (request: ProfileDetailsChangeRequest, title: string): Promise<string | undefined> => {
    latest.current.set(title, request);
    saveProblem.clear();
    let result: ProfileDetailsChangeResult;
    try { result = await page.details(request); } catch { result = { state: "refused", code: "PROFILE_DETAILS_CHANGE_UNKNOWN" }; }
    if (latest.current.get(title) !== request) return;
    const field = request.timekeeperName === undefined ? "timekeeperInitials" : "timekeeper";
    const apply = (account: AccountValues) => setSaved(current => ({ base, values: {
      ...(current?.base === base ? current.values : values), [field]: account[field],
    } }));
    if (result.state === "changed") {
      apply(result.account);
      return;
    }
    if (result.code !== "PROFILE_DETAILS_CHANGE_UNKNOWN") return operatorFailureSentence(result.code);
    const read = page.readAccount;
    const served = read === undefined ? undefined : await readBack(read, account => showsChange(request, account));
    if (latest.current.get(title) !== request) return;
    if (served) apply(served);
    if (showsChange(request, served)) return;
    saveProblem.report({ key: `account-details-${title}`, tone: "danger", title: served ? `${title} not saved` : "Could not confirm the save" });
    return undefined;
  };
  const details = (label: string, value: string | undefined, request: (next: string) => ProfileDetailsChangeRequest, settingsPath?: string) => {
    const thing = label.toLowerCase();
    const row = <PencilRow label={label} shown={value ?? "Not set"} pencilLabel={`Edit ${thing}`} title={`Edit ${thing}`}
      Form={EditTextDialog} formProps={{ label, value: value ?? "", onSave: (next: string) => save(request(next), label) }} />;
    return settingsPath === undefined ? row : <div data-settings-path={settingsPath}>{row}</div>;
  };
  return <section className="settings-compact-page settings-account-page">
    <PageHeading title="Account" />
    <BodySection title="University access" className="settings-university-access">
      {credentialsNotice}
      {ucpath}
      <div ref={node => {
        if (!node || !revealed || target === DUO_SECURITY_TARGET || !page.returnFocus?.current) return;
        const row = node.querySelector<HTMLElement>(`[data-settings-path="${DUO_SECURITY_TARGET}"]`);
        if (!row) return;
        const active = document.activeElement;
        if (active !== document.body && active !== node.closest(".settings-takeover")) {
          page.returnFocus.current = false;
          return;
        }
        row.focus();
        if (document.activeElement === row) page.returnFocus.current = false;
      }}><FormGroup label="Duo security keys">
        {duoNotSetUp ? <div data-settings-path={DUO_SECURITY_TARGET} tabIndex={-1}><ResultRow label="Duo"
          description={credentialsReady === false ? "UCSD username and password required"
            : undefined}
          value={onDuoSetup && credentialsReady !== undefined ? <FirstDuoSetup key={access} ready={access === "installed" && credentialsReady === true}
            checking={page.checkingStart} begin={onDuoSetup} /> : "Not set up"} /></div>
          : <DuoSecurityKeys key={access} port={duoKeys} checking={page.checkingStart} onSetup={onDuoSetup} />}
      </FormGroup></div>
    </BodySection>
    <Group label="Workflow configuration">
      {details("Timekeeper name", values.timekeeper, timekeeperName => ({ timekeeperName }), "profile.displayName")}
      {details("Timekeeper initials", values.timekeeperInitials, timekeeperInitials => ({ timekeeperInitials }), "profile.initials")}
    </Group>
    {deleteAccount}
  </section>;
}
const focusDuoFailure = (node: HTMLSpanElement | null) => node?.focus();

function FirstDuoSetup({ ready, begin, checking }: { checking: boolean | undefined; ready: boolean; begin: NonNullable<AccountPage["onDuoSetup"]> }) {
  const { opening, failure, start } = useSetupStart(begin);
  const open = (button: HTMLButtonElement) => void start(() => ready && button.isConnected);
  return <span className="inline-flex items-center justify-end gap-3 whitespace-nowrap">
    {failure || checking ? <span role="alert" className="inline-flex h-7 items-center rounded-md border border-[var(--ds-border)] px-2 text-ui-muted">
      <span tabIndex={-1} ref={focusDuoFailure}>{failure ?? "Could not confirm setup"}</span>
      {checking && <IconButton label="Retry" variant="ghost" size="sm" disabled={!ready || opening} icon={<RotateCw className={dsIcon.sm} />} onClick={event => open(event.currentTarget)} />}
    </span> : <span>Not set up</span>}
    <Button variant="ghost" size="sm" disabled={!ready || opening || checking} onClick={event => open(event.currentTarget)}>{opening ? "Opening…" : "Set up Duo"}</Button>
  </span>;
}

type KeyDialog = { readonly owner: DuoKeysPort; readonly kind: DuoKeyChange["kind"]; readonly key: SecurityKey; readonly trigger: HTMLButtonElement };

function DuoRowValue({ problem, loaded, unavailable, failedRead, ready, setupRef, onSetup, onRetry, disabled }: {
  problem: ReactNode; loaded: boolean; unavailable: boolean; failedRead: boolean; ready: boolean;
  setupRef: RefObject<HTMLButtonElement | null>; onSetup: (() => void) | undefined; onRetry: () => void; disabled: boolean;
}) {
  return <span className="inline-flex max-w-full items-center justify-end gap-3">
    {problem ?? (loaded ? <span>{ready ? "Set up" : "Not set up"}</span>
      : unavailable ? <span>Duo keys unavailable</span>
      : <span role="status" aria-label="Loading Duo security keys"><Skeleton className="h-3 w-16" /></span>)}
    {loaded && onSetup !== undefined && <IconButton ref={setupRef} label={ready ? "Set up again" : "Set up"} variant="ghost" size="sm" disabled={disabled}
      icon={ready ? <RefreshCw aria-hidden className={dsIcon.sm} /> : <Plus aria-hidden className={dsIcon.sm} />} onClick={onSetup} />}
    {failedRead && <IconButton label="Retry" variant="ghost" size="sm" icon={<RotateCw aria-hidden className={dsIcon.sm} />} onClick={onRetry} />}
  </span>;
}

function DuoKeyRow({ securityKey, onSelect, disabled }: { securityKey: SecurityKey; disabled: boolean; onSelect: (kind: DuoKeyChange["kind"], trigger: HTMLButtonElement) => void }) {
  const name = securityKey.name ?? `Key ${securityKey.shortId}`;
  const used = securityKey.lastUsedAt === undefined ? "" : ` · Last used ${formatInstantDate(securityKey.lastUsedAt)}`;
  return <ResultRow label={<Tooltip content={name} whenCut variant="wrap"><span className="block min-w-0 truncate">{name}</span></Tooltip>}
    description={`Added ${formatInstantDate(securityKey.addedAt)}${used}`}
    value={<span className="inline-flex items-center gap-2">
      <IconButton label={`Rename ${name}`} variant="ghost" size="sm" disabled={disabled} icon={<Pencil aria-hidden className={dsIcon.sm} />} onClick={event => onSelect("rename", event.currentTarget)} />
      <IconButton label={`Remove ${name}`} variant="ghost" size="sm" disabled={disabled} icon={<Trash2 aria-hidden className={dsIcon.sm} />} onClick={event => onSelect("remove", event.currentTarget)} />
    </span>} />;
}

function UnclearDuoChange({ shown }: { shown: boolean }) {
  return shown ? <FailureNotice form="row" sentence="Duo change not confirmed; leave this profile as is" /> : null;
}

function selectedKey(selected: KeyDialog | undefined, port: DuoKeysPort | undefined, readOnly: boolean) {
  return !readOnly && selected?.owner === port ? selected : undefined;
}

function SetupFailure({ message, retry }: { message: string; retry?: () => void }) {
  return <span role="alert" className="inline-flex h-7 min-w-0 items-center rounded-md border border-[var(--ds-border)] px-2 text-ui-muted">
    <Tooltip content={message} whenCut variant="wrap"><span role="note" aria-label={message} tabIndex={0} className="truncate">{message}</span></Tooltip>
    {retry && <IconButton label="Retry" variant="ghost" size="sm" icon={<RotateCw className={dsIcon.sm} />} onClick={retry} />}
  </span>;
}

function keyState(list: KeyList | undefined, port: DuoKeysPort | undefined) {
  const state = list?.owner === port ? list : undefined;
  return { snapshot: state?.state === "ready" ? state.snapshot : undefined, failedRead: state?.state === "failed" };
}

function DuoSecurityKeys({ port, onSetup, checking }: { checking: boolean | undefined; port?: DuoKeysPort; onSetup?: AccountPage["onDuoSetup"] }) {
  const { queued, list, setList, currentOwner, refresh, unclear, setUnclear } = useDuoKeyList(port);
  const [selected, select] = useState<KeyDialog>();
  const readOnly = useContext(DashboardAccessContext) !== "installed";
  const row = useRef<HTMLDivElement>(null);
  const present = () => !readOnly && row.current?.isConnected === true;
  const setup = useRef<HTMLButtonElement>(null);
  const { toast } = useToasts();
  const [pending, setPending] = useState<readonly PendingKey[]>([]);
  const { snapshot, failedRead } = keyState(list, port);
  const dialog = selectedKey(selected, port, readOnly);
  const saving = pending.filter(change => change.owner === port);
  const keys = withPending(snapshot?.keys ?? [], saving);
  const change = (next: PendingKey, shownRevision: number): void => {
    const before = saving.length > 0 ? queued.current : Promise.resolve(shownRevision);
    setPending(current => [...current, next]);
    queued.current = before.then(revision => present() ? sendKeyChange(next, revision, { currentOwner, setList, refresh, setUnclear, toast }) : revision)
      .finally(() => setPending(current => current.filter(item => item !== next)));
  };
  const { failure, opening, start } = useSetupStart(onSetup);
  const openSetup = onSetup && (() => void start(present));
  return <>
    <UnclearDuoChange shown={unclear} />
    <div ref={row} data-settings-path={DUO_SECURITY_TARGET} tabIndex={-1}><ResultRow label="Duo" value={<DuoRowValue loaded={snapshot !== undefined} unavailable={failedRead || port === undefined}
      problem={failure || checking ? <SetupFailure message={failure ?? "Could not confirm setup"} retry={checking ? openSetup : undefined} /> : null}
      failedRead={failedRead} ready={keys.length > 0} setupRef={setup} onSetup={openSetup} onRetry={refresh} disabled={readOnly || opening || !!checking} />} /></div>
    {port !== undefined && keys.map(key => <DuoKeyRow key={key.id} securityKey={key} disabled={readOnly} onSelect={(kind, trigger) => select({ owner: port, kind, key, trigger })} />)}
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
