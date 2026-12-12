import assert from "node:assert/strict";
import type { ZodType } from "zod";
import { vi } from "vitest";
import * as commands from "../../../../src/backend/storage/sqlite/command-record-row.js";
import * as records from "../../../../src/backend/storage/sqlite/native-record-row.js";
import { withoutNativeRecordReadMemo } from "../../../../src/backend/storage/sqlite/run-record-row.js";
import { addCount, emptyCounts, jsonColumns } from "./sqlite-read-counts.js";

type Parses = Parameters<typeof jsonColumns>[0];
type Selection = { commands: string[]; audits: string[] };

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

export function measureJournal(calls: Parses, candidates: readonly Record<string, unknown>[], auditIds: string[], fault?: "request_json" | "unlisted_json") {
  return function read<T>(lookup: () => T, expected: Selection) {
    auditIds.push(...expected.audits);
    const start = calls.length, first = candidates.length;
    const columns = jsonColumns(calls);
    const { command, native } = observeJournalRows(columns);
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
      const budget = emptyCounts();
      addCount(budget.json, "lookup_json", rows.length);
      addCount(budget.json, "request_json", expected.commands.length);
      addCount(budget.json, "outcome_json", expected.commands.length);
      addCount(budget.json, "payload_json", expected.audits.length);
      assert.deepEqual(columns.counts(start), budget.json);
      return result;
    } finally { native.mockRestore(); command.mockRestore(); }
  };
}
