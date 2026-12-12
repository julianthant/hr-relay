import assert from "node:assert/strict";
import { vi } from "vitest";
import * as commands from "../../../../src/backend/storage/sqlite/command-record-row.js";
import * as records from "../../../../src/backend/storage/sqlite/native-record-row.js";
import { withoutNativeRecordReadMemo } from "../../../../src/backend/storage/sqlite/run-record-row.js";

type ColumnBudget = { row: unknown; counts: Readonly<Record<string, number>> };
type Parses = readonly (readonly [string, ...unknown[]])[];

export function checkColumnDecodes(calls: Parses, budget: readonly ColumnBudget[]) {
  const columns = new Map<string, string>();
  const remaining = new Map<string, number>();
  for (const { row, counts } of budget) {
    assert.ok(row && typeof row === "object");
    for (const column of Object.keys(row)) {
      const value: unknown = Reflect.get(row, column);
      if (typeof value === "string") columns.set(value, column);
    }
    for (const [column, count] of Object.entries(counts)) {
      const text: unknown = Reflect.get(row, column);
      if (count === 0) continue;
      assert.ok(typeof text === "string", column);
      remaining.set(text, (remaining.get(text) ?? 0) + count);
    }
  }
  for (const [text] of calls) {
    const count = remaining.get(text) ?? 0;
    assert.ok(count > 0, `unexpected decode of ${columns.get(text) ?? "unattributed"}`);
    remaining.set(text, count - 1);
  }
  for (const [text, count] of remaining) assert.equal(count, 0, `missing decode of ${columns.get(text) ?? "unattributed"}`);
}

type Selection = { commands: string[]; audits: string[] };

function field(row: unknown, column: string) {
  assert.ok(row && typeof row === "object");
  const value: unknown = Reflect.get(row, column);
  assert.ok(typeof value === "string");
  return value;
}

export function referenceLookups<T>(read: () => T) {
  const command = vi.spyOn(commands, "commandFromRow");
  const native = vi.spyOn(records, "nativeOrdinaryRecordFromRow");
  try {
    const expected = read();
    const selected = command.mock.calls.map(([row]) => field(row, "id"));
    const repeated = command.mock.results.flatMap(result => {
      assert.ok(result.type === "return");
      const value = result.value;
      assert.ok("kind" in value && value.kind === "run-lifecycle");
      return value.operation === "delegation-invocation" || value.operation === "pause" ? [] : [value.commandId];
    });
    const audits = new Set(native.mock.calls.flatMap(([table, row]) => table === "command_audits" ? [field(row, "command_id")] : []));
    return { expected, first: { commands: selected, audits: [...audits] }, second: { commands: repeated, audits: [] } };
  } finally { native.mockRestore(); command.mockRestore(); }
}

function commandBudget(row: unknown) {
  assert.ok(row && typeof row === "object");
  return { row, counts: { request_json: 1, outcome_json: Reflect.get(row, "outcome_json") === null ? 0 : 1 } };
}

export function checkRowDecode<T>(calls: Parses, budget: ColumnBudget, decode: () => T) {
  const start = calls.length;
  const result = decode();
  checkColumnDecodes(calls.slice(start), [budget]);
  return result;
}

function observeJournalRows(calls: Parses) {
  const commandRow = commands.commandFromRow, nativeRow = records.nativeOrdinaryRecordFromRow;
  const command = vi.spyOn(commands, "commandFromRow").mockImplementation((row, validate) =>
    checkRowDecode(calls, commandBudget(row), () => commandRow(row, validate)));
  const native = vi.spyOn(records, "nativeOrdinaryRecordFromRow").mockImplementation((table, row, version) => {
    assert.equal(table, "command_audits");
    return checkRowDecode(calls, { row, counts: { payload_json: 1 } }, () => nativeRow(table, row, version));
  });
  return { command, native };
}

export function measureJournal(calls: Parses, candidates: readonly Record<string, unknown>[], fault?: "request_json" | "unlisted_json") {
  return function read<T>(lookup: () => T, expected: Selection) {
    const start = calls.length, first = candidates.length;
    const { command, native } = observeJournalRows(calls);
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
      checkColumnDecodes(calls.slice(start), [
        ...rows.map(row => ({ row, counts: { lookup_json: 1 } })),
        ...selected.map(commandBudget),
        ...audits.map(row => ({ row, counts: { payload_json: 1 } })),
      ]);
      return result;
    } finally { native.mockRestore(); command.mockRestore(); }
  };
}
