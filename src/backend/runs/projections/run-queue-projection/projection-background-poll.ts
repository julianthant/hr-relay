import type { DashboardBackgroundReadRequest, DashboardBackgroundReadResult } from "../../../storage/sqlite/dashboard-background-read-worker.js";
import { PROJECTION_SPAN_TYPES, type QueueLogs, type QueueLogsPoll } from "./projection-logs.js";
import type { BackgroundWorkerFacts, LiveRunFacts, QueueWorkerAuthority } from "./projection-worker-authority.js";

const BACKGROUND_PAGE_SIZE = 32;

type WorkerPage = DashboardBackgroundReadResult["workers"];

/** The worker facts of one poll, gathered across its pages. */
class WorkerFactsPages {
  readonly workers: BackgroundWorkerFacts;
  readonly batches = new Map<string, number>();
  expiry = Infinity;
  more = true;

  constructor(fingerprint: string) {
    this.workers = { fingerprint, slotWorkflows: [], leases: new Map() };
  }

  add(page: WorkerPage): void {
    this.workers.slotWorkflows.push(...page.slotWorkflows);
    for (const batch of page.batchVersions) this.batches.set(batch.sessionId, batch.version);
    for (const lease of page.heldDuoLeases) {
      this.expiry = Math.min(this.expiry, Date.parse(lease.expiresAt));
      const leases = this.workers.leases.get(lease.workerId) ?? [];
      leases.push({ system: lease.system, since: lease.since });
      this.workers.leases.set(lease.workerId, leases);
    }
    this.more = page.next !== null;
  }
}

interface QueueBackgroundPoll {
  readonly read: (request: DashboardBackgroundReadRequest) => Promise<DashboardBackgroundReadResult>;
  readonly nowMs: number;
  readonly workerRevisionState?: () => { readUnchanged: boolean; startupUnchanged: boolean };
  readonly logs: QueueLogs;
  readonly workers: QueueWorkerAuthority;
  readonly currentRunFacts: () => LiveRunFacts | undefined;
  /** Publishes the worker authority the poll settled. */
  readonly reconcile: () => void;
}

type Observation = ReturnType<QueueWorkerAuthority["observeBackground"]>;
type PageRun = Pick<QueueBackgroundPoll, "read" | "nowMs" | "workers"> & { readonly replay: QueueLogsPoll; readonly observation: Observation };

/** Reads every page through the first page's bound, in page order; undefined once a newer read overtook this one. */
async function readPages({ read, nowMs, workers, replay, observation }: PageRun): Promise<{ through: number; facts: WorkerFactsPages } | undefined> {
  const request = { limit: BACKGROUND_PAGE_SIZE, nowMs, ...(replay.rebuilding ? { spanTypes: PROJECTION_SPAN_TYPES } : {}) };
  let page = await read({ ...request, after: replay.after });
  const { through } = page;
  const facts = new WorkerFactsPages(page.workers.fingerprint);
  for (;;) {
    if (!replay.current()) return undefined;
    if (facts.more) {
      facts.add(page.workers);
      // A timeline snapshot carries worker state too. Capture its admitted fingerprint before publishing it.
      if (!facts.more && !replay.rebuilding && observation.current()) workers.admitBackground(facts.workers);
    }
    replay.take(page);
    if (page.cursor >= through && !facts.more) return { through, facts };
    const workerCursor = facts.more ? page.workers.next : null;
    page = await read({ ...request, after: page.cursor, through, ...(workerCursor === null ? {} : { workerCursor }) });
  }
}

/**
 * One paged background read: worker facts reach the worker authority and log pages reach the Logs, in page order.
 * Resolves to the earliest held Duo lease expiry, or undefined when a newer read overtook this one.
 */
export async function pollQueueBackground({ read, nowMs, workerRevisionState, logs, workers, currentRunFacts, reconcile }: QueueBackgroundPoll): Promise<number | undefined> {
  const replay = logs.openPoll();
  const observation = workers.observeBackground(() => workerRevisionState?.().readUnchanged !== false);
  const pages = await readPages({ read, nowMs, workers, replay, observation });
  if (pages === undefined || !await replay.finish(BACKGROUND_PAGE_SIZE)) return undefined;
  // Fold the timeline even when a concurrent commit requires a fresh read of worker authority.
  if (!replay.rebuilding && !observation.current()) return undefined;
  workers.publishBatches(pages.facts.batches);
  if (replay.rebuilding) {
    workers.admitBackground(pages.facts.workers);
    replay.adopt(pages.through);
  } else {
    workers.settleBackground(observation.first, () => workerRevisionState?.().startupUnchanged === true, currentRunFacts);
  }
  reconcile();
  return pages.facts.expiry;
}
