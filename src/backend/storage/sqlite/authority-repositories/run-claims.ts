import { z } from "zod";
import { CHANGE_LOG_TABLE } from "../../../../models/config/authority.js";
import { ConfigSnapshotRecordSchema } from "../../../../models/config/snapshot.js";
import { RunRecordSchema, runClaim, type RunRecord } from "../../../../models/run/record.js";
import { RunIdSchema } from "../../../../rules/identity/ids.js";
import { interruptTransition } from "../../../../rules/runs/run-interrupt.js";
import type { AuthorityRepositories } from "../authority-repositories.js";
import { runRecordFromRow } from "../run-record-row.js";
import { RunClaimOutcomeSchema, RunClaimRequestSchema, RunHeartbeatOutcomeSchema, RunHeartbeatRequestSchema, type RunClaimRequest } from "../run-store-contracts.js";
import type { AuthorityClaimOperations, AuthorityConnection, AuthorityDelegationOperations, AuthorityNativeReads, AuthorityWriteReads } from "./connection.js";

type RunClaimConnection = Pick<AuthorityConnection, "authorityWrite" | "exec" | "prepare" | "readRecord" | "withAuthorityTransaction"> & Readonly<{
  claims: AuthorityClaimOperations;
  delegation: Pick<AuthorityDelegationOperations, "continuationDelegationGroups" | "getRun">;
  nativeReads: Pick<AuthorityNativeReads, "appendRunStateFact" | "assertNativeSchema" | "changeLogHighWater" | "readIntPragma">;
  runRows: Pick<AuthorityConnection["runRows"], "read" | "write">;
  writeReads: Pick<AuthorityWriteReads, "authenticDescendantHome" | "workerSlot">;
}>;
type Runs = AuthorityRepositories["runs"];
type RunClaimRepository = Pick<Runs, "claimEligible" | "claimNext" | "renewClaim">;
type CanonicalRunClaimOutcome = ReturnType<Runs["claimEligible"]>;
type Statement = ReturnType<AuthorityConnection["prepare"]>;
type ClaimMode = Readonly<{ canonical: boolean; admit?: ((run: RunRecord) => void) | undefined; eligible?: ((run: RunRecord) => boolean) | undefined }>;
type RouteRefresh = Readonly<{ reset: boolean; cursor: number | undefined; schemaCookie: number; high: number }>;

const HeldRunRowSchema = z.strictObject({ run_id: z.string().nullable() });

/** A queued run's ancestors and the workflow of its root; the home stays null when the chain cannot be read. */
function routeHome(parent: Statement, anchor: unknown, id: string): Readonly<{ ancestors: Set<string>; home: string | null }> {
  const ancestors = new Set<string>();
  let row: unknown = anchor, current: string | undefined = id, home: string | null = null;
  while (current !== undefined && ancestors.size < 16 && !ancestors.has(current)) {
    ancestors.add(current);
    if (row === undefined) break;
    let run: RunRecord;
    try { run = runRecordFromRow(row); } catch { break; }
    current = run.envelope.parent?.runId;
    if (current === undefined) home = run.envelope.workflow;
    else if (ancestors.size < 16 && !ancestors.has(current)) row = parent.get(current);
  }
  return { ancestors, home };
}

function rebuildClaimRoutes(connection: RunClaimConnection, { reset, cursor, schemaCookie, high }: RouteRefresh): void {
  if (reset) connection.exec("DELETE FROM temp.claim_routes");
  const affected = reset || cursor === undefined
    ? connection.prepare(`SELECT id FROM runs INDEXED BY runs_owner_idx
            WHERE owner_worker_id IS NULL AND state='queued' AND pause_state IS NULL`).all()
    : connection.prepare(`WITH changed(id) AS (
            SELECT DISTINCT json_extract(row_key,'$[0]') FROM ${CHANGE_LOG_TABLE} WHERE seq>? AND table_name='runs'
          ) SELECT id FROM changed UNION SELECT ancestor.run_id FROM changed
            JOIN temp.claim_route_ancestors AS ancestor ON ancestor.ancestor_id=changed.id`).all(cursor);
  const remove = connection.prepare("DELETE FROM temp.claim_routes WHERE run_id=?");
  const queued = connection.prepare("SELECT * FROM runs WHERE id=? AND state='queued' AND pause_state IS NULL");
  const parent = connection.prepare("SELECT * FROM runs WHERE id=?");
  const route = connection.prepare("INSERT INTO temp.claim_routes VALUES(?,?)");
  const link = connection.prepare("INSERT INTO temp.claim_route_ancestors VALUES(?,?)");
  for (const { id } of z.array(z.strictObject({ id: RunIdSchema })).parse(affected)) {
    if (!reset) remove.run(id);
    const anchor = queued.get(id);
    if (anchor === undefined) continue;
    const { ancestors, home } = routeHome(parent, anchor, id);
    // Unknown routes stay in every home's ordered candidates and go through the original refusal checks.
    route.run(id, home);
    for (const ancestor of ancestors) link.run(ancestor, id);
  }
  connection.prepare("INSERT OR REPLACE INTO temp.claim_route_state VALUES(1,?,?)").run(schemaCookie, high);
}

/** Whether the change log since `cursor` has a gap, so the routes cannot be patched from it. */
function routesNeedReset(connection: RunClaimConnection, cursor: number | undefined, high: number): boolean {
  const tail = cursor === undefined ? undefined : z.strictObject({ count: z.number(), newest: z.number().nullable() })
    .parse(connection.prepare(`SELECT count(*) AS count,max(seq) AS newest FROM ${CHANGE_LOG_TABLE} WHERE seq>?`).get(cursor));
  return cursor === undefined || tail?.count !== high - cursor || (tail.newest ?? cursor) !== high;
}

function refreshClaimRoutes(connection: RunClaimConnection): void {
  connection.exec(`CREATE TEMP TABLE IF NOT EXISTS claim_routes(run_id TEXT PRIMARY KEY,home TEXT);
      CREATE INDEX IF NOT EXISTS temp.claim_routes_home_idx ON claim_routes(home);
      CREATE TEMP TABLE IF NOT EXISTS claim_route_ancestors(ancestor_id TEXT NOT NULL,
        run_id TEXT NOT NULL REFERENCES claim_routes(run_id) ON DELETE CASCADE,PRIMARY KEY(ancestor_id,run_id));
      CREATE INDEX IF NOT EXISTS temp.claim_route_ancestors_run_idx ON claim_route_ancestors(run_id);
      CREATE TEMP TABLE IF NOT EXISTS claim_route_state(id INTEGER PRIMARY KEY CHECK(id=1),schema_cookie INTEGER NOT NULL,cursor INTEGER NOT NULL);`);
  const prior = z.strictObject({ schema_cookie: z.number(), cursor: z.number() }).optional()
    .parse(connection.prepare("SELECT schema_cookie,cursor FROM temp.claim_route_state WHERE id=1").get());
  const schemaCookie = connection.nativeReads.readIntPragma("schema_version"), high = connection.nativeReads.changeLogHighWater();
  if (prior?.schema_cookie === schemaCookie && prior.cursor === high) return;
  if ((prior?.schema_cookie ?? connection.claims.changeReaderSchemaCookie()) !== schemaCookie) connection.nativeReads.assertNativeSchema();
  const cursor = prior?.schema_cookie === schemaCookie ? prior.cursor : undefined;
  const reset = routesNeedReset(connection, cursor, high);
  connection.claims.withTemporaryChanges(() => { rebuildClaimRoutes(connection, { reset, cursor, schemaCookie, high }); });
}

/** The worker's slot when it may claim for the requested workflow. */
function claimingSlot(connection: RunClaimConnection, request: RunClaimRequest) {
  const slot = connection.writeReads.workerSlot(request.workerId);
  // A paused worker takes no run; the pause commit and this claim serialize in SQLite.
  if (slot === undefined || slot.retiredAt !== null || slot.workflow !== request.workflow || slot.paused) return undefined;
  return slot;
}

/** The refusal for stale runtime settings or a worker that already holds a run; a plain claim throws instead. */
function staleOrBusyRefusal(connection: RunClaimConnection, request: RunClaimRequest, canonical: boolean): CanonicalRunClaimOutcome | undefined {
  if (request.runtimeConfig !== undefined) {
    if (!connection.claims.matchesClaim(request.runtimeConfig)) {
      if (canonical) return { state: "refused", refusal: { reason: "runtime-stale" } };
      throw new Error("dashboard runtime settings are stale; restart activation is required");
    }
  }
  const held = HeldRunRowSchema.parse(connection.prepare(`
        SELECT id AS run_id FROM runs
        WHERE owner_worker_id = ? AND state IN ('claimed', 'validating', 'running')
        LIMIT 1
      `).get(request.workerId) ?? { run_id: null });
  if (held.run_id !== null) {
    if (canonical) return { state: "refused", refusal: { reason: "worker-busy", runId: RunIdSchema.parse(held.run_id) } };
    throw new Error(`worker ${request.workerId} already holds active run ${held.run_id}`);
  }
  return undefined;
}

function claimCandidates(connection: RunClaimConnection, request: RunClaimRequest, home: string, routed: boolean): readonly unknown[] {
  if (routed) refreshClaimRoutes(connection);
  return !routed
    ? connection.prepare(`SELECT * FROM runs INDEXED BY runs_queued_idx WHERE workflow=? AND state='queued' AND pause_state IS NULL
          ORDER BY CASE priority WHEN 'interactive' THEN 0 ELSE 1 END,created_at,id`).all(request.workflow)
    : connection.prepare(`SELECT run.* FROM temp.claim_routes AS route INDEXED BY claim_routes_home_idx
          CROSS JOIN runs AS run ON run.id=route.run_id WHERE route.home=? OR route.home IS NULL
          ORDER BY CASE run.priority WHEN 'interactive' THEN 0 ELSE 1 END,run.created_at,run.id`).all(home);
}

/** The candidate as reconciled with its delegations, or undefined when it may not be claimed yet. */
function readyCandidate(connection: RunClaimConnection, request: RunClaimRequest, candidate: RunRecord, filter: Readonly<{ home: string; eligible: ClaimMode["eligible"] }>): RunRecord | undefined {
  if (filter.eligible !== undefined && (!connection.writeReads.authenticDescendantHome(candidate, filter.home) || !filter.eligible(candidate))) return undefined;
  if (candidate.envelope.continuation !== undefined && connection.delegation.continuationDelegationGroups(candidate.envelope)
    .some(({ group }) => group.children.some(({ child }) => child.lifecycle.state !== "terminal"))) return undefined;
  connection.claims.authenticateDelegationRefresh(candidate);
  connection.claims.reconcileDependencies(candidate.envelope.runId, request.now);
  const reconciled = connection.delegation.getRun(candidate.envelope.runId);
  if (reconciled?.delegationRefresh?.phase === "waiting") return undefined;
  if (connection.claims.dependencyReadiness(candidate.envelope.runId, candidate.cancelRequested === true ? "cancel" : "join").state !== "ready") return undefined;
  return reconciled ?? candidate;
}

function selectClaim(connection: RunClaimConnection, request: RunClaimRequest, candidates: readonly unknown[], filter: Readonly<{ home: string; eligible: ClaimMode["eligible"] }>) {
  let current: RunRecord | undefined;
  let nextEligibleAt: string | undefined;
  for (const row of candidates) {
    const candidate = runRecordFromRow(row);
    const ready = readyCandidate(connection, request, candidate, filter);
    if (ready === undefined) continue;
    const notBefore = candidate.lifecycle.state === "queued" ? candidate.lifecycle.notBefore : undefined;
    if (notBefore !== undefined && Date.parse(notBefore) > Date.parse(request.now)) {
      if (nextEligibleAt === undefined || Date.parse(notBefore) < Date.parse(nextEligibleAt)) nextEligibleAt = notBefore;
      continue;
    }
    current = ready;
    break;
  }
  return { current, nextEligibleAt };
}

/** The refusal when the run's config fingerprint or stored snapshot does not match the worker's boot; a plain claim throws instead. */
function configRefusal(connection: RunClaimConnection, request: RunClaimRequest, current: RunRecord, canonical: boolean): CanonicalRunClaimOutcome | undefined {
  if (request.configFingerprint !== undefined) {
    if (!connection.claims.matchesRun(request.configFingerprint, current.envelope.configFingerprint)) {
      if (canonical) return { state: "refused", refusal: { reason: "runtime-stale" } };
      throw new Error(
        `queued run ${current.envelope.runId} config fingerprint `
        + `${current.envelope.configFingerprint} does not match worker boot `
        + request.configFingerprint,
      );
    }
    const snapshot = connection.readRecord(
      "settings_snapshots",
      current.envelope.configSnapshotId,
      ConfigSnapshotRecordSchema,
    );
    if (snapshot === undefined
      || snapshot.fingerprint !== current.envelope.configFingerprint) {
      if (canonical) return { state: "refused", refusal: { reason: "runtime-stale" } };
      throw new Error(
        `queued run ${current.envelope.runId} does not bind an exact stored config snapshot `
        + `${current.envelope.configSnapshotId}`,
      );
    }
  }
  return undefined;
}

function writeClaim(connection: RunClaimConnection, request: RunClaimRequest, current: RunRecord, { canonical, admit }: ClaimMode): CanonicalRunClaimOutcome {
  if (canonical) connection.claims.afterClaimSelection();
  admit?.(current);
  const selected = connection.runRows.read(current.envelope.runId);
  if (connection.claims.runAdmission().state !== "open" || selected?.version !== current.version
    || interruptTransition(selected, { kind: "lifecycle", to: "claimed" }).state === "refused") {
    return canonical ? { state: "refused", refusal: { reason: "none-eligible" } } : { state: "idle" };
  }
  const claimed = RunRecordSchema.parse({
    ...current,
    lifecycle: {
      state: "claimed",
      workerId: request.workerId,
      claimedAt: request.now,
      heartbeatAt: request.now,
    },
    claimGeneration: current.claimGeneration + 1,
    version: current.version + 1,
    updatedAt: request.now,
  });
  connection.runRows.write(claimed, "update");
  connection.authorityWrite("run_state_facts", () => ({ result: undefined,
    changes: connection.nativeReads.appendRunStateFact(claimed.envelope.runId,
      { kind: "claimed", workerId: request.workerId, attempt: claimed.envelope.attempt, at: request.now }) }));
  return RunClaimOutcomeSchema.parse({ state: "claimed", run: claimed });
}

function claimNextRun(connection: RunClaimConnection, input: unknown, mode: ClaimMode & Readonly<{ canonical: false }>): ReturnType<Runs["claimNext"]>;
function claimNextRun(connection: RunClaimConnection, input: unknown, mode: ClaimMode): CanonicalRunClaimOutcome;
function claimNextRun(connection: RunClaimConnection, input: unknown, mode: ClaimMode): CanonicalRunClaimOutcome {
  const request = RunClaimRequestSchema.parse(input);
  const { canonical, eligible } = mode;
  if (canonical && request.runtimeConfig === undefined) {
    return { state: "refused", refusal: { reason: "runtime-stale" } };
  }
  return connection.withAuthorityTransaction((): CanonicalRunClaimOutcome => {
    if (connection.claims.runAdmission().state !== "open") return { state: "idle" };
    const slot = claimingSlot(connection, request);
    if (slot === undefined) {
      if (canonical) return { state: "refused", refusal: { reason: "none-eligible" } };
      throw new Error("worker-claim-membership-unavailable");
    }
    const refusal = staleOrBusyRefusal(connection, request, canonical);
    if (refusal !== undefined) return refusal;
    const candidates = claimCandidates(connection, request, slot.workflow, eligible !== undefined);
    const { current, nextEligibleAt } = selectClaim(connection, request, candidates, { home: slot.workflow, eligible });
    if (current === undefined) return RunClaimOutcomeSchema.parse(nextEligibleAt === undefined
      ? { state: "idle" } : { state: "deferred", nextEligibleAt });
    return configRefusal(connection, request, current, canonical) ?? writeClaim(connection, request, current, mode);
  });
}

function renewClaim(connection: RunClaimConnection, input: unknown) {
  const request = RunHeartbeatRequestSchema.parse(input);
  return connection.withAuthorityTransaction(() => {
    const current = connection.runRows.read(request.runId);
    if (current === undefined) throw new Error(`run ${request.runId} does not exist`);
    const held = runClaim(current);
    if (held === undefined
      || held.workerId !== request.claim.workerId
      || held.claimGeneration !== request.claim.claimGeneration) {
      return RunHeartbeatOutcomeSchema.parse({
        state: "lost",
        message: `run ${request.runId} is ${current.lifecycle.state} at claim generation `
          + `${String(current.claimGeneration)}; ${request.claim.workerId} held generation `
          + `${String(request.claim.claimGeneration)}`,
      });
    }
    const renewed = RunRecordSchema.parse({
      ...current,
      lifecycle: { ...current.lifecycle, heartbeatAt: request.now },
      version: current.version + 1,
      updatedAt: request.now,
    });
    connection.runRows.write(renewed, "update");
    return RunHeartbeatOutcomeSchema.parse({ state: "renewed", run: renewed });
  });
}

/** Worker claims over the queued runs, and the heartbeat that renews one. */
export function createRunClaimRepository(connection: RunClaimConnection): RunClaimRepository {
  return Object.freeze({
    claimNext: (input: unknown) => claimNextRun(connection, input, { canonical: false }),
    claimEligible: (input: unknown, admit?: (run: RunRecord) => void, eligible?: (run: RunRecord) => boolean) =>
      claimNextRun(connection, input, { canonical: true, admit, eligible }),
    renewClaim: (input: unknown) => renewClaim(connection, input),
  });
}
