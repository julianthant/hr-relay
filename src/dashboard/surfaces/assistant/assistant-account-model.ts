import { useDashboardReadOnlyReason } from "../../state/client-context-model.js";
import { READ_ONLY_REASONS } from "../../state/dashboard-access-model.js";
import { useContext, useSyncExternalStore } from 'react';
import { ASSISTANT_API_KEY_UNAVAILABLE, ChatGptAccountContext, type ChatGptAccountPort, type ChatGptAccountSnapshot } from '../settings/general/chatgpt-account-model.js';
import { ASSISTANT_FAILURES } from '../../../models/dashboard/assistant.js';
import { ERROR_CATALOG } from '../../../models/failures/error-catalog.js';
import { systemClock } from '../../../rules/time/clock.js';
import type { AssistantAccessView } from '../../../models/dashboard/chatgpt-account.js';

const noSubscribe = () => () => undefined;
const noAccess = () => undefined;
const noKeyRevision = () => 0;
const ACCOUNT_NOT_CONNECTED = 'Connect ChatGPT to use the assistant.';
const ACCOUNT_READ_FAILED = 'Relay could not check your ChatGPT account.';

export type AccountAccess = Readonly<{
  accountPort: ChatGptAccountPort; account: ChatGptAccountSnapshot; usingApiKey: boolean; apiKeyAvailable: boolean;
  readOnlyReason?: string; accountBinding: AssistantAccessView | ChatGptAccountSnapshot | undefined; keyRevision: number; readChecking: () => boolean; checking: boolean;
}>;

function composeBinding(port: ChatGptAccountPort, account: ChatGptAccountSnapshot, access: AssistantAccessView | undefined): AccountAccess['accountBinding'] {
  return access?.mode === 'api-key' ? access : port.getAssistantAccountBinding?.() ?? account;
}

export function useAccountAccess(foreground: boolean): AccountAccess {
  const accountPort = useContext(ChatGptAccountContext);
  const readOnlyReason = useDashboardReadOnlyReason();
  const subscribe = readOnlyReason === undefined ? accountPort.subscribe : noSubscribe;
  const readAccess = accountPort.getAssistantAccess ?? noAccess;
  const access = useSyncExternalStore(subscribe, readAccess, readAccess);
  const usingApiKey = access?.mode === 'api-key';
  const readKeyRevision = accountPort.getAssistantKeyRevision ?? noKeyRevision;
  const keyRevision = useSyncExternalStore(usingApiKey ? subscribe : noSubscribe, readKeyRevision, readKeyRevision);
  const accountSubscription = readOnlyReason === undefined && foreground && !usingApiKey ? accountPort.subscribeForeground ?? subscribe : subscribe;
  const account = useSyncExternalStore(accountSubscription, accountPort.getSnapshot, accountPort.getSnapshot);
  const readChecking = () => accountPort.getAssistantAccess?.()?.mode !== 'api-key' && (accountPort.getChecking?.() ?? false);
  const checking = useSyncExternalStore(subscribe, readChecking, readChecking);
  const accountBinding = composeBinding(accountPort, account, access);
  return {
    readOnlyReason, accountPort, account, usingApiKey, apiKeyAvailable: usingApiKey && access.apiKeyAvailable, accountBinding, keyRevision, readChecking, checking,
  };
}

function accountResource(accountPort: ChatGptAccountPort) {
  const resource = accountPort.mode === 'live' ? accountPort.getResource?.() : undefined;
  const problem = resource !== undefined && 'code' in resource ? resource : undefined;
  const code = problem?.code;
  return {
    usageUnread: code === 'CHATGPT_USAGE_UNAVAILABLE' && problem?.account?.state !== 'expired' && !accountPort.getAuthCheckRequired?.(),
    failure: code === undefined ? undefined : code === 'CHATGPT_AUTH_UNAVAILABLE' ? ACCOUNT_READ_FAILED : ERROR_CATALOG[code].text,
  };
}

type ComposeAccount = Pick<AccountAccess, 'accountPort' | 'account' | 'usingApiKey' | 'apiKeyAvailable' | 'checking'>;

function canCompose({ accountPort, account, usingApiKey, apiKeyAvailable, checking }: ComposeAccount, usageUnread: boolean): boolean {
  return accountPort.mode === 'live' && !checking && (usingApiKey ? apiKeyAvailable : account.state === 'connected' && account.planUsage === 'enabled' || usageUnread);
}

function hasSubscriptionTime(port: ChatGptAccountPort, snapshot: ChatGptAccountSnapshot): boolean {
  const account = snapshot.state === 'unavailable' ? snapshot.account : snapshot;
  const deadline = account?.state === 'connected' ? account.expiresAt : undefined;
  return deadline === undefined || (port.getAssistantNowMs?.() ?? systemClock.nowMs()) < Date.parse(deadline);
}

export function readCanCompose(accountPort: ChatGptAccountPort, binding: AccountAccess['accountBinding'], keyRevision: number): boolean {
  const choice = accountPort.getAssistantAccess?.();
  const account = accountPort.getSnapshot();
  if (composeBinding(accountPort, account, choice) !== binding) return false;
  const usingApiKey = choice?.mode === 'api-key';
  const currentGrant = usingApiKey ? (accountPort.getAssistantKeyRevision?.() ?? 0) === keyRevision : hasSubscriptionTime(accountPort, account);
  if (!currentGrant) return false;
  return canCompose({ accountPort, account, usingApiKey,
    apiKeyAvailable: usingApiKey && choice.apiKeyAvailable, checking: !usingApiKey && (accountPort.getChecking?.() ?? false) },
  accountResource(accountPort).usageUnread);
}

function accountAction({ usingApiKey, checking, account, accountPort }: AccountAccess) {
  if (usingApiKey) return 'settings';
  if (checking || account.state === 'loading') return undefined;
  if (account.state === 'unavailable' && accountPort.refresh !== undefined) return 'retry';
  return account.state === 'connected' || account.state === 'unavailable' || account.state === 'signing-in' ? 'settings' : 'sign-in';
}

function connectedNotice(account: ChatGptAccountSnapshot): string {
  return account.state === 'connected' && account.planUsage === 'limit-reached' ? ASSISTANT_FAILURES.ASSISTANT_USAGE_LIMIT : ASSISTANT_FAILURES.ASSISTANT_PLAN_DISABLED;
}

function accountNotice(account: ChatGptAccountSnapshot, usingApiKey: boolean, failure: string | undefined): string {
  if (usingApiKey) return ASSISTANT_API_KEY_UNAVAILABLE;
  if (failure !== undefined) return failure;
  switch (account.state) {
    case 'loading': return 'Loading ChatGPT account…';
    case 'signing-in': return 'Finish signing in to ChatGPT in your browser.';
    case 'connected': return connectedNotice(account);
    case 'signed-out': return ACCOUNT_NOT_CONNECTED;
    case 'unavailable': return ACCOUNT_READ_FAILED;
    default: return ASSISTANT_FAILURES.ASSISTANT_ACCOUNT_EXPIRED;
  }
}

export function accountPresentation(access: AccountAccess) {
  const { readOnlyReason, accountPort, account, usingApiKey } = access;
  if (readOnlyReason !== undefined) return { readOnlyReason, accountAvailable: false,
    accountAction: readOnlyReason === READ_ONLY_REASONS.loading ? undefined : 'settings' as const,
    accountNotice: readOnlyReason };
  const { usageUnread, failure } = accountResource(accountPort);
  const accountAvailable = canCompose(access, usageUnread);
  return {
    accountAvailable,
    accountAction: accountAction(access),
    accountNotice: accountNotice(account, usingApiKey, failure),
  };
}
