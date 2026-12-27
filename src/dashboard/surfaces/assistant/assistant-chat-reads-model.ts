import { ASSISTANT_CHANGED_CHATS_MAX, type AssistantChanges } from '../../../models/dashboard/subscription.js';
import type { RowStore } from '../../client/index.js';
import { assistantSetupCommand, type AssistantMessage, type AssistantState } from './assistant-model.js';
import type { FreshRead } from './assistant-history-store.js';

const MISSING_RUN_READS = 3;

type ReadPorts = Readonly<{
  takeFresh?: () => FreshRead | undefined;
  read: (signal: AbortSignal) => Promise<unknown>;
  timer: (run: () => void) => ReturnType<typeof setTimeout>;
}>;
type ChatReadPorts = ReadPorts & Readonly<{
  chatId: string;
  snapshot: () => AssistantState;
  recovering?: () => boolean;
  subscribe: (listener: () => void) => () => void;
}>;

function chatVersion(changes: AssistantChanges | undefined, chatId: string): string | undefined {
  if (changes === undefined) return undefined;
  const { serverId, change, chats } = changes;
  const listed = chats.find(chat => chat.id === chatId)?.change;
  return `${serverId}:${String(listed ?? (chats.length < ASSISTANT_CHANGED_CHATS_MAX ? 0 : change))}`;
}

export function startedRunIds({ parts, proposal }: AssistantMessage): string[] {
  const approved = proposal?.state === 'answered' ? proposal.started?.runs : undefined;
  return [...parts ?? [], ...approved ?? []].flatMap(part => part.kind === 'session' ? [part.runId] : []);
}

function missingRunIds(state: AssistantState): string {
  const served = new Set<string>(state.sessions?.map(view => view.runId));
  return state.messages.flatMap(startedRunIds).filter(runId => !served.has(runId)).join(',');
}

export const directReply = ({ turn }: AssistantState) => turn.state === 'waiting' && assistantSetupCommand(turn.prompt) === undefined;
const replyWaits = ({ turnQueue }: AssistantState) => turnQueue !== undefined && (turnQueue.activeId !== null || turnQueue.items.length > 0);
const isHidden = () => document.visibilityState === 'hidden';

function createRunFollow({ snapshot, recovering }: ChatReadPorts) {
  let missingRuns = '';
  let missingReads = 0;
  const isNew = (runIds: string) => runIds !== '' && runIds !== missingRuns;
  return {
    follows: (open: boolean) => {
      const state = snapshot();
      const runIds = missingRunIds(state);
      if (directReply(state)) return open;
      if (state.turn.state === 'unknown' && recovering?.()) return open;
      return replyWaits(state) || isNew(runIds) || runIds !== '' && missingReads < MISSING_RUN_READS;
    },
    newRuns: () => isNew(missingRunIds(snapshot())),
    countRead: () => {
      const runIds = missingRunIds(snapshot());
      missingReads = missingRuns === runIds ? missingReads + 1 : 1;
      missingRuns = runIds;
    },
  };
}

type Memory = { version: string | undefined; behind: boolean; result: 'failed' | 'deferred' | undefined };

type Follow = Readonly<{ follows: (open: boolean) => boolean; newRuns: () => boolean; countRead: () => void }>;
const noFollow: Follow = { follows: () => false, newRuns: () => false, countRead: () => {} };

function createReader({ read, timer }: ReadPorts, memory: Memory, { follows, newRuns, countRead }: Follow, open: boolean) {
  const closed = new AbortController();
  let handle: ReturnType<typeof setTimeout> | undefined;
  let reading: 'required' | 'refresh' | undefined;
  let refreshPending = false;
  function rest(): void {
    clearTimeout(handle);
    handle = undefined;
  }
  function follow(): void {
    if (closed.signal.aborted || reading !== undefined || isHidden() || !memory.behind && !follows(open)) rest();
    else if (newRuns()) readNow();
    else handle ??= timer(readNow);
  }
  function settle(view: unknown): void {
    reading = undefined;
    if (closed.signal.aborted) return;
    const changed = memory.behind || refreshPending;
    countRead();
    if (view !== undefined) memory.result = view === 'deferred' ? 'deferred' : undefined;
    else memory.result ??= 'failed';
    memory.behind ||= memory.result === 'deferred';
    if (changed) readNow();
    else follow();
  }
  function readNow(): void {
    rest();
    if (reading !== undefined || isHidden()) return;
    reading = memory.behind ? 'required' : 'refresh';
    refreshPending = false;
    memory.behind = false;
    void read(closed.signal).then(settle, () => settle(undefined));
  }
  function close(): void {
    memory.behind ||= reading === 'required';
    closed.abort();
    rest();
  }
  function refresh(): void {
    if (reading !== undefined) refreshPending = true;
    else readNow();
  }
  return { follow, readNow, refresh, close };
}

type ServedReads = ReadPorts & Readonly<{
  runs: Follow;
  version: (changes: AssistantChanges | undefined) => string | undefined;
  subscribe?: ChatReadPorts['subscribe'];
}>;

function createServedReads(ports: ServedReads) {
  const memory: Memory = { version: undefined, behind: false, result: undefined };
  const { runs, version } = ports;
  return (open: boolean, rows: RowStore | undefined): () => void => {
    const fresh = ports.takeFresh?.();
    if (fresh !== undefined) memory.version = version(fresh.changes);
    const { follow, readNow, refresh, close } = createReader(ports, memory, runs, open);
    const rowsChanged = () => {
      const next = version(rows?.assistantChanges());
      if (next === undefined || next === memory.version) return;
      memory.version = next;
      memory.behind = true;
      readNow();
    };
    const visibilityChanged = () => {
      if (!isHidden() && (open || memory.behind || runs.follows(open))) refresh();
      else follow();
    };
    const stops = [ports.subscribe?.(follow), rows?.subscribe(rowsChanged)];
    document.addEventListener('visibilitychange', visibilityChanged);
    rowsChanged();
    if (memory.behind || runs.follows(open) || open && (fresh === undefined || memory.result === 'failed')) readNow();
    return () => {
      close();
      document.removeEventListener('visibilitychange', visibilityChanged);
      for (const stop of stops) stop?.();
    };
  };
}

export function createChatReads(ports: ChatReadPorts) {
  return createServedReads({ ...ports, runs: createRunFollow(ports), version: changes => chatVersion(changes, ports.chatId) });
}

export function createListReads(ports: ReadPorts) {
  return createServedReads({ ...ports, runs: noFollow, version: changes => changes && `${changes.serverId}:${String(changes.change)}` });
}
