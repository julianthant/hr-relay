import { ASSISTANT_CHANGED_CHATS_MAX, type AssistantChanges } from '../../../models/dashboard/subscription.js';
import type { RowStore } from '../../client/index.js';
import type { AssistantMessage, AssistantState } from './assistant-model.js';
import type { FreshRead } from './assistant-history-store.js';
import type { ProgressTimer } from './assistant-progress-reads.js';

const MISSING_RUN_READS = 3;

type ReadPorts = Readonly<{
  takeFresh?: () => FreshRead | undefined;
  read: (signal: AbortSignal) => Promise<unknown>;
  timer: ProgressTimer;
}>;
type ChatReadPorts = ReadPorts & Readonly<{
  chatId: string;
  snapshot: () => AssistantState;
  subscribe: (listener: () => void) => () => void;
  responsePending: () => boolean;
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

const replyWaits = ({ turnQueue }: AssistantState) => turnQueue !== undefined && (turnQueue.activeId !== null || turnQueue.items.length > 0);
const isHidden = () => document.visibilityState === 'hidden';

function createRunFollow(snapshot: ChatReadPorts['snapshot']) {
  let missingRuns = '';
  let missingReads = 0;
  const isNew = (runIds: string) => runIds !== '' && runIds !== missingRuns;
  return {
    follows: (open: boolean) => {
      const state = snapshot();
      const runIds = missingRunIds(state);
      return open && replyWaits(state) || isNew(runIds) || runIds !== '' && missingReads < MISSING_RUN_READS;
    },
    newRuns: () => isNew(missingRunIds(snapshot())),
    countRead: () => {
      const runIds = missingRunIds(snapshot());
      missingReads = missingRuns === runIds ? missingReads + 1 : 1;
      missingRuns = runIds;
    },
  };
}

type Memory = { version: string | undefined; behind: boolean; failed: boolean; deferred: boolean };

type Follow = Readonly<{ follows: (open: boolean) => boolean; newRuns: () => boolean; countRead: () => void }>;
const noFollow: Follow = { follows: () => false, newRuns: () => false, countRead: () => {} };

type ServedReads = ReadPorts & Readonly<{
  runs: Follow;
  version: (changes: AssistantChanges | undefined) => string | undefined;
  subscribe?: ChatReadPorts['subscribe'];
  responsePending?: ChatReadPorts['responsePending'];
  cancelOnHide?: true;
}>;

type PendingRead = { controller: AbortController; pushed: boolean };

function createReader({ read, timer, runs, responsePending, cancelOnHide }: ServedReads, memory: Memory, open: boolean) {
  let closed = false;
  let handle: ReturnType<typeof setTimeout> | undefined;
  let reading: PendingRead | undefined;
  let requested = false;
  const blocked = () => closed || reading !== undefined || isHidden();
  function rest(): void {
    clearTimeout(handle);
    handle = undefined;
  }
  function follow(): void {
    if (blocked() || responsePending?.() === true) rest();
    else if (requested || memory.behind || memory.deferred || runs.newRuns()) readNow();
    else if (runs.follows(open) || open && memory.failed) handle ??= timer(readNow);
    else rest();
  }
  function settle(request: PendingRead, view: unknown): void {
    if (reading !== request) return;
    reading = undefined;
    runs.countRead();
    memory.failed = view === undefined;
    memory.deferred = view === 'deferred';
    follow();
  }
  function readNow(): void {
    rest();
    if (blocked()) return;
    if (responsePending?.() === true) {
      requested = true;
      return;
    }
    requested = false;
    const request = { controller: new AbortController(), pushed: memory.behind || memory.deferred };
    reading = request;
    memory.behind = false;
    memory.deferred = false;
    void read(request.controller.signal).then(view => settle(request, view), () => settle(request, undefined));
  }
  function cancel(closing = false): void {
    if (closing) closed = true;
    rest();
    if (reading === undefined) return;
    const request = reading;
    reading = undefined;
    memory.behind ||= request.pushed;
    request.controller.abort();
  }
  return { follow, readNow, hide: cancelOnHide ? cancel : rest, close: () => cancel(true) };
}

function createServedReads(ports: ServedReads) {
  const memory: Memory = { version: undefined, behind: false, failed: false, deferred: false };
  const { runs, version } = ports;
  return (open: boolean, rows: RowStore | undefined): () => void => {
    const fresh = ports.takeFresh?.();
    if (fresh !== undefined) memory.version = version(fresh.changes);
    const { follow, readNow, hide, close } = createReader(ports, memory, open);
    const rowsChanged = () => {
      const next = version(rows?.assistantChanges());
      if (next === undefined || next === memory.version) return;
      memory.version = next;
      memory.behind = true;
      readNow();
    };
    const visibilityChanged = () => {
      if (isHidden()) hide();
      else if (open || memory.behind || memory.deferred || runs.follows(open)) readNow();
      else follow();
    };
    const stops = [ports.subscribe?.(follow), rows?.subscribe(rowsChanged)];
    document.addEventListener('visibilitychange', visibilityChanged);
    rowsChanged();
    if (open && (fresh === undefined || memory.failed)) readNow();
    else follow();
    return () => {
      close();
      document.removeEventListener('visibilitychange', visibilityChanged);
      for (const stop of stops) stop?.();
    };
  };
}

export function createChatReads({ chatId, snapshot, ...ports }: ChatReadPorts) {
  return createServedReads({ ...ports, cancelOnHide: true, runs: createRunFollow(snapshot), version: changes => chatVersion(changes, chatId) });
}

export function createListReads(ports: ReadPorts) {
  return createServedReads({ ...ports, runs: noFollow, version: changes => changes && `${changes.serverId}:${String(changes.change)}` });
}
