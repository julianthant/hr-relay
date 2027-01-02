import assert from "node:assert/strict";
import type { ZodType } from "zod";
import { vi } from "vitest";
import * as commands from "../../../../src/backend/storage/sqlite/command-record-row.js";
import * as records from "../../../../src/backend/storage/sqlite/native-record-row.js";
import { withoutNativeRecordReadMemo } from "../../../../src/backend/storage/sqlite/run-record-row.js";
import type { RowValidations } from "./sqlite-row-validations.js";
import type { observeHydration } from "./sqlite-read-audit.js";
import { statementKeys as sql } from "./sqlite-statement-keys.js";
import { addCount, emptyCounts, expectStatement, jsonColumns } from "./sqlite-read-counts.js";

type Parses = Parameters<typeof jsonColumns>[0];
type Selection = {
  commands: string[]; audits: string[]; runs: number; candidates: number;
  bindings?: number; manifests?: number; pauses?: number; archive?: boolean; resumeValidations?: number;
};

function journalBudget(selection: Selection) {
  const { commands, audits, candidates, runs, archive, manifests = 0, pauses = 0, resumeValidations = 0 } = selection;
  const b = emptyCounts();
  if (archive) {
    expectStatement(b, sql.archiveRun, { commands: 118, run_references: 18, history_command_order: 4 }, runs);
    expectStatement(b, sql.archiveManifest, { commands: 162, run_references: 18, history_command_order: 4 }, manifests);
  } else {
    expectStatement(b, sql.nativeRun, { commands: 36, run_references: 3 }, runs);
    expectStatement(b, sql.nativeManifest, { commands: 36, run_references: 3 }, manifests);
  }
  const bindings = selection.bindings ?? audits.length;
  expectStatement(b, "SELECT installation_id AS installationId,profile_id AS profileId FROM database_states WHERE id=1",
    { database_states: 3 }, bindings);
  addCount(b.parse, "installationId,profileId", bindings);
  const audit = archive ? "SELECT * FROM command_audits WHERE command_id = ? ORDER BY id"
    : "SELECT * FROM command_audits INDEXED BY command_audits_command_idx WHERE command_id = ? ORDER BY id";
  expectStatement(b, audit, { command_audits: archive ? 16 : 6 }, audits.length);
  expectStatement(b, "SELECT * FROM commands WHERE id = ?", { commands: archive ? 34 : 12 }, pauses);
  addCount(b.json, "lookup_json", candidates);
  addCount(b.json, "request_json", commands.length);
  addCount(b.json, "outcome_json", commands.length);
  addCount(b.json, "payload_json", audits.length);
  addCount(b.parse, "lookup_json", candidates);
  addCount(b.parse, "commandId,operation,targetId,requestRunId,resultRunId,resultKind,version,continuationKind,sourceCommandId,continuationOwnerRunId,manifestId,cancellationKind,lifecycleState,gateId,currentNodeKind,claimGeneration,expectedVersion", candidates);
  addCount(b.parse, "id,family,actor_id,parent_id,target_id,request_digest,request_json,state,outcome_json,created_at,updated_at", commands.length);
  addCount(b.parse, "native", audits.length);
  addCount(b.parse, "optional", resumeValidations);
  return b;
}

function field(row: unknown, column: string) {
  assert.ok(row && typeof row === "object");
  const value: unknown = Reflect.get(row, column);
  assert.ok(typeof value === "string");
  return value;
}

function observeJournalRows(columns: ReturnType<typeof jsonColumns>) {
  const commandRow = commands.commandFromRow, nativeRow = records.nativeOrdinaryRecordFromRow;
  const command = vi.spyOn(commands, "commandFromRow").mockImplementation((row, validate) =>
    columns.decode(row, () => commandRow(row, validate)));
  const native = vi.spyOn(records, "nativeOrdinaryRecordFromRow").mockImplementation((table, row, version) => {
    assert.equal(table, "command_audits");
    return columns.decode(row, () => nativeRow(table, row, version));
  });
  return { command, native };
}

export function observeProjectionValidations(schemas: ReadonlyMap<string, Pick<ZodType, "parse">>) {
  const row = schemas.get("row"), lookup = schemas.get("lookup");
  assert.ok(row && lookup && typeof row.parse === "function" && typeof lookup.parse === "function");
  const stored = vi.spyOn(row, "parse"), projected = vi.spyOn(lookup, "parse");
  return {
    check(candidates: readonly Record<string, unknown>[]) {
      const ids = candidates.map(candidate => field(candidate, "id"));
      assert.deepEqual(stored.mock.calls.map(([input]) => field(input, "id")), ids, "stored row validations");
      assert.deepEqual(projected.mock.calls.map(([input]) => field(input, "commandId")), ids, "projection validations");
    },
    repeat() {
      assert.equal(projected.mock.calls.length, 1);
      lookup.parse(projected.mock.calls[0][0]);
    },
    restore() { projected.mockRestore(); stored.mockRestore(); },
  };
}

export function measureJournal(calls: Parses, candidates: readonly Record<string, unknown>[], hydration: ReturnType<typeof observeHydration>,
  options: { validations: RowValidations; fault: "request_json" | "unlisted_json" | undefined }) {
  const { validations, fault } = options;
  return function read<T>(lookup: () => T, expected: Selection) {
    hydration.auditIds.push(...expected.audits);
    const start = calls.length, first = candidates.length;
    const columns = jsonColumns(calls);
    const { command, native } = observeJournalRows(columns);
    const meter = hydration.mark();
    validations.start(meter.counts);
    try {
      const result = withoutNativeRecordReadMemo(lookup);
      const rows = candidates.slice(first);
      if (fault) {
        const other = rows.find(row => !expected.commands.includes(field(row, "id")));
        assert.ok(other);
        if (fault === "unlisted_json") other.unlisted_json = JSON.stringify(other.id);
        const extra: unknown = JSON.parse(field(other, fault));
        assert.ok(extra);
      }
      const selected = command.mock.calls.map(([row]) => row);
      const audits = native.mock.calls.map(([, row]) => row);
      assert.deepEqual(selected.map(row => field(row, "id")).sort(), [...expected.commands].sort(), "selected command decoders");
      assert.deepEqual(audits.map(row => field(row, "command_id")).sort(), [...expected.audits].sort(), "selected audit decoders");
      for (const row of rows) columns.register(row);
      const actual = meter.finish();
      actual.json = columns.counts(start);
      const budget = journalBudget(expected);
      assert.deepEqual(actual.json, budget.json);
      assert.deepEqual(actual, budget, "journal counters");
      return result;
    } finally { validations.stop(); native.mockRestore(); command.mockRestore(); }
  };
}
