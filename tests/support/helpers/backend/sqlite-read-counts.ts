import { hash } from "node:crypto";
import assert from "node:assert/strict";

type Counts = Record<string, number>;
export type ReadCounts = {
  reads: Counts;
  prepares: Counts;
  executions: Counts;
  json: Counts;
  parse: Counts;
  safeParse: Counts;
};

export function emptyCounts(): ReadCounts {
  return { reads: {}, prepares: {}, executions: {}, json: { unattributed: 0 }, parse: {}, safeParse: {} };
}

export function addCount(counts: Counts, name: string, amount = 1) {
  if (amount !== 0) counts[name] = (counts[name] ?? 0) + amount;
}

export function statementKey(sql: string) {
  const text = sql.trim().replace(/\s+/gu, " ");
  return text.length > 110 ? "sha256:" + hash("sha256", text) : text;
}

export function expectStatement(counts: ReadCounts, key: string, reads: Counts, times: number | readonly [number, number] = 1) {
  const [prepares, executions] = typeof times === "number" ? [times, times] : times;
  addCount(counts.prepares, key, prepares);
  addCount(counts.executions, key, executions);
  for (const [table, n] of Object.entries(reads)) addCount(counts.reads, table, n * prepares);
}

export function countStatement(counts: ReadCounts, sql: string, tables: ReadonlyMap<string, number>, executions: number) {
  const key = statementKey(sql);
  addCount(counts.prepares, key);
  addCount(counts.executions, key, executions);
  for (const [table, events] of tables) addCount(counts.reads, table, events);
}

type Parses = readonly (readonly [string, ...unknown[]])[];

export function jsonColumns(calls: Parses) {
  const sources = new Map<string, string>();
  const attributed = new Map<number, string>();
  function register(row: unknown) {
    assert.ok(row && typeof row === "object");
    for (const name of Object.keys(row)) {
      const value: unknown = Reflect.get(row, name);
      if (typeof value === "string") sources.set(value, name);
    }
  }
  return {
    register,
    decode<T>(row: unknown, read: () => T) {
      const start = calls.length;
      const result = read();
      register(row);
      for (let index = start; index < calls.length; index++) {
        const column = sources.get(calls[index][0]);
        if (column !== undefined && !attributed.has(index)) attributed.set(index, column);
      }
      return result;
    },
    counts(start = 0) {
      const counts: Counts = { unattributed: 0 };
      for (let index = start; index < calls.length; index++) {
        addCount(counts, attributed.get(index) ?? sources.get(calls[index][0]) ?? "unattributed");
      }
      return counts;
    },
  };
}
