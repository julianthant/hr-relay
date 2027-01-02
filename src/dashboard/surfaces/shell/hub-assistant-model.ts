import { useMemo, useRef } from 'react';
import { useDashboardClient } from '../../state/client-context-model.js';
import { useSpreadsheetWiringAdapter } from '../../state/spreadsheet-wiring-adapter.js';
import { spreadsheetChatRegistrationPort, type SpreadsheetFileReference } from '../spreadsheets/spreadsheet-chat-registration-model.js';
import { spreadsheetSaveMatches } from '../spreadsheets/spreadsheet-editor-model.js';
import { createSessionDraft } from './composer-model.js';
import { readAssistantAttachment, type AssistantConversation, type AssistantConversationPort, type AssistantFile, type AssistantPorts } from './assistant-panel-model.js';
import type { AssistantHistory } from '../assistant/assistant-history-model.js';

type RetainedDraft = Pick<ReturnType<AssistantHistory['draft']>, 'read' | 'retain'> & {
  reconciled?: ReturnType<AssistantHistory['draft']>['reconciled'];
  subscribe?: AssistantHistory['subscribe'];
};
type HubAssistantSessionOptions = Readonly<{ onTitle?: (title: string) => void; initialTitle?: string; retainedDraft?: RetainedDraft }>;

function sessionDraft(retainedDraft: RetainedDraft | undefined) {
  const draft = createSessionDraft(retainedDraft?.read() ?? '', retainedDraft?.retain);
  let applied = retainedDraft?.reconciled?.();
  const reconcile = () => {
    const view = retainedDraft?.reconciled?.();
    if (view === undefined || view === applied) return;
    applied = view;
    draft.restore(view.composer);
  };
  return {
    ...draft,
    subscribe(listener: () => void) {
      const stopDraft = draft.subscribe(listener), stopHistory = retainedDraft?.subscribe?.(reconcile);
      reconcile();
      return () => {
        stopDraft();
        stopHistory?.();
      };
    },
  };
}

export function createHubAssistantSession(id: string, adapter: ReturnType<typeof useSpreadsheetWiringAdapter>['adapter'], { onTitle, initialTitle, retainedDraft }: HubAssistantSessionOptions = {}) {
  let conversation: AssistantConversation = { id, title: initialTitle ?? 'New chat', files: [] };
  let renamedTitle: string | undefined;
  const registry = spreadsheetChatRegistrationPort(adapter);
  const references = new Map<string, SpreadsheetFileReference>();
  return {
    draft: sessionDraft(retainedDraft),
    autoTitle(title: string) {
      if (conversation.title !== 'New chat') return;
      renamedTitle = title.trim(); conversation = { ...conversation, title: renamedTitle }; onTitle?.(conversation.title);
    },
    rename(title: string) { renamedTitle = title.trim(); conversation = { ...conversation, title: renamedTitle }; },
    conversationPort: {
      initial: () => conversation,
      retain(next: AssistantConversation) {
        if (renamedTitle !== undefined) next = { ...next, title: renamedTitle };
        const changed = conversation.title !== next.title; conversation = next;
        if (changed) onTitle?.(next.title);
      },
    } satisfies AssistantConversationPort,
    async attach(file: File): Promise<AssistantFile> {
      return readAssistantAttachment(file);
    },
    async register(file: AssistantFile): Promise<void> {
      if (!file.workbook) return;
      const confirmed = references.get(file.id);
      if (file.status === 'Attached' && confirmed) {
        const opened = await registry.open(confirmed);
        if (!spreadsheetSaveMatches(file.workbook, { state: 'confirmed', version: confirmed.version, readback: opened })) throw new Error('The attachment differs from its saved version.');
        return;
      }
      const result = await registry.register({ operationId: file.id, status: file.status, workbook: file.workbook });
      if (result.state !== 'confirmed') throw new Error(result.reason);
      references.set(file.id, result.file);
    }
  };
}

export function useHubAssistant(onTitle: (id: string, title: string) => void, history?: AssistantHistory) {
  const titleChanged = useRef(onTitle); titleChanged.current = onTitle;
  const client = useDashboardClient();
  const { adapter } = useSpreadsheetWiringAdapter(false, null);
  const sessions = useMemo(() => ({ adapter, history, values: new Map<string, ReturnType<typeof createHubAssistantSession>>() }), [adapter, history]);
  const session = (id: string, initialTitle?: string) => {
    let value = sessions.values.get(id);
    if (!value) {
      const retainedDraft = history === undefined ? undefined : { ...history.draft(id), subscribe: history.subscribe };
      value = createHubAssistantSession(id, sessions.adapter, { onTitle: title => titleChanged.current(id, title), initialTitle, retainedDraft });
      sessions.values.set(id, value);
    }
    return value;
  };
  return { client, session, forgetSession: (id: string) => { sessions.values.delete(id); },
    ports(id: string): AssistantPorts {
      const current = session(id);
      return {
        onAttachFile: async file => file ? current.attach(file) : null,
        onRegisterSpreadsheet: file => current.register(file),
      };
    },
  };
}
