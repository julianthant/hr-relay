import { z } from "zod";
import { WorkerPoolRecordSchema, workerPoolVersion, type WorkerPoolRecord } from "../../../../models/run/worker-pool.js";
import { WorkerPoolPlanOutcomeSchema, WorkerPoolPlanRequestSchema, type WorkerPoolPlanOutcome } from "../run-store-contracts.js";
import { ActorIdSchema, IsoInstantSchema, WorkerIdSchema, WorkflowIdSchema } from "../../../../rules/identity/ids.js";
import { canonicalJsonStringify } from "../../../../rules/validation/canonical-json.js";
import { sqliteChanges } from "../authority-connection.js";
import type { WorkerPoolRepository } from "../authority-repositories.js";
import type { AuthorityConnection } from "./connection.js";

type WorkerPoolConnection = Pick<
  AuthorityConnection,
  "authorityWrite" | "parseNativeRow" | "prepare" | "readRecord" | "repositories" | "withAuthorityTransaction"
>;

export function createWorkerPoolRepository(connection: WorkerPoolConnection): WorkerPoolRepository {
  function writeWorkerPool(record: WorkerPoolRecord, mode: "insert" | "update"): void {
    const json = canonicalJsonStringify(record);
    connection.authorityWrite("worker_pools", () => {
      const result = mode === "insert"
        ? connection.prepare(`
          INSERT INTO worker_pools (workflow, desired_workers, version, payload_json, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?)
        `).run(record.workflow, record.desiredWorkers, record.version, json, record.createdAt, record.updatedAt)
        : connection.prepare(`
          UPDATE worker_pools SET desired_workers = ?, version = ?, payload_json = ?, updated_at = ?
          WHERE workflow = ? AND version = ?
        `).run(record.desiredWorkers, record.version, json, record.updatedAt, record.workflow, record.version - 1);
      const changes = sqliteChanges(result.changes);
      if (changes !== 1) {
        throw new Error(`worker pool ${record.workflow} ${mode} affected ${String(changes)} rows`);
      }
      return { result: undefined, changes };
    });
  }

  const read = (workflow: string): WorkerPoolRecord | undefined =>
    connection.readRecord("worker_pools", WorkflowIdSchema.parse(workflow), WorkerPoolRecordSchema);
  const retirementSchema = z.strictObject({ workerId: WorkerIdSchema, requestedBy: ActorIdSchema, now: IsoInstantSchema });
  return Object.freeze({
    plan: (input: unknown): WorkerPoolPlanOutcome => {
      const request = WorkerPoolPlanRequestSchema.parse(input);
      return connection.withAuthorityTransaction(() => {
        const existing = read(request.workflow);
        const currentVersion = workerPoolVersion(existing);
        if (currentVersion !== request.expectedVersion) {
          return WorkerPoolPlanOutcomeSchema.parse({
            state: "conflict",
            currentVersion,
            message: existing === undefined
              ? `worker pool ${request.workflow} has no row yet (version 0), not version ${String(request.expectedVersion)}`
              : `worker pool ${request.workflow} is at version ${String(currentVersion)}, not ${String(request.expectedVersion)}`,
          });
        }
        const pool = WorkerPoolRecordSchema.parse({
          workflow: request.workflow,
          desiredWorkers: request.desiredWorkers,
          plannedBy: request.requestedBy,
          plannedAt: request.now,
          version: currentVersion + 1,
          createdAt: existing?.createdAt ?? request.now,
          updatedAt: request.now,
        });
        writeWorkerPool(pool, existing === undefined ? "insert" : "update");
        return WorkerPoolPlanOutcomeSchema.parse({ state: "applied", pool });
      });
    },
    retireMember: (input: unknown): WorkerPoolRecord => {
      const request = retirementSchema.parse(input);
      return connection.withAuthorityTransaction(() => {
        const slot = connection.repositories().workerSlots.retire({ workerId: request.workerId, now: request.now });
        const current = read(slot.workflow);
        if (current === undefined) throw new Error("worker-pool-missing-for-active-slot");
        const pool = WorkerPoolRecordSchema.parse({
          ...current,
          desiredWorkers: current.desiredWorkers - 1,
          plannedBy: request.requestedBy,
          plannedAt: request.now,
          version: current.version + 1,
          updatedAt: request.now,
        });
        writeWorkerPool(pool, "update");
        return pool;
      });
    },
    get: read,
    list: () => Object.freeze(connection.prepare(`
        SELECT * FROM worker_pools ORDER BY workflow
      `).all().map((row) => connection.parseNativeRow("worker_pools",row,WorkerPoolRecordSchema))),
  });
}
