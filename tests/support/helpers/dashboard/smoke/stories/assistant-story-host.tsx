import { useLayoutEffect, useMemo, useState, type ReactNode } from "react";
import { PersonPreferencesContext } from "../../../../../../src/dashboard/lib/person-preferences.js";
import { createPersonPreferences } from "../../../../../../src/dashboard/state/person-preferences-model.js";
import { NEUTRAL_PERSON_PREFERENCES } from "../../../../../../src/models/config/person-preferences.js";
import { useAssistantController } from "../../../../../../src/dashboard/surfaces/assistant/assistant-controller-model.js";
import { useToasts } from "../../../../../../src/dashboard/ds/primitives/toast-model.js";
import { DashboardAccessContext } from "../../../../../../src/dashboard/state/client-context-model.js";
import { DashboardClientProvider } from "../../../../../../src/dashboard/state/client-context.js";
import { publishAssistantModelChoice } from "../../../../../../src/dashboard/surfaces/shell/assistant-approval-model.js";
import { assistantOpen } from "../../../../../../src/dashboard/surfaces/shell/assistant-launcher-model.js";
import { HubShell } from "../../../../../../src/dashboard/surfaces/shell/hub-shell.js";
import type { HubChat } from "../../../../../../src/dashboard/surfaces/shell/hub-shell-model.js";
import { createSessionDraft } from "../../../../../../src/dashboard/surfaces/shell/composer-model.js";
import { AssistantTurnDeliveryUnknown } from "../../../../../../src/dashboard/surfaces/assistant/assistant-turn-queue-model.js";
import { AssistantPanel } from "../../../../../../src/dashboard/surfaces/shell/assistant-panel.js";
import type { AssistantConversationPort, AssistantFile } from "../../../../../../src/dashboard/surfaces/shell/assistant-panel-model.js";
import { ChatGptAccountContext, type ChatGptAccountSnapshot } from "../../../../../../src/dashboard/surfaces/settings/general/chatgpt-account-model.js";
import type { AssistantModelPreferenceView, AssistantTurnQueue } from "../../../../../../src/models/dashboard/assistant.js";
import { inertDashboardClient } from "../../../../fixtures/dashboard/shell-story-fixtures.js";
import { PROPOSAL_FACTS, assistantAccountPort, assistantChatsPort, assistantStoryClient, type AssistantStoryClientOptions } from "../../../../fixtures/dashboard/assistant-story-fixtures.js";
import { StoryFrame } from "./story-frame.js";

const noop = () => undefined;
const attached = (file?: File): Promise<AssistantFile> => Promise.resolve({ id: crypto.randomUUID(), name: file?.name ?? "file", status: "Attached" });
const CONVERSATION: AssistantConversationPort = { initial: () => ({ id: "story-chat", title: "New chat", files: [] }) };
const ACTIVE = "00000000-0000-4000-8000-0000000000c1", QUEUED = "00000000-0000-4000-8000-0000000000c2";
export const CONNECTED: Extract<ChatGptAccountSnapshot, { state: "connected" }> = { state: "connected", name: "Jordan Lee", email: "jordan.lee@example.com", planUsage: "enabled" };

const PROPOSAL_PLAN = { steps: [{ at: 0, label: "Start Person Lookup", dryRun: false, facts: PROPOSAL_FACTS }], ask: "Reply yes to start." };

export interface AssistantHostProps {
  readonly client?: AssistantStoryClientOptions;
  readonly account?: ChatGptAccountSnapshot;
  readonly retryable?: boolean;
  readonly loading?: boolean;
  readonly historyNotice?: string;
  readonly modelPreference?: AssistantModelPreferenceView["preference"];
  readonly modelChoices?: boolean;
  readonly fullAccess?: boolean;
  readonly missingFile?: boolean;
  readonly unknown?: boolean;
  readonly queue?: "waiting" | "queued" | "many" | "steering" | "conflict";
}

function Panel({ props }: { props: AssistantHostProps }) {
  const client = useMemo(() => assistantStoryClient(props.client), [props.client]);
  const { toast } = useToasts();
  const served = useAssistantController(client, client, { shellMounted: false, chatId: "story-chat", toast });
  const [turnQueue, setTurnQueue] = useState<AssistantTurnQueue>({ revision: 1, activeId: ACTIVE,
    ...(props.queue === "steering" && { steerId: QUEUED }),
    items: props.queue === "conflict" ? [QUEUED, crypto.randomUUID()].map((messageId, index) => ({
      messageId, message: index ? "Check the totals." : "Show the open requests.", attachments: [],
    })) : props.queue === "many" ? Array.from({ length: 5 }, (_, index) => ({ messageId: crypto.randomUUID(), attachments: [],
      message: `Check worksheet ${String(index + 1)} for the open requests in the summer hiring spreadsheet before starting the next lookup.` }))
      : props.queue === "queued" || props.queue === "steering" ? [{ messageId: QUEUED, message: "Show me the open requests.", attachments: [] }] : [] });
  const queue: NonNullable<typeof served.queue> = {
    displayedRevision: () => turnQueue.revision,
    unresolved: () => undefined,
    async enqueue(message) { setTurnQueue(current => ({ ...current, items: [...current.items, { messageId: crypto.randomUUID(), message, attachments: [] }] })); },
    async editQueued(messageId, message) { setTurnQueue(current => ({ ...current, items: current.items.map(item => item.messageId === messageId ? { ...item, message } : item) })); },
    async removeQueued(messageId) {
      if (props.unknown) throw new AssistantTurnDeliveryUnknown();
      setTurnQueue(current => {
        const items = current.items.filter(item => item.messageId !== messageId);
        return { ...current, revision: current.revision + 1, items: props.queue === "conflict" ? items.map(item => ({ ...item, message: "Show closed requests." })) : items };
      });
    },
    async steerQueued(steerId) { setTurnQueue(current => ({ ...current, steerId })); },
    async stopTurn() { setTurnQueue(current => ({ ...current, activeId: null })); },
  };
  const preference = props.modelPreference;
  useLayoutEffect(() => {
    if (!props.modelChoices || preference === undefined) return;
    publishAssistantModelChoice({ preference, models: [{ slug: preference.slug }, { slug: "gpt-6.1-terra" }], choose: () => Promise.resolve() });
    return () => publishAssistantModelChoice(undefined);
  }, [props.modelChoices, preference]);
  const proposed = props.client?.reply === "proposal" || props.client?.reply === "proposal-many";
  const state = proposed ? { ...served.state, messages: served.state.messages.map(message =>
    message.parts === undefined ? message : { ...message, proposal: { from: 0, state: "open" as const, plan: PROPOSAL_PLAN } }) } : served.state;
  const shown = props.queue === undefined ? { ...served, state } : { ...served, queue, state: { ...served.state, turnQueue,
    messages: [{ id: ACTIVE, role: "operator" as const, text: "What changed in the queue today?" }] } };
  const [draft] = useState(() => createSessionDraft("", undefined, props.missingFile
    ? [{ id: "file", name: "Summer hiring requests for the residence halls.pdf", status: "Attached", missing: true }] : []));
  return <AssistantPanel draft={draft} served={shown} conversationPort={CONVERSATION} onAttachFile={attached}
    history={{ loading: props.loading ?? false, notice: props.historyNotice, onRetry: noop, modelPreference: props.modelPreference }}
    controls={{ title: "New chat", onOpenSettings: noop, onClose: noop, onNewChat: noop }} />;
}

function Dock({ children, wide }: { children: ReactNode; wide: boolean }) {
  return <div className={`ml-auto flex min-h-0 ${wide ? "w-[30rem]" : "w-[26rem]"} max-w-full flex-1 flex-col border-l border-ui-stroke`}>{children}</div>;
}

export function AssistantHost({ props }: { props: AssistantHostProps }) {
  const port = useMemo(() => assistantAccountPort(props.account ?? CONNECTED, props.retryable), [props.account, props.retryable]);
  const preferences = useMemo(() => createPersonPreferences("preview", { ...NEUTRAL_PERSON_PREFERENCES, assistantFullAccess: props.fullAccess === true, animations: false }), [props.fullAccess]);
  return <StoryFrame><PersonPreferencesContext.Provider value={preferences}><ChatGptAccountContext.Provider value={port}>
    <Dock wide={props.modelChoices === true || props.fullAccess !== undefined}><Panel props={props} /></Dock>
  </ChatGptAccountContext.Provider></PersonPreferencesContext.Provider></StoryFrame>;
}

const SHELL_CLIENT = inertDashboardClient();
type ChatListProps = { chats: readonly HubChat[]; readOnly?: boolean; client?: typeof SHELL_CLIENT };
export function ChatListHost({ chats, readOnly = false, client = SHELL_CLIENT }: ChatListProps) {
  const port = useMemo(() => assistantChatsPort(chats), [chats]);
  useLayoutEffect(() => { assistantOpen.set(true); return () => { assistantOpen.set(false); }; }, []);
  return <StoryFrame><DashboardAccessContext.Provider value={readOnly ? "sample" : "installed"}><DashboardClientProvider client={client}>
    <HubShell settingsOpen={false} chatsPort={port} />
  </DashboardClientProvider></DashboardAccessContext.Provider></StoryFrame>;
}
