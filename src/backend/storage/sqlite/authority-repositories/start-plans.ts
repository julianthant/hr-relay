import { StartPlanRecordSchema, isStartPlanExpired, type StartPlanRecord } from "../../../../models/run/start-plan.js";
import { StartPlanConsumeOutcomeSchema, StartPlanConsumeRequestSchema } from "../run-store-contracts.js";
import { canonicalJsonStringify } from "../../../../rules/validation/canonical-json.js";
import { sqliteChanges } from "../authority-connection.js";
import type { StartPlanRepository } from "../authority-repositories.js";
import type { AuthorityConnection } from "./connection.js";

type StartPlanConnection = Pick<AuthorityConnection, "authorityWrite" | "prepare" | "readRecord" | "withAuthorityTransaction">;

export function createStartPlanRepository(connection: StartPlanConnection): StartPlanRepository {
  function writeStartPlan(record: StartPlanRecord, mode: "insert" | "update"): void {
    const json = canonicalJsonStringify(record);
    connection.authorityWrite("run_requests", () => {
      const result = mode === "insert"
        ? connection.prepare(`
          INSERT INTO run_requests (
            id, workflow, actor_id, consumed_by, expires_at, version, payload_json, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          record.startPlanId, record.workflowId, record.plannedBy, record.consumedBy?.commandId ?? null,
          record.expiresAt, record.version, json, record.createdAt,
        )
        : connection.prepare(`
          UPDATE run_requests SET consumed_by = ?, expires_at = ?, version = ?, payload_json = ?
          WHERE id = ? AND version = ?
        `).run(
          record.consumedBy?.commandId ?? null, record.expiresAt, record.version, json,
          record.startPlanId, record.version - 1,
        );
      const changes = sqliteChanges(result.changes);
      if (changes !== 1) throw new Error(`start plan ${record.startPlanId} ${mode} affected ${String(changes)} rows`);
      return { result: undefined, changes };
    });
  }

  return Object.freeze({
    create: (input: unknown) => {
      const record = StartPlanRecordSchema.parse(input);
      if (record.consumedBy !== undefined) {
        throw new Error(`start plan ${record.startPlanId} cannot be created already consumed`);
      }
      const json = canonicalJsonStringify(record);
      return connection.withAuthorityTransaction(() => {
        const existing = connection.readRecord("run_requests", record.startPlanId, StartPlanRecordSchema);
        if (existing !== undefined) {
          if (canonicalJsonStringify(existing) !== json) {
            throw new Error(`start plan id ${record.startPlanId} already exists with different content`);
          }
          return Object.freeze({ state: "existing" as const, record: existing });
        }
        writeStartPlan(record, "insert");
        return Object.freeze({ state: "inserted" as const, record });
      });
    },
    get: (startPlanId: string) => connection.readRecord("run_requests", startPlanId, StartPlanRecordSchema),
    consume: (input: unknown) => {
      const request = StartPlanConsumeRequestSchema.parse(input);
      return connection.withAuthorityTransaction(() => {
        const plan = connection.readRecord("run_requests", request.startPlanId, StartPlanRecordSchema);
        if (plan === undefined) throw new Error(`start plan ${request.startPlanId} does not exist`);
        const mismatched = [
          ["descriptor", plan.descriptorFingerprint, request.descriptorFingerprint],
          ["config", plan.configFingerprint, request.configFingerprint],
          ["ingress schema", plan.ingressSchemaHash, request.ingressSchemaHash],
          ["canonical-input schema", plan.canonicalInputSchemaHash, request.canonicalInputSchemaHash],
          ["input", plan.inputFingerprint, request.inputFingerprint],
        ].find(([, planned, presented]) => planned !== presented);
        if (mismatched !== undefined) {
          return StartPlanConsumeOutcomeSchema.parse({
            state: "refused",
            code: "fingerprint-mismatch",
            message: `start plan ${request.startPlanId} was planned against a different ${String(mismatched[0])}; re-plan before starting`,
          });
        }
        // Consumption advances the exact reviewed revision once; replay binds the consumed revision.
        const confirmationVersion = plan.consumedBy === undefined ? plan.version : plan.version - 1;
        if (request.expectedVersion !== confirmationVersion) {
          return StartPlanConsumeOutcomeSchema.parse({
            state: "refused",
            code: "version-mismatch",
            message: `start plan ${request.startPlanId} confirmation expected revision ${String(confirmationVersion)} but received ${String(request.expectedVersion)}; re-plan before starting`,
          });
        }
        if (plan.consumedBy !== undefined) {

          return StartPlanConsumeOutcomeSchema.parse(plan.consumedBy.commandId === request.commandId
            ? { state: "already-consumed", plan }
            : {
              state: "refused",
              code: "spent",
              message: `start plan ${request.startPlanId} was already consumed by command ${plan.consumedBy.commandId}`,
            });
        }
        if (isStartPlanExpired(plan, Date.parse(request.now))) {
          return StartPlanConsumeOutcomeSchema.parse({
            state: "refused",
            code: "expired",
            message: `start plan ${request.startPlanId} expired at ${plan.expiresAt}`,
          });
        }
        const consumed = StartPlanRecordSchema.parse({
          ...plan,
          consumedBy: { commandId: request.commandId, consumedAt: request.now },
          version: plan.version + 1,
          updatedAt: request.now,
        });
        writeStartPlan(consumed, "update");
        return StartPlanConsumeOutcomeSchema.parse({ state: "consumed", plan: consumed });
      });
    },
  });
}
