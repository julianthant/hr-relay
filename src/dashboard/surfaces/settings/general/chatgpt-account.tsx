import { useContext, useState, type ReactNode, type RefObject } from "react";
import { ExternalLink } from "lucide-react";
import { BodySection, Button, ButtonLink, ConfirmDialog, FormGroup, ResultRow, Select, Skeleton } from "../../../ds/ui.js";
import { DashboardAccessContext } from "../../../state/client-context-model.js";
import { dsIcon } from "../../../ds/theme/tokens.js";
import { LoadingRegion, SkeletonText } from "../../shared/loading/loading.js";
import { AssistantAccessModeSchema, type AssistantAccessView } from "../../../../models/dashboard/chatgpt-account.js";
import { useAccountActions, type AccountActions, type PendingAction } from "./chatgpt-account-actions-model.js";
import { ASSISTANT_API_KEY_UNAVAILABLE, CHATGPT_USAGE_URL, ChatGptAccountContext, useAssistantAccess, useChatGptAccount, type ChatGptAccountPort, type ChatGptAccountSnapshot } from "./chatgpt-account-model.js";

const FIT = "[&_.ds-result-row-value]:max-w-full [&_.ds-result-row-value]:min-w-0 [&_.ds-result-row-side]:max-w-full";

type Failure = readonly [sentence: string, retry: () => void, named?: boolean];

function accountFailure(account: ChatGptAccountSnapshot, port: ChatGptAccountPort, { error, disconnectError, disconnect, signIn }: AccountActions, held: boolean): Failure | undefined {
  const refresh = () => { void port.refresh?.(); };
  if (disconnectError !== undefined) return [disconnectError, disconnect, true];
  const checkFailed = account.state === "unavailable" && account.account === undefined && port.getResource?.().state !== "refused";
  if (error !== undefined) return [error, signIn, checkFailed];
  if (account.state !== "unavailable") return undefined;
  if (checkFailed) return ["Couldn't check ChatGPT.", refresh, true];
  return [account.message, held ? refresh : signIn];
}

function accountRow(account: ChatGptAccountSnapshot, port: ChatGptAccountPort, actions: AccountActions, readOnly: boolean) {
  if (account.state === "loading" && readOnly) return <ResultRow label="ChatGPT" description="Connection changes are unavailable." value={<Button variant="secondary" disabled>Connect</Button>} />;
  if (account.state === "loading") {
    const control = <Skeleton className="h-[var(--ds-h-body-control)] w-48 rounded-[var(--ds-radius-body-control)]" />;
    return <LoadingRegion label="Loading ChatGPT account">
      <ResultRow className={FIT} controlWidth="wide" label={<SkeletonText className="w-40" />} description={<SkeletonText className="w-60" />} value={control} />
    </LoadingRegion>;
  }
  const { pending, error, disconnectError, signIn } = actions;
  const [displayed, code] = account.state === "unavailable" ? [account.account ?? account, account.code ?? ""] : [account, undefined];
  const renewalRefused = code === "CHATGPT_RENEWAL_REFUSED";
  const held = displayed !== account && displayed.state !== "signed-out";
  const ended = () => (error ?? disconnectError) === undefined && (code === undefined || renewalRefused || code === "CHATGPT_ACCOUNT_EXPIRED");
  const expired = displayed.state === "expired" && ended();
  const plan = displayed.state === "connected" ? displayed.planUsage : undefined;
  const signingIn = displayed.state === "signing-in";
  const failure = expired ? undefined : accountFailure(account, port, actions, held);
  const erroring = failure !== undefined && plan === undefined && !signingIn;
  const button = (label: string, onClick: () => void, action?: PendingAction) => <Button variant="secondary" data-destructive={action === "sign-out" || undefined}
    disabled={readOnly || pending !== undefined} loading={action !== undefined && pending === action} onClick={onClick}>{label}</Button>;
  const link = (label: string, href: string, iconAfter?: ReactNode) => readOnly ? <Button variant="secondary" disabled>{label}</Button>
    : <ButtonLink variant="secondary" href={href} target="_blank" rel="noopener noreferrer" iconAfter={iconAfter}>{label}</ButtonLink>;
  const identity = () => {
    if (displayed.state === "connected") {
      const email = displayed.email !== "" && <span className="min-w-0 truncate text-[color:var(--ds-fg-muted)]" title={displayed.email}>{displayed.email}</span>;
      const access = plan !== "enabled" && <span className="block">{plan === "limit-reached" ? "Usage limit reached" : "ChatGPT plan access not enabled"}</span>;
      return <><span className="flex min-w-0 items-baseline gap-2"><span className="truncate" title={displayed.name}>{displayed.name}</span>{email}</span>{access}</>;
    }
    if (signingIn) return "Finish signing in to ChatGPT in your browser.";
    if (displayed.state === "sign-in-expired") return "Your sign-in attempt expired. Sign in to try again.";
    if (expired) return renewalRefused ? "Reconnect not allowed on this copy" : "Session expired";
    return "Not connected";
  };
  const description = () => {
    if (failure === undefined) return identity();
    const sentence = erroring && !failure[2] ? "ChatGPT unavailable" : failure[0];
    const status = <span role="alert" className="block truncate text-[color:var(--ds-danger)]" title={sentence}>{sentence}</span>;
    return erroring ? status : <span className="flex min-w-0 flex-col gap-1">{identity()}{status}</span>;
  };
  const connect = () => {
    if (signingIn || erroring || renewalRefused || !expired && (held || plan !== undefined && plan !== "disabled")) return null;
    return button(expired ? "Reconnect" : displayed.state === "sign-in-expired" ? "Sign in" : "Connect", signIn, "sign-in");
  };
  const recovery = () => <>
    {failure !== undefined && (erroring || held) && button("Retry", failure[1])}
    {displayed.state === "signing-in" && <>
      {displayed.authorizationUrl !== undefined && link("Reopen sign-in page", displayed.authorizationUrl)}
      {button("Cancel", actions.cancel, "cancel")}
    </>}
  </>;
  const session = () => <>
    {plan !== undefined && plan !== "disabled" && link("Manage usage", CHATGPT_USAGE_URL, <ExternalLink aria-hidden className={dsIcon.sm} />)}
    {(plan !== undefined && displayed === account || expired && renewalRefused) && button("Disconnect", actions.confirm, "sign-out")}
    {connect()}
  </>;
  return <ResultRow className={FIT} controlWidth="wide" label="ChatGPT" description={description()}
    value={<div className="flex min-w-0 max-w-full items-center justify-end gap-3">{recovery()}{session()}</div>} />;
}

function AssistantAccessRow({ access, port, mounted, readOnly }: { access: AssistantAccessView; port: ChatGptAccountPort; mounted: RefObject<boolean>; readOnly: boolean }) {
  const [accessDraft, setAccessDraft] = useState<AssistantAccessView["mode"]>();
  const [accessError, setAccessError] = useState(false);
  const choose = (value: string) => {
    const choice = AssistantAccessModeSchema.parse(value);
    if (readOnly || choice === access.mode || accessDraft !== undefined || port.chooseAssistantAccess === undefined) return;
    setAccessDraft(choice);
    setAccessError(false);
    void port.chooseAssistantAccess(choice).catch(() => {
      if (mounted.current) { setAccessError(true); void port.refresh?.(); }
    }).finally(() => { if (mounted.current) setAccessDraft(undefined); });
  };
  return <ResultRow label="Assistant access"
    description={<>{access.apiKeyAvailable ? "Resets when Relay restarts." : ASSISTANT_API_KEY_UNAVAILABLE}{accessError && <span role="alert" className="block">Couldn’t confirm the change.</span>}</>}
    value={<Select aria-label="Assistant access" value={accessDraft ?? access.mode} disabled={readOnly || accessDraft !== undefined} onChange={event => choose(event.target.value)}>
      <option value="subscription">Subscription</option>
      <option value="api-key" disabled={!access.apiKeyAvailable}>API key</option>
    </Select>} />;
}

export function ChatGptAccountSettings({ port: override, grouped = false }: { port?: ChatGptAccountPort; grouped?: boolean }) {
  const contextPort = useContext(ChatGptAccountContext);
  const port = override ?? contextPort;
  const readOnly = useContext(DashboardAccessContext) !== "installed";
  const account = useChatGptAccount(port, !readOnly);
  const access = useAssistantAccess(port, !readOnly);
  const [actions, confirming, setConfirming, region, actionFocus, mounted] = useAccountActions(port, account.state, readOnly);
  const rows = <>{access === undefined ? null : <AssistantAccessRow access={access} port={port} mounted={mounted} readOnly={readOnly} />}{accountRow(account, port, actions, readOnly)}</>;
  const content = <>
    <div ref={region} data-settings-path="chatgpt.account" onFocusCapture={event => { if (event.target instanceof HTMLElement) actionFocus.current = event.target; }}>
      {grouped ? rows : <FormGroup label="ChatGPT">{rows}</FormGroup>}
    </div>
    <ConfirmDialog open={!readOnly && confirming} onOpenChange={setConfirming} title="Disconnect ChatGPT?" description={access?.mode === "api-key" ? "OCR stops until you sign in." : "Assistant and OCR stop until you sign in."} confirmLabel="Disconnect" destructive onConfirm={actions.disconnect} />
  </>;
  return grouped ? content : <BodySection title="ChatGPT" description={access === undefined ? "Account the assistant signs in with." : undefined}>{content}</BodySection>;
}
