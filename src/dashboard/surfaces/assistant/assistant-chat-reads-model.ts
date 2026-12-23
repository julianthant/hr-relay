import { ASSISTANT_CHANGED_CHATS_MAX, type AssistantChanges } from '../../../models/dashboard/subscription.js';
import { TERMINAL_QUEUE_STATUSES } from '../../../models/dashboard/projection.js';
import type { RowStore } from '../../client/index.js';
import { sessionRunIds, type AssistantState } from './assistant-model.js';
import type { ProgressTimer } from './assistant-respond-model.js';

const MISSING_RUN_READS = 3;

type ReadPorts = Readonly<{
  read: (signal: AbortSignal) => Promise<unknown>;
  timer: ProgressTimer;
}>;
type ChatReadPorts = ReadPorts & Readonly<{
  chatId: string;
  snapshot: () => AssistantState;
  subscribe: (listener: () => void) => () => void;
}>;

function chatVersion(changes: AssistantChanges | undefined, chatId: string): string | undefined {
  if (changes === undefined) return undefined;
  const { serverId, change, chats } = changes;
  const listed = chats.find(chat => chat.id === chatId)?.change;
  return `${serverId}:${String(listed ?? (chats.length < ASSISTANT_CHANGED_CHATS_MAX ? 0 : change))}`;
}

function runsToFollow(state: AssistantState): 'live' | 'missing' | 'none' {
  const ids = new Set(sessionRunIds(state).split(',').filter(id => id !== ''));
  const shown = state.sessions?.filter(view => ids.has(view.runId)) ?? [];
  if (shown.some(view => !TERMINAL_QUEUE_STATUSES.has(view.state))) return 'live';
  return shown.length < ids.size ? 'missing' : 'none';
}

const replyWaits = ({ turnQueue }: AssistantState) => turnQueue !== undefined && (turnQueue.activeId !== null || turnQueue.items.length > 0);
const isHidden = () => document.visibilityState === 'hidden';

function createRunFollow(snapshot: ChatReadPorts['snapshot']) {
  let missingRuns = '';
  let missingReads = 0;
  return {
    follows: () => {
      const state = snapshot();
      const runs = runsToFollow(state);
      return replyWaits(state) || runs === 'live' || runs === 'missing' && (missingRuns !== sessionRunIds(state) || missingReads < MISSING_RUN_READS);
    },
    newRuns: () => runsToFollow(snapshot()) === 'missing' && missingRuns !== sessionRunIds(snapshot()),
    countRead: () => {
      const ids = sessionRunIds(snapshot());
      missingReads = missingRuns === ids ? missingReads + 1 : 1;
      missingRuns = ids;
    },
  };
}

type Memory = { version: string | undefined; behind: boolean };

type Follow = Readonly<{ follows: () => boolean; newRuns: () => boolean; countRead: () => void }>;
const noFollow: Follow = { follows: () => false, newRuns: () => false, countRead: () => {} };

function createReader({ read, timer }: ReadPorts, memory: Memory, { follows, newRuns, countRead }: Follow) {
  const closed = new AbortController();
  let handle: ReturnType<typeof setTimeout> | undefined;
  let reading = false;
  function rest(): void {
    clearTimeout(handle);
    handle = undefined;
  }
  function follow(): void {
    if (closed.signal.aborted || reading || isHidden() || !memory.behind && !follows()) rest();
    else if (newRuns()) readNow();
    else handle ??= timer(readNow);
  }
  function settle(view: unknown): void {
    reading = false;
    if (closed.signal.aborted) return;
    const changed = memory.behind;
    countRead();
    if (view === undefined) memory.behind = true;
    if (changed) readNow();
    else follow();
  }
  function readNow(): void {
    rest();
    if (reading || isHidden()) return;
    reading = true;
    memory.behind = false;
    void read(closed.signal).then(settle, () => settle(undefined));
  }
  function close(): void {
    memory.behind ||= reading;
    closed.abort();
    rest();
  }
  return { follow, readNow, close };
}

type ServedReads = ReadPorts & Readonly<{
  runs: Follow;
  version: (changes: AssistantChanges | undefined) => string | undefined;
  subscribe?: ChatReadPorts['subscribe'];
}>;

function createServedReads(ports: ServedReads) {
  const memory: Memory = { version: undefined, behind: false };
  const { runs, version } = ports;
  return (open: boolean, rows: RowStore | undefined): () => void => {
    const { follow, readNow, close } = createReader(ports, memory, runs);
    const rowsChanged = () => {
      const next = version(rows?.assistantChanges());
      if (next === undefined || next === memory.version) return;
      memory.version = next;
      memory.behind = true;
      readNow();
    };
    const visibilityChanged = () => {
      if (open || memory.behind || runs.follows()) readNow();
      else follow();
    };
    const stops = [ports.subscribe?.(follow), rows?.subscribe(rowsChanged)];
    document.addEventListener('visibilitychange', visibilityChanged);
    if (open) memory.behind = true;
    rowsChanged();
    if (memory.behind || runs.follows()) readNow();
    return () => {
      close();
      document.removeEventListener('visibilitychange', visibilityChanged);
      for (const stop of stops) stop?.();
    };
  };
}

export function createChatReads({ chatId, snapshot, ...ports }: ChatReadPorts) {
  return createServedReads({ ...ports, runs: createRunFollow(snapshot), version: changes => chatVersion(changes, chatId) });
}

export function createListReads(ports: ReadPorts) {
  return createServedReads({ ...ports, runs: noFollow, version: changes => changes && `${changes.serverId}:${String(changes.change)}` });
}
