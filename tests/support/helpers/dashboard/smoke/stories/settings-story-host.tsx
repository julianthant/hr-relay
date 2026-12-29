import { useEffect, useMemo, useRef, type ContextType, type ReactNode } from "react";
import { DashboardClientProvider, DashboardCommandBindingProvider } from "../../../../../../src/dashboard/state/client-context.js";
import { DashboardAccessContext, useDashboardClient, useDashboardCommandExecutor } from "../../../../../../src/dashboard/state/client-context-model.js";
import { useToasts } from "../../../../../../src/dashboard/ds/primitives/toast-model.js";
import { AppearanceSettings } from "../../../../../../src/dashboard/surfaces/settings/general/appearance-settings.js";
import { ChatGptAccountContext, type ChatGptAccountPort, type ChatGptAccountSnapshot } from "../../../../../../src/dashboard/surfaces/settings/general/chatgpt-account-model.js";
import type { DeleteAccountPresentation } from "../../../../../../src/dashboard/surfaces/settings/general/delete-account-model.js";
import type { AccountPage, AccountValues, ProfileDetailsChangeResult } from "../../../../../../src/dashboard/surfaces/settings/account/account-settings.js";
import { DashboardClientError } from "../../../../../../src/dashboard/client/errors.js";
import type { AssistantAccessView } from "../../../../../../src/models/dashboard/chatgpt-account.js";
import type { DuoKeyChangeResult, DuoKeysSnapshot } from "../../../../../../src/models/profiles/public-profile.js";
import { FrontendBootstrapWireSchema } from "../../../../../../src/models/dashboard/bootstrap.js";
import { ActorIdSchema } from "../../../../../../src/rules/identity/ids.js";
import type { DashboardAuthority } from "../../../../../../src/dashboard/app/dashboard-app-model.js";
import { LOADING } from "../../../../../../src/dashboard/state/async-resource.js";
import { PersonPreferencesContext } from "../../../../../../src/dashboard/lib/person-preferences.js";
import { createPersonPreferences, type PersonPreferencesOwner } from "../../../../../../src/dashboard/state/person-preferences-model.js";
import bootstrapJson from "../../../../fixtures/dashboard/settings-story-bootstrap.json" with { type: "json" };
import { useEditableSettings } from "../../../../../../src/dashboard/surfaces/settings/editor/settings-editor-model.js";
import { SettingsPage, type SettingsPageProps } from "../../../../../../src/dashboard/surfaces/settings/settings.js";
import type { SettingsStoryServer } from "../../../../fixtures/dashboard/settings-story-fixtures.js";
import { StoryFrame } from "./story-frame.js";
import type { RowStoreWriter } from "../../../../../../src/dashboard/client/index.js";

const noop = () => undefined;
const ACTOR = "local-operator";
const BOOTSTRAP = FrontendBootstrapWireSchema.parse(bootstrapJson);
function StoryCommandBinding({ children, rows, preferences }: { children: ReactNode; rows: RowStoreWriter; preferences: PersonPreferencesOwner }) {
  const client = useDashboardClient();
  const executor = useDashboardCommandExecutor();
  const binding = useMemo(() => {
    const epoch = Object.freeze({ client, bootstrap: BOOTSTRAP });
    const request = Object.freeze({ client, revision: 0 });
    const authority: DashboardAuthority = Object.freeze({ epoch, catalog: [], now: () => BOOTSTRAP.serverClock.now, today: "2026-08-03", day: "2026-08-03",
      dayState: { rows, request, day: LOADING, connection: { state: "connecting" as const }, queueRowRevision: () => undefined, subscribeQueueRows: () => () => undefined, subscribePublications: () => noop, refresh: noop },
      selection: { route: { start: false }, workflowId: "" } });
    return Object.freeze({ authority, executor, scope: Object.freeze({ actorId: ActorIdSchema.parse(ACTOR), client, authority: epoch, dayRequest: request }), feedback: noop });
  }, [client, executor, rows]);
  useEffect(() => preferences.connect(client, binding, () => binding, noop), [client, binding, preferences]);
  return <DashboardCommandBindingProvider binding={binding}><PersonPreferencesContext.Provider value={preferences}>{children}</PersonPreferencesContext.Provider></DashboardCommandBindingProvider>;
}
export function ToastProviderBridge({ children }: { children: (save: Required<NonNullable<SettingsPageProps["save"]>>) => ReactNode }) {
  const { toast } = useToasts();
  return <>{children({ onSaved: notice => toast({ tone: "success", ...notice }), onSaveProblem: problem => toast(problem) })}</>;
}
export function chatGptPort(snapshot: ChatGptAccountSnapshot, assistantAccess?: AssistantAccessView): ChatGptAccountPort {
  return { mode: "preview", getSnapshot: () => snapshot,
    ...(snapshot.state === "unavailable" && snapshot.account?.state === "signed-out"
      ? { getResource: () => ({ state: "uncertain" as const, code: "CHATGPT_AUTH_UNAVAILABLE" as const, account: snapshot.account }) } : {}), getAssistantAccess: () => assistantAccess,
    chooseAssistantAccess: () => Promise.reject(new Error("story-choice-unconfirmed")),
    changeAssistantKey: ({ action }) => Promise.reject(new DashboardClientError({ kind: "http", message: "story-key-refused", status: 422,
      code: action === "save" ? "CHATGPT_KEY_REFUSED" : "CHATGPT_KEY_NOT_REMOVED" })),
    subscribe: () => noop, signIn: () => Promise.resolve(), cancelSignIn: () => Promise.resolve(), signOut: () => Promise.resolve(undefined) };
}

const ACCOUNT = { name: "Jordan Lee", initials: "JL", timekeeper: "Jordan Lee", timekeeperInitials: "JL" } satisfies AccountValues;
export const DUO_WORK_KEY = { id: "a".repeat(64), shortId: "aB12cd34", name: "Work security key", addedAt: "2026-09-03T12:00:00.000Z",
  lastUsedAt: "2026-09-13T12:00:00.000Z" } satisfies DuoKeysSnapshot["keys"][number];

export interface AccountStub {
  readonly firstDuo?: boolean;
  readonly blank?: boolean;
  readonly values?: AccountValues;
  readonly pending?: boolean;
  readonly details?: ProfileDetailsChangeResult;
  readonly duo?: string;
  readonly checkingStart?: boolean;
  readonly duoKeys?: DuoKeysSnapshot["keys"] | "loading" | "unavailable";
  readonly duoChange?: DuoKeyChangeResult;
}

export function accountPageStub(stub: AccountStub = {}): AccountPage {
  if (stub.blank) return { values: {}, duoNotSetUp: true,
    details: () => Promise.resolve({ state: "refused", code: "PROFILE_AUTHORITY_UNAVAILABLE" }) };
  const keys = stub.duoKeys ?? [DUO_WORK_KEY];
  let snapshot: DuoKeysSnapshot = { revision: 1, keys: typeof keys === "string" ? [] : keys };
  return {
    values: stub.values ?? ACCOUNT, checkingStart: stub.checkingStart, duoNotSetUp: stub.firstDuo === true,
    details: () => stub.pending ? new Promise(() => undefined) : Promise.resolve(stub.details ?? { state: "changed", account: ACCOUNT }),
    onDuoSetup: () => Promise.resolve(stub.duo),
    duoKeys: {
      read: () => keys === "loading" ? new Promise(() => undefined) : keys === "unavailable" ? Promise.reject(new Error("Duo keys unavailable")) : Promise.resolve(snapshot),
      change: change => {
        if (stub.pending) return new Promise(() => undefined);
        if (stub.duoChange !== undefined) return Promise.resolve(stub.duoChange);
        const keys = change.kind === "remove" ? snapshot.keys.filter(key => key.id !== change.keyId)
          : snapshot.keys.map(key => key.id === change.keyId ? { ...key, name: change.name } : key);
        snapshot = { revision: snapshot.revision + 1, keys };
        return Promise.resolve({ state: "changed", snapshot });
      },
    },
  };
}

export interface SettingsHostProps {
  readonly personMotion?: boolean;
  readonly windowNotices?: ReactNode;
  readonly access?: ContextType<typeof DashboardAccessContext>;
  readonly server: SettingsStoryServer;
  readonly section: string;
  readonly searchTarget?: string;
  readonly backToRun?: boolean;
  readonly account?: AccountStub;
  readonly chatGpt?: ChatGptAccountSnapshot;
  readonly assistantAccess?: AssistantAccessView;
  readonly checkingKey?: boolean;
  readonly deleteAccount?: DeleteAccountPresentation;
  readonly rereadOnceLoaded?: boolean;
  readonly mac?: boolean;
}

function RereadOnceLoaded() {
  const settings = useEditableSettings({ actorId: ACTOR, descriptorFingerprint: "d".repeat(64) });
  const reload = useRef(settings.reload);
  reload.current = settings.reload;
  useEffect(() => { const timer = setTimeout(() => { reload.current(); }, 600); return () => { clearTimeout(timer); }; }, []);
  return null;
}

export function SettingsHost({ personMotion, windowNotices, server, section, searchTarget, backToRun, account, chatGpt, assistantAccess,
  checkingKey, deleteAccount, rereadOnceLoaded, mac = false, access = "installed" }: SettingsHostProps) {
  const preferences = useMemo(() => createPersonPreferences("person"), [server.client]);
  const port = useMemo(() => {
    if (chatGpt === undefined) return undefined;
    const accountPort = chatGptPort(chatGpt, assistantAccess);
    return checkingKey ? { ...accountPort, changeAssistantKey: () => new Promise<never>(() => undefined) } : accountPort;
  }, [chatGpt, assistantAccess, checkingKey]);
  const page = useMemo(() => accountPageStub(account), [account]);
  const settings = <DashboardAccessContext.Provider value={access}><ToastProviderBridge>{save => <SettingsPage
    navigation={{ section, ...(searchTarget === undefined ? {} : { searchTarget }), ...(backToRun === undefined ? {} : { backToRun }), onSection: noop, onClose: noop }}
    profile={{ actorId: ACTOR, profileName: account?.blank ? "Local operator" : ACCOUNT.name, descriptorFingerprint: "d".repeat(64), accountPage: page,
      deleteAccount: { owner: ACTOR, presentation: deleteAccount ?? { state: "unavailable" } } }}
    save={save} appearance={<AppearanceSettings theme="dark" onToggleTheme={noop} />} />}</ToastProviderBridge></DashboardAccessContext.Provider>;
  return <StoryFrame mac={mac || windowNotices !== undefined} preferences={personMotion ? preferences : undefined}>
    <DashboardClientProvider client={server.client}><StoryCommandBinding rows={server.rows} preferences={preferences}>
    {port === undefined ? settings : <ChatGptAccountContext.Provider value={port}>{settings}</ChatGptAccountContext.Provider>}
    {rereadOnceLoaded === true && <RereadOnceLoaded />}
  </StoryCommandBinding></DashboardClientProvider>{windowNotices}</StoryFrame>;
}
