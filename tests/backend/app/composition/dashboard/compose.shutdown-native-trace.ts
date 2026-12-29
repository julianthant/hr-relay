import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";

const Phase = { id: z.number().int().positive(), phase: z.enum(["start", "finish"]), status: z.enum(["pending", "returned", "threw"]) };
const Actions = z.array(z.strictObject({ action: z.number().int(), table: z.string().nullable(), column: z.string().nullable(), database: z.string().nullable() }));
export const Sql = z.strictObject({ ...Phase, kind: z.literal("sql"), sql: z.string(), database: z.string().nullable(),
  connection: z.number().int().positive(), wal: z.strictObject({ before: z.string(), after: z.string().optional() }).optional(),
  method: z.enum(["exec", "prepare", "get", "all", "run", "iterate", "tag-get", "tag-all", "tag-run", "tag-iterate"]),
  mutations: Actions, transactions: Actions });
const File = z.strictObject({ ...Phase, kind: z.literal("file"), operation: z.enum(["open", "write", "replace"]), path: z.string(), bytes: z.string().optional() });
const Connection = z.strictObject({ kind: z.literal("connection"), connection: z.number().int().positive(),
  readOnly: z.boolean(), literalMemory: z.boolean(), database: z.string().nullable(), journalMode: z.string() });
const Close = z.strictObject({ kind: z.literal("close"), connection: z.number().int().positive() });
const Event = z.union([Sql, File, Connection, Close, z.strictObject({ kind: z.enum(["installed", "finalized", "interval-open", "interval-closed"]) })]);

export function readTrace(barrier: string, writer: "parent" | "helper") {
  const lines = readFileSync(join(barrier, writer + "-native-events"), "utf8").trim().split("\n");
  const parsed = z.array(Event).safeParse(lines.map((line): unknown => JSON.parse(line)));
  assert.ok(parsed.success, "validated native shutdown trace");
  const events = parsed.data;
  assert.equal(events[0]?.kind, "installed", "observer installed before entry");
  assert.equal(events.at(-1)?.kind, "finalized", "observer retained through exit listeners");
  let sequence = 0;
  const starts = new Map<number, z.infer<typeof Sql> | z.infer<typeof File>>();
  for (const event of events) {
    if (!("phase" in event)) continue;
    if (event.phase === "start") {
      assert.equal(event.status, "pending");
      assert.ok(event.id > sequence, "ordered native attempts");
      sequence = event.id;
      assert.ok(!starts.has(event.id), "unique native attempt");
      starts.set(event.id, event);
    } else {
      const start = starts.get(event.id);
      assert.ok(start !== undefined, "native completion has an observed attempt");
      starts.delete(event.id);
      const stable = (value: z.infer<typeof Sql> | z.infer<typeof File>) => value.kind === "sql"
        ? { kind: value.kind, method: value.method, sql: value.sql, database: value.database, connection: value.connection }
        : { kind: value.kind, operation: value.operation, path: value.path, bytes: value.bytes };
      assert.ok(isDeepStrictEqual(stable(start), stable(event)), "native completion matches its attempt");
      assert.equal(event.status, "returned", "no failed native execution or publication attempt");
    }
  }
  assert.equal(starts.size, 0, "no unfinished native attempts");
  return events;
}
