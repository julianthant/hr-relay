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

export type WorkerBaseline = "eager" | "on-use" | "rebuild";

interface WorkerTables { readonly json: string; readonly batchVersions: ReadonlyMap<string, number> }

export interface LiveRunFacts { readonly sum: bigint; readonly claimedIds: readonly string[] }

export function liveRunDigest(run: RunRecord): bigint {
  const lifecycle = run.lifecycle.state === "claimed" || run.lifecycle.state === "validating" || run.lifecycle.state === "running"
    ? { ...run.lifecycle, heartbeatAt: undefined } : run.lifecycle;
  return BigInt(`0x${sha256Hex(JSON.stringify([run.envelope, run.displayName, run.runNumber, run.sessionId, run.appVersion,
    lifecycle, run.cancelRequested, run.pause]))}`);
}

export function liveRunFactsOf(runs: readonly RunRecord[]): LiveRunFacts {
  return { sum: runs.reduce((total, run) => total + liveRunDigest(run), 0n),
    claimedIds: runs.filter(run => runClaim(run) !== undefined).map(run => run.envelope.runId).sort() };
}

function workerTables(authority: QueueProjectionReadDeps["authority"]): WorkerTables {
  const pools = authority.listWorkerPools().map((pool) => ({
    workflowId: pool.workflow,
    desiredWorkers: pool.desiredWorkers,
    version: pool.version,
    plannedBy: pool.plannedBy,
    plannedAt: pool.plannedAt,
  }));
  const batches = authority.listRunBatches().map(({ sessionId, version }) => ({ sessionId, version })).sort((a, b) => a.sessionId.localeCompare(b.sessionId));
  return { json: JSON.stringify({ pools, batches }), batchVersions: new Map(batches.map(({ sessionId, version }) => [sessionId, version])) };
}

interface StoredCache { runs?: { key: number; facts: LiveRunFacts }; tables?: { key: number } & WorkerTables }

function cachedRunFacts(deps: QueueProjectionReadDeps, cache: StoredCache): LiveRunFacts {
  const key = deps.authority.changeKey?.();
  if (key !== undefined && cache.runs?.key === key) return cache.runs.facts;
  const facts = liveRunFactsOf(listCanonicalRuns(deps.reader, "live"));
  if (key !== undefined) cache.runs = { key, facts };
  return facts;
}

function storeRunFacts(deps: QueueProjectionReadDeps, cache: StoredCache, facts: LiveRunFacts): void {
  const key = deps.authority.changeKey?.();
  if (key !== undefined) cache.runs = { key, facts };
}

function cachedWorkerTables(authority: QueueProjectionReadDeps["authority"], cache: StoredCache): WorkerTables {
  const key = authority.workerTablesKey?.();
  if (key !== undefined && cache.tables?.key === key) return cache.tables;
  const tables = workerTables(authority);
  if (key !== undefined) cache.tables = { key, ...tables };
  return tables;
}

function liveFacts(authority: QueueProjectionReadDeps["authority"], claimedIds: readonly string[]): string {
  const workers = authority.workerMembers?.().map(view => ({ workerId: view.member.workerId, lifetimeId: view.lifetimeId, version: view.version,
    duoLeases: authority.heldDuoLeases?.(view.member.workerId) }));
  const writeInFlight = claimedIds.map((id) => [id, authority.writeInFlight?.(id)]);
  const members = authority.listWorkerSlots?.();
  const startupPending = [...new Set(members?.map(member => member.workflow))].filter(workflowId => authority.workerStartupPending?.(workflowId) === true);
  const samples = authority.listSampleWorkerSlots?.();
  return JSON.stringify({ members, samples, workers, writeInFlight, startupPending });
}

export class QueueWorkerAuthority {
  readonly #deps: QueueProjectionReadDeps;
  #fingerprint: string | undefined;
  #background?: BackgroundWorkerFacts;
  #foreground?: { fingerprint: string };
  #publishedBatchVersions: ReadonlyMap<string, number> = new Map();
  readonly #stored: StoredCache = {};
  readonly #baselineAtRebuild: boolean;

  constructor(deps: QueueProjectionReadDeps, baseline: WorkerBaseline = deps.reader.dayRuns === undefined ? "eager" : "on-use") {
    this.#deps = deps;
    this.#baselineAtRebuild = baseline === "rebuild";
    if (baseline === "eager") this.#fingerprint = this.#capture();
  }

  changed(): boolean {
    if (this.#fingerprint === undefined && this.#baselineAtRebuild) return false;
    const baseline = this.#fingerprint ??= this.#capture();
    const fingerprint = this.#capture();
    if (fingerprint === baseline) return false;
    this.#fingerprint = fingerprint;
    return true;
  }

  hasBackground(): boolean {
    return this.#background !== undefined;
  }

  batchChanged(sessionId: string, version: number): boolean {
    return this.#publishedBatchVersions.get(sessionId) !== version;
  }

  recordSnapshot(runs: LiveRunFacts): void {
    this.#fingerprint = this.#capture(runs);
    this.#foreground = { fingerprint: this.#background === undefined ? this.#fingerprint : this.#captureStored(runs) };
  }

  rebaseline(runs?: LiveRunFacts): void {
    if (runs !== undefined) storeRunFacts(this.#deps, this.#stored, runs);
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

  observeBackground(readUnchanged: () => boolean): { readonly first: boolean; current(): boolean } {
    const foregroundAtRead = this.#foreground;
    return { first: this.#background === undefined,
      current: () => (this.#foreground === undefined || this.#foreground === foregroundAtRead) && readUnchanged() };
  }

  publishBatches(batches: ReadonlyMap<string, number>): void {
    this.#publishedBatchVersions = batches;
  }

  settleBackground(first: boolean, startupUnchanged: () => boolean, currentRunFacts: () => LiveRunFacts | undefined): void {
    if (first && startupUnchanged()) this.#fingerprint = this.#capture();
    const foreground = this.#foreground;
    this.#foreground = undefined;
    if (foreground === undefined) return;
    if (this.#fingerprint === undefined && this.#baselineAtRebuild) return;
    const baseline = this.#fingerprint ??= this.#capture();
    const fingerprint = this.#capture();
    if (fingerprint === baseline) return;
    const current = this.#deps.reader.withRunTreeSnapshot([], () => {
      const facts = currentRunFacts();
      return facts === undefined ? undefined : this.#captureStored(facts, false);
    });
    if (current === foreground.fingerprint) this.#fingerprint = fingerprint;
  }

  #capture(canonicalRuns?: LiveRunFacts): string {
    return this.#background === undefined ? this.#captureStored(canonicalRuns) : this.#captureBackground(this.#background);
  }

  #captureStored(canonicalRuns?: LiveRunFacts, publishBatches = true): string {
    const runs = canonicalRuns ?? cachedRunFacts(this.#deps, this.#stored);
    const tables = cachedWorkerTables(this.#deps.authority, this.#stored);
    if (publishBatches) this.#publishedBatchVersions = tables.batchVersions;
    return liveFacts(this.#deps.authority, runs.claimedIds) + tables.json + runs.sum.toString(16);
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
