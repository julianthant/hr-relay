import { runClaim, type RunRecord } from "../../../../models/run/record.js";
import type { BrowserSystemId, IsoInstant } from "../../../../rules/identity/ids.js";
import { sha256Hex } from "../../../../rules/validation/sha256.js";
import type { DashboardBackgroundReadResult } from "../../../storage/sqlite/dashboard-background-read-worker.js";
import { listCanonicalRuns } from "../../queries/canonical-runs.js";
import type { QueueProjectionReadDeps } from "./projection-types.js";

export interface BackgroundWorkerFacts {
  fingerprint: string;
  slotWorkflows: DashboardBackgroundReadResult["workers"]["slotWorkflows"];
  leases: Map<string, { system: BrowserSystemId; since: IsoInstant }[]>;
}

type StoredBatches = readonly { sessionId: string; version: number }[];
interface StoredFacts { readonly storeJson: string; readonly claimedIds: readonly string[]; readonly batches: StoredBatches }

/** The live runs a fingerprint covers: a commutative digest sum, so one run's change replaces only its own term. */
export interface LiveRunFacts { readonly sum: bigint; readonly claimedIds: readonly string[] }

/** The run facts the worker authority covers, as one digest term. */
export function liveRunDigest(run: RunRecord): bigint {
  const lifecycle = run.lifecycle.state === "claimed" || run.lifecycle.state === "validating" || run.lifecycle.state === "running"
    ? { ...run.lifecycle, heartbeatAt: undefined } : run.lifecycle;
  // Served step interrupts change with the pause request and the write fence.
  return BigInt(`0x${sha256Hex(JSON.stringify([run.envelope, run.displayName, run.runNumber, run.sessionId, run.appVersion,
    lifecycle, run.cancelRequested, run.pause]))}`);
}

export function liveRunFactsOf(runs: readonly RunRecord[]): LiveRunFacts {
  return { sum: runs.reduce((total, run) => total + liveRunDigest(run), 0n),
    claimedIds: runs.filter(run => runClaim(run) !== undefined).map(run => run.envelope.runId).sort() };
}

/** The stored worker pools, batch revisions and live runs that a fingerprint covers. */
function storedFacts(authority: QueueProjectionReadDeps["authority"], runs: LiveRunFacts): StoredFacts {
  const pools = authority.listWorkerPools().map((pool) => ({
    workflowId: pool.workflow,
    desiredWorkers: pool.desiredWorkers,
    version: pool.version,
    plannedBy: pool.plannedBy,
    plannedAt: pool.plannedAt,
  }));
  const batches = authority.listRunBatches().map(({ sessionId, version }) => ({ sessionId, version })).sort((a, b) => a.sessionId.localeCompare(b.sessionId));
  return { storeJson: JSON.stringify({ pools, batches, runs: runs.sum.toString(16) }), claimedIds: runs.claimedIds, batches };
}

/** The live worker members, slots and write fences that a fingerprint covers. */
function liveFacts(authority: QueueProjectionReadDeps["authority"], claimedIds: readonly string[]): string {
  const workers = authority.workerMembers?.().map(view => ({ workerId: view.member.workerId, lifetimeId: view.lifetimeId, version: view.version,
    duoLeases: authority.heldDuoLeases?.(view.member.workerId) }));
  const writeInFlight = claimedIds.map((id) => [id, authority.writeInFlight?.(id)]);
  const members = authority.listWorkerSlots?.();
  const startupPending = [...new Set(members?.map(member => member.workflow))].filter(workflowId => authority.workerStartupPending?.(workflowId) === true);
  const samples = authority.listSampleWorkerSlots?.();
  return JSON.stringify({ members, samples, workers, writeInFlight, startupPending });
}

/** The worker authority the Queue last published, and the background and foreground observations that move it. */
export class QueueWorkerAuthority {
  readonly #deps: QueueProjectionReadDeps;
  #fingerprint: string;
  #background?: BackgroundWorkerFacts;
  #foreground?: { fingerprint: string };
  #publishedBatchVersions: ReadonlyMap<string, number> = new Map();
  #storedCanonical: ({ key: number } & StoredFacts) | undefined;

  constructor(deps: QueueProjectionReadDeps) {
    this.#deps = deps;
    this.#fingerprint = this.#capture();
  }

  /** Captures the fingerprint again and reports whether it moved. */
  changed(): boolean {
    const fingerprint = this.#capture();
    if (fingerprint === this.#fingerprint) return false;
    this.#fingerprint = fingerprint;
    return true;
  }

  hasBackground(): boolean {
    return this.#background !== undefined;
  }

  batchChanged(sessionId: string, version: number): boolean {
    return this.#publishedBatchVersions.get(sessionId) !== version;
  }

  /** A published snapshot fixes the fingerprint at its runs, and the foreground identity the worker must match. */
  recordSnapshot(runs: LiveRunFacts): void {
    this.#fingerprint = this.#capture(runs);
    this.#foreground = { fingerprint: this.#background === undefined ? this.#fingerprint : this.#captureStored(runs) };
  }

  rebaseline(runs?: LiveRunFacts): void {
    this.#fingerprint = this.#capture(runs);
  }

  clearForeground(): void {
    this.#foreground = undefined;
  }

  dropBackground(): void {
    this.#background = undefined;
  }

  admitBackground(workers: BackgroundWorkerFacts): void {
    this.#background = workers;
  }

  /** Whether this poll's worker facts still match the foreground snapshot it began under. */
  observeBackground(readUnchanged: () => boolean): { readonly first: boolean; current(): boolean } {
    const foregroundAtRead = this.#foreground;
    return { first: this.#background === undefined,
      current: () => (this.#foreground === undefined || this.#foreground === foregroundAtRead) && readUnchanged() };
  }

  publishBatches(batches: ReadonlyMap<string, number>): void {
    this.#publishedBatchVersions = batches;
  }

  /** Settles a live poll: the first rebaselines when startup facts match; a foreground snapshot the worker caught up to is adopted. */
  settleBackground(first: boolean, startupUnchanged: () => boolean, currentRunFacts: () => LiveRunFacts | undefined): void {
    // The worker uses a different fingerprint format. Only rebaseline silently when the startup facts still match.
    if (first && startupUnchanged()) this.#fingerprint = this.#capture();
    // Commands can publish the same authority before the worker catches up.
    const foreground = this.#foreground;
    this.#foreground = undefined;
    if (foreground === undefined) return;
    const fingerprint = this.#capture();
    if (fingerprint === this.#fingerprint) return;
    const current = this.#deps.reader.withRunTreeSnapshot([], () => {
      const facts = currentRunFacts();
      return facts === undefined ? undefined : this.#captureStored(facts, false);
    });
    if (current === foreground.fingerprint) this.#fingerprint = fingerprint;
  }

  #capture(canonicalRuns?: LiveRunFacts): string {
    return this.#background === undefined ? this.#captureStored(canonicalRuns) : this.#captureBackground(this.#background);
  }

  /** Capture shared authority at a snapshot/reconcile boundary, including the batch revisions row patches may expose. */
  #captureStored(canonicalRuns?: LiveRunFacts, publishBatches = true): string {
    const authority = this.#deps.authority;
    const key = authority.changeKey?.();
    let built: StoredFacts | undefined = canonicalRuns === undefined && key !== undefined && this.#storedCanonical?.key === key ? this.#storedCanonical : undefined;
    if (built === undefined) {
      built = storedFacts(authority, canonicalRuns ?? liveRunFactsOf(listCanonicalRuns(this.#deps.reader, "live")));
      if (key !== undefined) this.#storedCanonical = { key, ...built };
    }
    const fingerprint = liveFacts(authority, built.claimedIds) + built.storeJson;
    if (publishBatches) this.#publishedBatchVersions = new Map(built.batches.map(({ sessionId, version }) => [sessionId, version]));
    return fingerprint;
  }

  #captureBackground(facts: BackgroundWorkerFacts): string {
    const members = this.#deps.authority.workerMembers?.().map(view => ({
      workerId: view.member.workerId, lifetimeId: view.lifetimeId, version: view.version,
      duoLeases: facts.leases.get(view.member.workerId) ?? [],
    }));
    const startupPending = facts.slotWorkflows.filter(workflow => this.#deps.authority.workerStartupPending?.(workflow));
    return JSON.stringify([facts.fingerprint, members, startupPending]);
  }
}
