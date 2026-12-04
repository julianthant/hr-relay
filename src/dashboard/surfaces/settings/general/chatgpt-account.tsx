import { useContext, useEffect, useRef, useState } from "react";
import { ExternalLink } from "lucide-react";
import { BodySection, Button, ButtonLink, ConfirmDialog, FormGroup, ResultRow, Select, Skeleton, dsIcon } from "../../../ds/ui.js";
import { LoadingRegion, SkeletonText } from "../../shared/loading/loading.js";
import { ERROR_CATALOG } from "../../../../models/failures/error-catalog.js";
import { AssistantAccessModeSchema, type AssistantAccessView } from "../../../../models/dashboard/chatgpt-account.js";
import { ASSISTANT_API_KEY_UNAVAILABLE, CHATGPT_USAGE_URL, ChatGptAccountContext, useAssistantAccess, useChatGptAccount, type ChatGptAccountPort } from "./chatgpt-account-model.js";

const FIT = "[&_.ds-result-row-value]:max-w-full [&_.ds-result-row-value]:min-w-0 [&_.ds-result-row-side]:max-w-full";

/** `grouped` renders the status row and its dialog bare, for a caller that owns the surrounding group. */
export function ChatGptAccountSettings({ port: override, grouped = false }: { port?: ChatGptAccountPort; grouped?: boolean }) {
  const contextPort = useContext(ChatGptAccountContext);
  const port = override ?? contextPort;
  const account = useChatGptAccount(port);
  const access = useAssistantAccess(port);
  const [accessDraft, setAccessDraft] = useState<AssistantAccessView["mode"]>();
  const [accessError, setAccessError] = useState(false);
  const [pending, setPending] = useState<"sign-in" | "cancel" | "sign-out">();
  const [error, setError] = useState<string>();
  const [confirming, setConfirming] = useState(false);
  const [disconnectError, setDisconnectError] = useState<string>();
  const mounted = useRef(false);
  const locked = useRef(false);
  const actionEpoch = useRef(0);
  const actionFocus = useRef<HTMLElement | null>(null);
  const region = useRef<HTMLDivElement>(null);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => {
    if (pending !== undefined) return;
    const previous = actionFocus.current;
    if (previous && !previous.isConnected && document.activeElement === document.body) {
      region.current?.querySelector<HTMLElement>("a,button:not([data-destructive])")?.focus();
    }
    actionFocus.current = null;
  }, [account.state, pending]);
  useEffect(() => {
    if (account.state === "signing-in" || account.state === "sign-in-expired") {
      locked.current = false;
      setPending(undefined);
    }
  }, [account.state]);
  const perform = async (action: "sign-in" | "cancel") => {
    if (locked.current) return;
    locked.current = true;
    const request = ++actionEpoch.current;
    actionFocus.current = document.activeElement instanceof HTMLElement && region.current?.contains(document.activeElement)
      ? document.activeElement : null;
    setPending(action);
    setError(undefined);
    try {
      if (action === "sign-in") await port.signIn({ usePlan: true });
      else await port.cancelSignIn();
    } catch {
      if (mounted.current && request === actionEpoch.current) setError(action === "cancel"
        ? "Sign-in cancellation could not be confirmed. Try again."
        : ERROR_CATALOG.CHATGPT_CONNECT_FAILED.text);
    } finally {
      if (request === actionEpoch.current) {
        locked.current = false;
        if (mounted.current) setPending(undefined);
      }
    }
  };
  const disconnect = async () => {
    setConfirming(false);
    if (locked.current) return;
    locked.current = true;
    const request = ++actionEpoch.current;
    setPending("sign-out");
    setError(undefined);
    setDisconnectError(undefined);
    try {
      const code = await port.signOut();
      if (code !== undefined && mounted.current) setDisconnectError(ERROR_CATALOG[code === "CHATGPT_AUTH_UNAVAILABLE" ? "CHATGPT_DISCONNECT_FAILED" : code].text);
    } catch {
      if (mounted.current) setDisconnectError(ERROR_CATALOG.CHATGPT_DISCONNECT_FAILED.text);
    } finally {
      if (request === actionEpoch.current) {
        locked.current = false;
        if (mounted.current) setPending(undefined);
      }
    }
  };
  const displayed = account.state === "unavailable" ? account.account ?? account : account;
  const signingIn = displayed.state === "signing-in";
  const signInExpired = displayed.state === "sign-in-expired";
  const connected = displayed.state === "connected";
  const plan = connected ? displayed.planUsage : undefined;
  const label = "ChatGPT";
  const checkFailed = account.state === "unavailable" && account.account === undefined && port.getResource?.().state !== "refused";
  const held = account.state === "unavailable" && account.account !== undefined && account.account.state !== "signed-out";
  const renewalRefused = account.state === "unavailable" && account.code === "CHATGPT_RENEWAL_REFUSED";
  /** An ended session with no failed action over it: the row names it and offers its one fix. */
  const expired = displayed.state === "expired" && error === undefined && disconnectError === undefined
    && (account.state !== "unavailable" || renewalRefused || account.code === "CHATGPT_ACCOUNT_EXPIRED");
  const failure: { sentence: string; onClick: () => void } | undefined = expired ? undefined
    : disconnectError !== undefined ? { sentence: disconnectError, onClick: () => { void disconnect(); } }
    : error !== undefined ? { sentence: error, onClick: () => { void perform("sign-in"); } }
    : account.state !== "unavailable" ? undefined
    : checkFailed ? { sentence: "Couldn't check ChatGPT.", onClick: () => { void port.refresh?.(); } }
    : held ? { sentence: account.message, onClick: () => { void port.refresh?.(); } }
    : { sentence: account.message, onClick: () => { void perform("sign-in"); } };
  /** A failure on a row with no account to show: one status line and one Retry. */
  const erroring = failure !== undefined && !connected && !signingIn;
  const sentence = erroring && !checkFailed && disconnectError === undefined ? "ChatGPT unavailable" : failure?.sentence;
  const status = sentence === undefined ? undefined : <span role="alert" className="block truncate text-[color:var(--ds-danger)]" title={sentence}>{sentence}</span>;
  const description = connected ? <><span className="flex min-w-0 items-baseline gap-2"><span className="truncate" title={displayed.name}>{displayed.name}</span>{displayed.email !== "" && <span className="min-w-0 truncate text-[color:var(--ds-fg-muted)]" title={displayed.email}>{displayed.email}</span>}</span>{plan !== "enabled" && <span className="block">{plan === "limit-reached" ? "Usage limit reached" : "ChatGPT plan access not enabled"}</span>}</>
    : signingIn ? "Finish signing in to ChatGPT in your browser."
      : signInExpired ? "Your sign-in attempt expired. Sign in to try again."
        : expired ? renewalRefused ? "Reconnect not allowed on this copy" : "Session expired"
          : "Not connected";
  const row = account.state === "loading" ? <LoadingRegion label="Loading ChatGPT account"><ResultRow className={FIT} controlWidth="wide" label={<SkeletonText className="w-40" />} description={<SkeletonText className="w-60" />} value={<Skeleton className="h-[var(--ds-h-body-control)] w-48 rounded-[var(--ds-radius-body-control)]" />} /></LoadingRegion>
        : <ResultRow className={FIT} controlWidth="wide" label={label} description={erroring ? status : status === undefined ? description : <span className="flex min-w-0 flex-col gap-1">{description}{status}</span>}
          value={<div className="flex min-w-0 max-w-full items-center justify-end gap-3">
            {failure !== undefined && (erroring || held) && <Button variant="secondary" disabled={pending !== undefined} onClick={failure.onClick}>Retry</Button>}
            {signingIn && <>
              {"authorizationUrl" in displayed && displayed.authorizationUrl !== undefined && <ButtonLink variant="secondary" href={displayed.authorizationUrl} target="_blank" rel="noopener noreferrer">Reopen sign-in page</ButtonLink>}
              <Button variant="secondary" disabled={pending !== undefined} loading={pending === "cancel"} onClick={() => { void perform("cancel"); }}>Cancel</Button>
            </>}
            {connected && plan !== "disabled" && <ButtonLink variant="secondary" href={CHATGPT_USAGE_URL} target="_blank" rel="noopener noreferrer" iconAfter={<ExternalLink aria-hidden className={dsIcon.sm} />}>Manage usage</ButtonLink>}
            {(connected && account.state === "connected" || expired && renewalRefused) && <Button variant="secondary" data-destructive disabled={pending !== undefined} loading={pending === "sign-out"} onClick={() => setConfirming(true)}>Disconnect</Button>}
            {!signingIn && !erroring && !renewalRefused && (expired || !held && (!connected || plan === "disabled")) && <Button variant="secondary" disabled={pending !== undefined} loading={pending === "sign-in"} onClick={() => { void perform("sign-in"); }}>{expired ? "Reconnect" : signInExpired ? "Sign in" : "Connect"}</Button>}
          </div>} />;
  const accessRow = access === undefined ? null : <ResultRow label="Assistant access"
    description={<>{access.apiKeyAvailable ? "Resets when Relay restarts." : ASSISTANT_API_KEY_UNAVAILABLE}{accessError && <span role="alert" className="block">Couldn’t confirm the change.</span>}</>}
    value={<Select aria-label="Assistant access" value={accessDraft ?? access.mode} disabled={accessDraft !== undefined} onChange={event => {
      const choice = AssistantAccessModeSchema.parse(event.target.value);
      if (choice === access.mode || accessDraft !== undefined || port.chooseAssistantAccess === undefined) return;
      setAccessDraft(choice);
      setAccessError(false);
      void port.chooseAssistantAccess(choice).catch(() => {
        if (mounted.current) { setAccessError(true); void port.refresh?.(); }
      }).finally(() => { if (mounted.current) setAccessDraft(undefined); });
    }}>
      <option value="subscription">Subscription</option>
      <option value="api-key" disabled={!access.apiKeyAvailable}>API key</option>
    </Select>} />;
  const dialog = <ConfirmDialog open={confirming} onOpenChange={setConfirming} title="Disconnect ChatGPT?" description={access?.mode === "api-key" ? "OCR stops until you sign in." : "Assistant and OCR stop until you sign in."} confirmLabel="Disconnect" destructive onConfirm={() => { void disconnect(); }} />;
  const content = <>
    <div ref={region} data-settings-path="chatgpt.account" onFocusCapture={event => { if (event.target instanceof HTMLElement) actionFocus.current = event.target; }}>
      {grouped ? <>{accessRow}{row}</> : <FormGroup label="ChatGPT">{accessRow}{row}</FormGroup>}
    </div>
    {dialog}
  </>;
  return grouped ? content : <BodySection title="ChatGPT" description={access === undefined ? "Account the assistant signs in with." : undefined}>{content}</BodySection>;
}
