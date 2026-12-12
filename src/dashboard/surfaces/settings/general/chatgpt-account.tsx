import { useContext, useEffect, useRef, useState, type RefObject } from "react";
import { ExternalLink } from "lucide-react";
import { BodySection, Button, ButtonLink, ConfirmDialog, FormGroup, ResultRow, Select, Skeleton, dsIcon } from "../../../ds/ui.js";
import { LoadingRegion, SkeletonText } from "../../shared/loading/loading.js";
import { ERROR_CATALOG } from "../../../../models/failures/error-catalog.js";
import { AssistantAccessModeSchema, type AssistantAccessView } from "../../../../models/dashboard/chatgpt-account.js";
import { ASSISTANT_API_KEY_UNAVAILABLE, CHATGPT_USAGE_URL, ChatGptAccountContext, useAssistantAccess, useChatGptAccount, type ChatGptAccountPort, type ChatGptAccountSnapshot } from "./chatgpt-account-model.js";

const FIT = "[&_.ds-result-row-value]:max-w-full [&_.ds-result-row-value]:min-w-0 [&_.ds-result-row-side]:max-w-full";

type Pending = "sign-in" | "cancel" | "sign-out";
type Account = ChatGptAccountSnapshot;
type Failure = { sentence: string; onClick: () => void };
type Actions = ReturnType<typeof useAccountActions>;

function useAccountActions(port: ChatGptAccountPort, accountState: Account["state"]) {
  const [pending, setPending] = useState<Pending>();
  const [error, setError] = useState<string>();
  const [confirming, setConfirming] = useState(false);
  const [disconnectError, setDisconnectError] = useState<string>();
  const [seenState, setSeenState] = useState(accountState);
  const mounted = useRef(false);
  const locked = useRef(false);
  const actionEpoch = useRef(0);
  const actionFocus = useRef<HTMLElement | null>(null);
  const region = useRef<HTMLDivElement>(null);
  if (seenState !== accountState) {
    setSeenState(accountState);
    if (accountState === "signing-in" || accountState === "sign-in-expired") { locked.current = false; setPending(undefined); }
  }
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => {
    if (pending !== undefined) return;
    const previous = actionFocus.current;
    if (previous && !previous.isConnected && document.activeElement === document.body) {
      region.current?.querySelector<HTMLElement>("a,button:not([data-destructive])")?.focus();
    }
    actionFocus.current = null;
  }, [accountState, pending]);
  const begin = (action: Pending): number | undefined => {
    if (locked.current) return undefined;
    locked.current = true;
    setPending(action);
    setError(undefined);
    return ++actionEpoch.current;
  };
  const finish = (request: number) => {
    if (request !== actionEpoch.current) return;
    locked.current = false;
    if (mounted.current) setPending(undefined);
  };
  const perform = async (action: "sign-in" | "cancel") => {
    if (locked.current) return;
    actionFocus.current = document.activeElement instanceof HTMLElement && region.current?.contains(document.activeElement)
      ? document.activeElement : null;
    const request = begin(action);
    if (request === undefined) return;
    try {
      if (action === "sign-in") await port.signIn({ usePlan: true });
      else await port.cancelSignIn();
    } catch {
      if (mounted.current && request === actionEpoch.current) setError(action === "cancel"
        ? "Sign-in cancellation could not be confirmed. Try again."
        : ERROR_CATALOG.CHATGPT_CONNECT_FAILED.text);
    } finally { finish(request); }
  };
  const disconnect = async () => {
    setConfirming(false);
    const request = begin("sign-out");
    if (request === undefined) return;
    setDisconnectError(undefined);
    try {
      const code = await port.signOut();
      if (code !== undefined && mounted.current) setDisconnectError(ERROR_CATALOG[code === "CHATGPT_AUTH_UNAVAILABLE" ? "CHATGPT_DISCONNECT_FAILED" : code].text);
    } catch {
      if (mounted.current) setDisconnectError(ERROR_CATALOG.CHATGPT_DISCONNECT_FAILED.text);
    } finally { finish(request); }
  };
  return { pending, error, confirming, setConfirming, disconnectError, mounted, actionFocus, region, perform, disconnect };
}

function accountFailure(account: Account, port: ChatGptAccountPort, actions: Actions, flags: { expired: boolean; checkFailed: boolean; held: boolean }): Failure | undefined {
  const refresh = () => { void port.refresh?.(); };
  const signIn = () => { void actions.perform("sign-in"); };
  if (flags.expired) return undefined;
  if (actions.disconnectError !== undefined) return { sentence: actions.disconnectError, onClick: () => { void actions.disconnect(); } };
  if (actions.error !== undefined) return { sentence: actions.error, onClick: signIn };
  if (account.state !== "unavailable") return undefined;
  if (flags.checkFailed) return { sentence: "Couldn't check ChatGPT.", onClick: refresh };
  return { sentence: account.message, onClick: flags.held ? refresh : signIn };
}

function unavailableFlags(account: Account, port: ChatGptAccountPort) {
  if (account.state !== "unavailable") return { checkFailed: false, held: false, renewalRefused: false };
  return {
    checkFailed: account.account === undefined && port.getResource?.().state !== "refused",
    held: account.account !== undefined && account.account.state !== "signed-out",
    renewalRefused: account.code === "CHATGPT_RENEWAL_REFUSED",
  };
}

function accountFlags(account: Account, port: ChatGptAccountPort, actions: Actions) {
  const displayed = account.state === "unavailable" ? account.account ?? account : account;
  const { checkFailed, held, renewalRefused } = unavailableFlags(account, port);
  const expired = displayed.state === "expired" && actions.error === undefined && actions.disconnectError === undefined
    && (account.state !== "unavailable" || renewalRefused || account.code === "CHATGPT_ACCOUNT_EXPIRED");
  return { displayed, renewalRefused, expired, checkFailed, held, signingIn: displayed.state === "signing-in", signInExpired: displayed.state === "sign-in-expired" };
}

type Flags = ReturnType<typeof accountFlags>;

function ConnectedDescription({ name, email, plan }: { name: string; email: string; plan: "enabled" | "disabled" | "limit-reached" }) {
  return <><span className="flex min-w-0 items-baseline gap-2"><span className="truncate" title={name}>{name}</span>{email !== "" && <span className="min-w-0 truncate text-[color:var(--ds-fg-muted)]" title={email}>{email}</span>}</span>{plan !== "enabled" && <span className="block">{plan === "limit-reached" ? "Usage limit reached" : "ChatGPT plan access not enabled"}</span>}</>;
}

function AccountDescription({ flags }: { flags: Flags }) {
  const { displayed } = flags;
  if (displayed.state === "connected") return <ConnectedDescription name={displayed.name} email={displayed.email} plan={displayed.planUsage} />;
  if (flags.signingIn) return "Finish signing in to ChatGPT in your browser.";
  if (flags.signInExpired) return "Your sign-in attempt expired. Sign in to try again.";
  if (flags.expired) return flags.renewalRefused ? "Reconnect not allowed on this copy" : "Session expired";
  return "Not connected";
}

function RecoveryButtons({ flags, failure, erroring, actions }: { flags: Flags; failure: Failure | undefined; erroring: boolean; actions: Actions }) {
  const { displayed } = flags;
  const busy = actions.pending !== undefined;
  return <>
    {failure !== undefined && (erroring || flags.held) && <Button variant="secondary" disabled={busy} onClick={failure.onClick}>Retry</Button>}
    {flags.signingIn && <>
      {"authorizationUrl" in displayed && displayed.authorizationUrl !== undefined && <ButtonLink variant="secondary" href={displayed.authorizationUrl} target="_blank" rel="noopener noreferrer">Reopen sign-in page</ButtonLink>}
      <Button variant="secondary" disabled={busy} loading={actions.pending === "cancel"} onClick={() => { void actions.perform("cancel"); }}>Cancel</Button>
    </>}
  </>;
}

function offersConnect(flags: Flags, erroring: boolean, plan: "enabled" | "disabled" | "limit-reached" | undefined): boolean {
  if (flags.signingIn || erroring || flags.renewalRefused) return false;
  return flags.expired || !flags.held && (plan === undefined || plan === "disabled");
}

function connectLabel(flags: Flags): string {
  if (flags.expired) return "Reconnect";
  return flags.signInExpired ? "Sign in" : "Connect";
}

function SessionButtons({ account, flags, erroring, actions }: { account: Account; flags: Flags; erroring: boolean; actions: Actions }) {
  const plan = flags.displayed.state === "connected" ? flags.displayed.planUsage : undefined;
  const connected = plan !== undefined;
  const busy = actions.pending !== undefined;
  const disconnectable = connected && account.state === "connected" || flags.expired && flags.renewalRefused;
  return <>
    {connected && plan !== "disabled" && <ButtonLink variant="secondary" href={CHATGPT_USAGE_URL} target="_blank" rel="noopener noreferrer" iconAfter={<ExternalLink aria-hidden className={dsIcon.sm} />}>Manage usage</ButtonLink>}
    {disconnectable && <Button variant="secondary" data-destructive disabled={busy} loading={actions.pending === "sign-out"} onClick={() => actions.setConfirming(true)}>Disconnect</Button>}
    {offersConnect(flags, erroring, plan) && <Button variant="secondary" disabled={busy} loading={actions.pending === "sign-in"} onClick={() => { void actions.perform("sign-in"); }}>{connectLabel(flags)}</Button>}
  </>;
}

function AccountRow({ account, port, actions }: { account: Account; port: ChatGptAccountPort; actions: Actions }) {
  if (account.state === "loading") {
    return <LoadingRegion label="Loading ChatGPT account"><ResultRow className={FIT} controlWidth="wide" label={<SkeletonText className="w-40" />} description={<SkeletonText className="w-60" />} value={<Skeleton className="h-[var(--ds-h-body-control)] w-48 rounded-[var(--ds-radius-body-control)]" />} /></LoadingRegion>;
  }
  const flags = accountFlags(account, port, actions);
  const failure = accountFailure(account, port, actions, flags);
  const erroring = failure !== undefined && flags.displayed.state !== "connected" && !flags.signingIn;
  const sentence = erroring && !flags.checkFailed && actions.disconnectError === undefined ? "ChatGPT unavailable" : failure?.sentence;
  const status = sentence === undefined ? undefined : <span role="alert" className="block truncate text-[color:var(--ds-danger)]" title={sentence}>{sentence}</span>;
  const description = <AccountDescription flags={flags} />;
  return <ResultRow className={FIT} controlWidth="wide" label="ChatGPT" description={erroring ? status : status === undefined ? description : <span className="flex min-w-0 flex-col gap-1">{description}{status}</span>}
    value={<div className="flex min-w-0 max-w-full items-center justify-end gap-3">
      <RecoveryButtons flags={flags} failure={failure} erroring={erroring} actions={actions} />
      <SessionButtons account={account} flags={flags} erroring={erroring} actions={actions} />
    </div>} />;
}

function AssistantAccessRow({ access, port, mounted }: { access: AssistantAccessView; port: ChatGptAccountPort; mounted: RefObject<boolean> }) {
  const [accessDraft, setAccessDraft] = useState<AssistantAccessView["mode"]>();
  const [accessError, setAccessError] = useState(false);
  const choose = (value: string) => {
    const choice = AssistantAccessModeSchema.parse(value);
    if (choice === access.mode || accessDraft !== undefined || port.chooseAssistantAccess === undefined) return;
    setAccessDraft(choice);
    setAccessError(false);
    void port.chooseAssistantAccess(choice).catch(() => {
      if (mounted.current) { setAccessError(true); void port.refresh?.(); }
    }).finally(() => { if (mounted.current) setAccessDraft(undefined); });
  };
  return <ResultRow label="Assistant access"
    description={<>{access.apiKeyAvailable ? "Resets when Relay restarts." : ASSISTANT_API_KEY_UNAVAILABLE}{accessError && <span role="alert" className="block">Couldn’t confirm the change.</span>}</>}
    value={<Select aria-label="Assistant access" value={accessDraft ?? access.mode} disabled={accessDraft !== undefined} onChange={event => choose(event.target.value)}>
      <option value="subscription">Subscription</option>
      <option value="api-key" disabled={!access.apiKeyAvailable}>API key</option>
    </Select>} />;
}

export function ChatGptAccountSettings({ port: override, grouped = false }: { port?: ChatGptAccountPort; grouped?: boolean }) {
  const contextPort = useContext(ChatGptAccountContext);
  const port = override ?? contextPort;
  const account = useChatGptAccount(port);
  const access = useAssistantAccess(port);
  const actions = useAccountActions(port, account.state);
  const accessRow = access === undefined ? null : <AssistantAccessRow access={access} port={port} mounted={actions.mounted} />;
  const row = <AccountRow account={account} port={port} actions={actions} />;
  const content = <>
    <div ref={actions.region} data-settings-path="chatgpt.account" onFocusCapture={event => { if (event.target instanceof HTMLElement) actions.actionFocus.current = event.target; }}>
      {grouped ? <>{accessRow}{row}</> : <FormGroup label="ChatGPT">{accessRow}{row}</FormGroup>}
    </div>
    <ConfirmDialog open={actions.confirming} onOpenChange={actions.setConfirming} title="Disconnect ChatGPT?" description={access?.mode === "api-key" ? "OCR stops until you sign in." : "Assistant and OCR stop until you sign in."} confirmLabel="Disconnect" destructive onConfirm={() => { void actions.disconnect(); }} />
  </>;
  return grouped ? content : <BodySection title="ChatGPT" description={access === undefined ? "Account the assistant signs in with." : undefined}>{content}</BodySection>;
}
