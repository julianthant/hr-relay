import { useContext, useId, useRef, useState, type KeyboardEvent, type RefObject } from "react";
import { Check, ExternalLink, Pencil, RotateCw, Trash2, TriangleAlert, Unplug, X, type LucideIcon } from "lucide-react";
import { BodySection, Button, ButtonLink, ConfirmDialog, FormGroup, IconButton, Input, ResultRow, SegmentedChoice, Skeleton, Tooltip } from "../../../ds/ui.js";
import { useToasts } from "../../../ds/primitives/toast-model.js";
import { DashboardAccessContext } from "../../../state/client-context-model.js";
import { dsIcon } from "../../../ds/theme/tokens.js";
import { LoadingRegion, SkeletonText } from "../../shared/loading/loading.js";
import { type AssistantAccessView } from "../../../../models/dashboard/chatgpt-account.js";
import { renewalRefused, useAccountActions, type AccountActions, type PendingAction } from "./chatgpt-account-actions-model.js";
import { useAssistantKey, type AssistantKeyEntry } from "./assistant-api-key-model.js";
import { CHATGPT_USAGE_URL, ChatGptAccountContext, useAssistantAccess, useChatGptAccount, type ChatGptAccountPort, type ChatGptAccountSnapshot } from "./chatgpt-account-model.js";

const FIT = "!grid-cols-[fit-content(50%)_minmax(0,1fr)] [&_.ds-result-row-value]:max-w-full [&_.ds-result-row-value]:min-w-0";

const ICONS = "inline-flex shrink-0 items-center gap-2";

type Failure = readonly [sentence: string, retry: () => void, named?: boolean];

function accountFailure(account: ChatGptAccountSnapshot, port: ChatGptAccountPort, { error, disconnectError, disconnect, signIn }: AccountActions, held: boolean): Failure | undefined {
  const refresh = () => { void port.refresh?.(); };
  if (disconnectError !== undefined) return [disconnectError, disconnect, true];
  if (port.getResource?.().state === "uncertain") return ["Could not check ChatGPT", refresh, true];
  const checkFailed = account.state === "unavailable" && account.account === undefined && port.getResource?.().state !== "refused";
  if (error !== undefined) return [error, signIn, checkFailed];
  if (account.state !== "unavailable") return undefined;
  if (checkFailed) return ["Could not check ChatGPT", refresh, true];
  return [account.message, held ? refresh : signIn];
}

const ACCOUNT_STATUS = {
  "signing-in": "Finish in your browser",
  "sign-in-expired": "Sign-in expired",
  expired: "Session expired",
} as const;

function accountStatus(account: Exclude<ChatGptAccountSnapshot, { state: "loading" }>) {
  if (account.state === "unavailable" || account.state === "signed-out") return null;
  if (account.state !== "connected") return <span className="shrink-0">{ACCOUNT_STATUS[account.state]}</span>;
  const shown = account.email || account.name, whole = `${account.name} ${account.email}`.trim();
  return <>
    <Tooltip content={whole} whenCut={whole === shown} variant="wrap"><span className="min-w-0 truncate">{shown}</span></Tooltip>
    {account.planUsage !== "enabled" && <span className="shrink-0 text-[color:var(--ds-fg)]">{account.planUsage === "limit-reached" ? "Usage limit reached" : "No plan access"}</span>}
  </>;
}

function rowAlert(sentence: string | undefined) {
  return sentence !== undefined && <span role="alert" className="ml-3 inline-flex rounded-md border border-[var(--ds-border)] px-2 text-ui-muted">{sentence}</span>;
}

function iconLink(label: string, href: string, readOnly: boolean) {
  const icon = <ExternalLink aria-hidden className={dsIcon.sm} />;
  return readOnly ? <IconButton label={label} variant="ghost" size="sm" disabled icon={icon} />
    : <Tooltip content={label}><ButtonLink variant="ghost" size="sm" className="w-6 rounded-[6px] px-0 text-[color:var(--ds-fg-muted)]" aria-label={label}
      href={href} target="_blank" rel="noopener noreferrer" icon={icon} /></Tooltip>;
}

function accountRow(account: ChatGptAccountSnapshot, port: ChatGptAccountPort, actions: AccountActions, readOnly: boolean) {
  if (account.state === "loading" && readOnly) return <ResultRow label="ChatGPT" value={<Button variant="ghost" size="sm" disabled>Connect</Button>} />;
  if (account.state === "loading") {
    const control = <Skeleton className="h-[var(--ds-h-body-control)] w-48 rounded-[var(--ds-radius-body-control)]" />;
    return <LoadingRegion label="Loading ChatGPT account">
      <ResultRow className={FIT} label={<SkeletonText className="w-20" />} value={control} />
    </LoadingRegion>;
  }
  const { pending, error, disconnectError, signIn } = actions, refused = renewalRefused(account);
  const [displayed, code] = account.state === "unavailable" ? [account.account ?? account, account.code ?? ""] : [account, undefined];
  const held = displayed !== account && displayed.state !== "signed-out";
  const ended = () => (error ?? disconnectError) === undefined && (code === undefined || refused || code === "CHATGPT_ACCOUNT_EXPIRED");
  const expired = displayed.state === "expired" && ended();
  const plan = displayed.state === "connected" ? displayed.planUsage : undefined;
  const signingIn = displayed.state === "signing-in";
  const failure = expired ? undefined : accountFailure(account, port, actions, held);
  const erroring = failure !== undefined && plan === undefined && !signingIn;
  const blocked = () => readOnly || pending !== undefined || expired && actions.checking;
  const button = (label: string, Icon: LucideIcon, onClick: () => void, action?: PendingAction) => <IconButton label={label} variant="ghost" size="sm"
    data-destructive={action === "sign-out" || undefined} disabled={blocked()} loading={action !== undefined && pending === action}
    icon={<Icon aria-hidden className={dsIcon.sm} />} onClick={onClick} />;
  const sentence = () => failure !== undefined && erroring && !failure[2] ? "ChatGPT unavailable" : failure?.[0];
  const connect = () => {
    if (signingIn || erroring || !expired && (held || plan !== undefined && plan !== "disabled")) return null;
    return <Button variant="ghost" size="sm" disabled={blocked()} loading={pending === "sign-in"}
      onClick={refused ? () => actions.confirm("sign-in") : signIn}>
      {expired ? "Reconnect" : displayed.state === "sign-in-expired" ? "Sign in" : "Connect"}
    </Button>;
  };
  const recovery = () => <>
    {plan !== undefined && plan !== "disabled" && iconLink("Manage usage", CHATGPT_USAGE_URL, readOnly)}
    {failure !== undefined && (erroring || held) && button("Retry", RotateCw, failure[1])}
    {displayed.state === "signing-in" && <>
      {displayed.authorizationUrl !== undefined && iconLink("Reopen sign-in page", displayed.authorizationUrl, readOnly)}
      {button("Cancel", X, actions.cancel, "cancel")}
    </>}
  </>;
  const session = () => <>
    {connect()}
    {(plan !== undefined && displayed === account || expired && refused) && button("Disconnect", Unplug, () => actions.confirm("sign-out"), "sign-out")}
  </>;
  return <ResultRow className={FIT} label={<>ChatGPT{rowAlert(sentence())}</>}
    value={<div className="flex min-w-0 max-w-full items-center justify-end gap-3">
      {!erroring && accountStatus(displayed)}
      <span className={ICONS}>{recovery()}{session()}</span>
    </div>} />;
}

const SAVED_KEY = "••••••••";

function KeyField({ entry, disabled, notice }: { entry: AssistantKeyEntry; disabled: boolean; notice: string }) {
  const input = useRef<HTMLInputElement>(null);
  const submit = () => {
    const field = input.current, key = field?.value.trim() ?? "";
    if (field === null || key === "") return;
    field.value = "";
    entry.save(key);
  };
  const escape = (event: KeyboardEvent<HTMLInputElement>) => {
    if (!entry.entering && event.currentTarget.value === "") return;
    event.preventDefault();
    event.currentTarget.value = "";
    entry.cancel();
  };
  const checking = entry.pending === "save";
  return <>
    <div className="w-64 min-w-0">
      <Input ref={input} type="password" aria-label="API key" aria-invalid={entry.refused || undefined}
        aria-describedby={entry.error === undefined ? undefined : notice} autoComplete="new-password" spellCheck={false}
        autoFocus={entry.saved} disabled={disabled} onChange={entry.typed} placeholder={checking ? SAVED_KEY : undefined}
        onKeyDown={event => {
          if (event.key === "Enter") submit();
          else if (event.key === "Escape") escape(event);
        }} />
    </div>
    <span className={ICONS}>
      <IconButton label={checking ? "Checking API key" : "Save API key"} variant="ghost" size="sm" disabled={disabled} loading={checking}
        icon={<Check aria-hidden className={dsIcon.sm} />} onClick={submit} />
      {entry.saved && <IconButton label="Cancel" variant="ghost" size="sm" disabled={disabled} icon={<X aria-hidden className={dsIcon.sm} />} onClick={entry.cancel} />}
    </span>
  </>;
}

function keyNotice(sentence: string | undefined, live: "status" | "alert", id?: string) {
  return sentence !== undefined && <span key={live} id={id} role={live} className="flex items-start gap-1.5">
    <TriangleAlert aria-hidden className="mt-0.5 size-3.5 shrink-0 text-ui-muted" />
    <span className="min-w-0 [overflow-wrap:anywhere]">{sentence}</span>
  </span>;
}

function AssistantKeyRow({ entry, readOnly }: { entry: AssistantKeyEntry; readOnly: boolean }) {
  const disabled = readOnly || entry.pending !== undefined, notice = useId();
  return <>
    <ResultRow label="API key" description={keyNotice(entry.error ?? entry.problem, entry.error === undefined ? "status" : "alert", notice)}
      value={<div className="flex min-w-0 max-w-full items-center justify-end gap-3">
        {entry.editing ? <KeyField entry={entry} disabled={disabled} notice={notice} /> : <>
          {entry.saved && <span>{SAVED_KEY}</span>}
          <span className={ICONS}>
            {entry.saved && <IconButton label="Edit API key" variant="ghost" size="sm" disabled={disabled}
              icon={<Pencil aria-hidden className={dsIcon.sm} />} onClick={() => entry.enter(true)} />}
            <IconButton label="Remove API key" variant="ghost" size="sm" data-destructive disabled={disabled} loading={entry.pending === "remove"}
              icon={<Trash2 aria-hidden className={dsIcon.sm} />} onClick={() => entry.setConfirming(true)} />
          </span>
        </>}
      </div>} />
    <ConfirmDialog open={!readOnly && entry.confirming} onOpenChange={entry.setConfirming} title="Remove API key?"
      description="The Assistant goes back to Subscription." confirmLabel="Remove" destructive onConfirm={entry.remove} onCloseAutoFocus={entry.questionClosed} />
  </>;
}

function AssistantAccessRow({ access, entry, port, mounted, readOnly }: {
  access: AssistantAccessView; entry: AssistantKeyEntry; port: ChatGptAccountPort; mounted: RefObject<boolean>; readOnly: boolean;
}) {
  const { toast } = useToasts();
  const [accessDraft, setAccessDraft] = useState<AssistantAccessView["mode"]>();
  const [accessError, setAccessError] = useState(false);
  const busy = entry.pending !== undefined || accessDraft !== undefined;
  const choose = (choice: AssistantAccessView["mode"]) => {
    if (readOnly || busy) return;
    entry.enter(choice === "api-key" && !access.apiKeyAvailable);
    if (choice === access.mode || choice === "api-key" && !access.apiKeyAvailable || port.chooseAssistantAccess === undefined) return;
    setAccessDraft(choice);
    setAccessError(false);
    void port.chooseAssistantAccess(choice).then(() => {
      if (mounted.current) toast({ tone: "success", title: choice === "subscription" ? "Connection saved until Relay restarts" : "Saved Connection" });
    }, () => {
      if (mounted.current) { setAccessError(true); void port.refresh?.(); }
    }).finally(() => { if (mounted.current) setAccessDraft(undefined); });
  };
  const problem = entry.shown || entry.problem === undefined ? undefined : "Relay cannot use the API key file or its folder";
  return <ResultRow label={<>Connection{accessError && rowAlert("Could not confirm the change")}</>} description={!accessError && keyNotice(problem, "status")}
    value={<SegmentedChoice hideLabel label="Connection" busy={busy} disabled={readOnly}
      value={accessDraft ?? (entry.pending === "remove" ? "subscription" : entry.shown ? "api-key" : access.mode)}
      options={[{ value: "subscription", label: "Subscription" }, { value: "api-key", label: "API key" }]} onChange={choose} />} />;
}

function disconnectEffect(account: ChatGptAccountSnapshot) {
  if (renewalRefused(account)) return "This copy cannot renew the expired session. Connect again afterwards.";
  return "Assistant and OCR stop until you sign in.";
}

export function ChatGptAccountSettings({ port: override, grouped = false }: { port?: ChatGptAccountPort; grouped?: boolean }) {
  const contextPort = useContext(ChatGptAccountContext);
  const port = override ?? contextPort;
  const readOnly = useContext(DashboardAccessContext) !== "installed";
  const access = useAssistantAccess(port, !readOnly);
  const entry = useAssistantKey(port, access, readOnly);
  const account = useChatGptAccount(port, !readOnly, !entry.shown);
  const [actions, confirming, setConfirming, region, actionFocus, mounted] = useAccountActions(port, account, readOnly);
  const closeQuestion = () => setConfirming(undefined);
  const returnFocus = () => actionFocus.current?.focus();
  const rows = <>
    {access !== undefined && <div ref={entry.connection} className="settings-compact-row">
      <AssistantAccessRow access={access} entry={entry} port={port} mounted={mounted} readOnly={readOnly} />
    </div>}
    {entry.shown ? <div ref={entry.row} data-settings-path="chatgpt.account" className="settings-compact-row"><AssistantKeyRow entry={entry} readOnly={readOnly} /></div>
      : <div ref={region} data-settings-path="chatgpt.account" className="settings-compact-row"
        onFocusCapture={event => { if (event.target instanceof HTMLElement) actionFocus.current = event.target; }}>
        {accountRow(account, port, actions, readOnly)}
      </div>}
  </>;
  const content = <>
    {grouped ? rows : <FormGroup label="ChatGPT">{rows}</FormGroup>}
    <ConfirmDialog open={!readOnly && confirming === "sign-in"} onOpenChange={closeQuestion} title="Reconnect ChatGPT?"
      description="This disconnects the expired session, then opens ChatGPT sign-in." confirmLabel="Reconnect"
      onConfirm={actions.signIn} onCloseAutoFocus={returnFocus} />
    <ConfirmDialog open={!readOnly && confirming === "sign-out"} onOpenChange={closeQuestion} title="Disconnect ChatGPT?"
      description={disconnectEffect(account)} confirmLabel="Disconnect" destructive onConfirm={actions.disconnect} onCloseAutoFocus={returnFocus} />
  </>;
  return grouped ? content : <BodySection title="ChatGPT">{content}</BodySection>;
}
