import { RunSessionRecordSchema } from "../../../../models/run/session.js";
import { RunSessionIdSchema, WorkflowIdSchema } from "../../../../rules/identity/ids.js";
import { canonicalJsonStringify } from "../../../../rules/validation/canonical-json.js";
import { sqliteChanges } from "../authority-connection.js";
import type { RunSessionRepository } from "../authority-repositories.js";
import type { AuthorityConnection } from "./connection.js";

type RunSessionConnection = Pick<AuthorityConnection, "authorityWrite" | "parseNativeRow" | "prepare" | "readRecord">;

export function createRunSessionRepository(connection: RunSessionConnection): RunSessionRepository {
  return Object.freeze({
    list: () => Object.freeze(connection.prepare("SELECT * FROM run_batches ORDER BY id").all().map((row) => connection.parseNativeRow("run_batches",row,RunSessionRecordSchema))),
    setGrouping: (sessionId: string, expectedVersion: number, groupInQueue: boolean) => connection.authorityWrite("run_batches", () => {
      const current = connection.readRecord("run_batches", RunSessionIdSchema.parse(sessionId), RunSessionRecordSchema);
      if (current === undefined) throw new Error(`workflow batch ${sessionId} does not exist`);
      if (current.version !== expectedVersion) throw new Error(`workflow batch ${sessionId} version conflict`);
      const record = RunSessionRecordSchema.parse({ ...current, groupInQueue, version: current.version + 1 });
      const result = connection.prepare(`UPDATE run_batches SET group_in_queue = ?, version = ?, payload_json = ? WHERE id = ? AND version = ?`)
        .run(record.groupInQueue ? 1 : 0, record.version, canonicalJsonStringify(record), sessionId, expectedVersion);
      if (sqliteChanges(result.changes) !== 1) throw new Error(`workflow batch ${sessionId} version conflict`);
      return { result: record, changes: 1 };
    }),
    insert: (input: unknown) => {
      const record = RunSessionRecordSchema.parse(input);
      const json = canonicalJsonStringify(record);
      return connection.authorityWrite("run_batches", () => {
        const existing = connection.readRecord("run_batches", record.sessionId, RunSessionRecordSchema);
        if (existing !== undefined) {
          if (canonicalJsonStringify(existing) !== json) {
            throw new Error(`run session ${record.sessionId} already exists with different content`);
          }
          return { result: Object.freeze({ state: "existing" as const, record: existing }), changes: 0 };
        }
        const result = connection.prepare(`
            INSERT INTO run_batches (id, workflow, started_at, payload_json, created_at, group_in_queue, version)
            VALUES (?, ?, ?, ?, ?, ?, ?)
          `).run(record.sessionId, record.workflow, record.startedAt, json, record.createdAt, record.groupInQueue ? 1 : 0, record.version);
        return { result: Object.freeze({ state: "inserted" as const, record }), changes: sqliteChanges(result.changes) };
      });
    },
    get: (sessionId: string) =>
      connection.readRecord("run_batches", RunSessionIdSchema.parse(sessionId), RunSessionRecordSchema),
    listByWorkflow: (workflow: string) => Object.freeze(connection.prepare(`
        SELECT * FROM run_batches WHERE workflow = ? ORDER BY started_at, id
      `).all(WorkflowIdSchema.parse(workflow)).map((row) => connection.parseNativeRow("run_batches",row,RunSessionRecordSchema))),
  });
}
