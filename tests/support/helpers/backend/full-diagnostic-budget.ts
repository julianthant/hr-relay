import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { createDebugEventWriter } from "../../../../src/backend/logs/debug-events.js";
import { openLogDatabases } from "../../../../src/backend/storage/sqlite/profile-local-databases.js";
import type { TimelineAppend, TimelineRepository } from "../../../../src/models/events/timeline.js";
import { canonicalJsonStringify } from "../../../../src/rules/validation/canonical-json.js";
import type { Clock } from "../../../../src/rules/time/clock.js";

/** Fills the unpinned diagnostic budget of the `dashboard.db` beside the state database at `path`; the repository is not written. */
export function fillDiagnosticBudget(Database: typeof DatabaseSync, path: string, _repository: TimelineRepository, clock: Clock): void {
  const captured: TimelineAppend[] = [];
  createDebugEventWriter({ repository: { append(input) { captured.push(input as TimelineAppend); return { state: "logged" }; }, get: () => undefined },
    clock, build: "test" })
    .emit({ category: "boot", phase: "settled", area: "storage", correlationId: randomUUID(), message: "m".repeat(60_000) });
  const [record] = captured;
  assert.ok(record !== undefined);
  const root = dirname(path);
  openLogDatabases(path, root).close();
  const raw = new Database(join(root, "dashboard.db"));
  try {
    const first = Number(raw.prepare("SELECT cursor FROM log_position WHERE id=1").get()?.cursor) + 1;
    const rows = 4400;
    const insert = raw.prepare(`INSERT INTO debug_events(cursor,id,workflow,run_id,worker_id,occurred_at,recorded_at,retention_date,pinned,payload_json)
      VALUES(?,?,NULL,NULL,NULL,?,?,?,0,?)`);
    raw.exec("BEGIN IMMEDIATE");
    // Each copy has its own valid ID and cursor in both the columns and the payload.
    for (let cursor = first; cursor < first + rows; cursor++) {
      const eventId = `00000000-0000-4000-8000-${cursor.toString(16).padStart(12, "0")}`;
      const stored = { ...record, eventId, cursor };
      insert.run(cursor, eventId, record.occurredAt, record.recordedAt, record.retentionDate, canonicalJsonStringify(stored));
    }
    raw.prepare("UPDATE log_position SET cursor=? WHERE id=1").run(first + rows - 1);
    raw.exec("COMMIT");
    const bytes = raw.prepare("SELECT sum(length(CAST(payload_json AS BLOB))) AS bytes FROM debug_events WHERE pinned=0").get()?.bytes;
    assert.ok(typeof bytes === "number" && bytes > 250 * 1024 * 1024);
  } finally { raw.close(); }
}
