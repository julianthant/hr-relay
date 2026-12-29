import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";

const Phase = { id: z.number().int().positive(), phase: z.enum(["start", "finish"]), status: z.enum(["pending", "returned", "threw"]) };
const Sql = z.strictObject({ ...Phase, kind: z.literal("sql"), sql: z.string(), database: z.string().nullable(),
  connection: z.number().int().positive(), wal: z.strictObject({ before: z.string(), after: z.string().optional() }).optional(),
  mutations: z.array(z.strictObject({ action: z.number(), table: z.string().nullable(), column: z.string().nullable(), database: z.string().nullable() })) });
const File = z.strictObject({ ...Phase, kind: z.literal("file"), operation: z.enum(["open", "write", "replace"]), path: z.string(), bytes: z.string().optional() });
const Connection = z.strictObject({ kind: z.literal("connection"), connection: z.number().int().positive(),
  database: z.string().nullable(), journalMode: z.string() });
const Event = z.union([Sql, File, Connection, z.strictObject({ kind: z.enum(["installed", "finalized", "interval-open", "interval-closed"]) })]);
const normalize = (sql: string) => sql.replace(/\s+/gu, " ").trim();

function readTrace(barrier: string, writer: "parent" | "helper") {
  const lines = readFileSync(join(barrier, writer + "-native-events"), "utf8").trim().split("\n");
  const parsed = z.array(Event).safeParse(lines.map((line): unknown => JSON.parse(line)));
  assert.ok(parsed.success, "validated native shutdown trace");
  const events = parsed.data;
  assert.equal(events[0]?.kind, "installed", "observer installed before entry");
  assert.equal(events.at(-1)?.kind, "finalized", "observer retained through exit listeners");
  const starts = new Map<number, z.infer<typeof Sql> | z.infer<typeof File>>();
  for (const event of events) {
    if (!("phase" in event)) continue;
    if (event.phase === "start") {
      assert.ok(!starts.has(event.id), "unique native attempt");
      starts.set(event.id, event);
    } else {
      const start = starts.get(event.id);
      assert.ok(start !== undefined, "native completion has an observed attempt");
      starts.delete(event.id);
      const stable = (value: z.infer<typeof Sql> | z.infer<typeof File>) => value.kind === "sql"
        ? { kind: value.kind, sql: value.sql, database: value.database, connection: value.connection }
        : { kind: value.kind, operation: value.operation, path: value.path, bytes: value.bytes };
      assert.ok(isDeepStrictEqual(stable(start), stable(event)), "native completion matches its attempt");
      assert.equal(event.status, "returned", "no failed native execution or publication attempt");
    }
  }
  assert.equal(starts.size, 0, "no unfinished native attempts");
  return events;
}

export function assertShutdownNativeEvidence(barrier: string, held: boolean, publications: string[], paths: readonly [string, string, string]) {
  assertHelperTrace(barrier, paths[2]);
  const parent = readTrace(barrier, "parent");
  if (!held) assert.equal(publications.length, 3, "three authenticated publication images");
  assert.equal(parent.filter(event => event.kind === "interval-open").length, 1);
  assert.equal(parent.filter(event => event.kind === "interval-closed").length, 1);
  assert.equal(parent[1]?.kind, "interval-open", "trace begins at the original SIGINT baseline");
  assert.equal(parent.at(-2)?.kind, "interval-closed", "trace ends after the helper-close snapshot");
  const writes = parent.filter(event => event.kind === "sql" && event.phase === "finish" && event.mutations.length > 0);
  assert.ok(writes.every(event => event.kind === "sql" && event.database === paths[2]), "only the owned authority database is mutated");
  const expected = held ? [] : [
    "INSERT INTO commands(id,family,actor_id,parent_id,target_id,request_digest,request_json,state,outcome_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?, ?,NULL,?,?)",
    "INSERT INTO command_audits (id, command_id, code, payload_json, created_at) VALUES (?, ?, ?, ?, ?)",
    "UPDATE commands SET state=?,outcome_json=?,updated_at=? WHERE id=? AND outcome_json IS NULL",
    "UPDATE database_states SET authority_generation=authority_generation+1,updated_at=?,search_state='invalid',search_generation=NULL WHERE id=1",
    "UPDATE database_states SET search_generation=?,search_state=? WHERE id=1",
    "DELETE FROM search_dirty; DELETE FROM search_ocr_dirty",
  ];
  assert.ok(isDeepStrictEqual(writes.map(event => event.kind === "sql" ? normalize(event.sql) : "unexpected"), expected),
    "exact native parent mutation executions, including cached statements and failed attempts");
  assert.equal(parent.filter(event => event.kind === "sql" && event.phase === "finish" && normalize(event.sql) === "BEGIN IMMEDIATE").length, 1,
    "one real outer parent write transaction");
  const files = parent.filter(event => event.kind === "file" && event.phase === "finish");
  const stages = files.filter(event => event.kind === "file" && event.operation === "write");
  assert.ok(isDeepStrictEqual(stages.map(event => event.kind === "file" ? event.bytes : undefined), held ? [] : publications),
    "exact canonical role-authenticated pending pin, witness and settled pin bytes");
  const replacements = files.filter(event => event.kind === "file" && event.operation === "replace");
  assert.ok(isDeepStrictEqual(replacements.map(event => event.kind === "file" ? event.path : undefined),
    held ? [] : [paths[0], paths[1], paths[0]]), "exact witness publication targets");
  const opens = files.filter(event => event.kind === "file" && event.operation === "open");
  const stagePaths = stages.flatMap(event => event.kind === "file" ? [event.path] : []);
  const openPaths = opens.flatMap(event => event.kind === "file" ? [event.path] : []);
  assert.ok(stagePaths.every(path => /^\.stopped-store\.[0-9a-f-]{36}\.tmp$/u.test(basename(path))), "private witness staging only");
  assert.ok(isDeepStrictEqual(stagePaths.map(path => dirname(path)), held ? [] : [dirname(paths[0]), dirname(paths[1]), dirname(paths[0])]),
    "stages belong to the exact owned publication roots");
  assert.equal(new Set(stagePaths).size, stages.length, "fresh stage for each publication");
  assert.equal(new Set(openPaths).size, opens.length, "one open attempt per observed stage");
  assert.ok(openPaths.every(path => stagePaths.includes(path)), "every writable stage open belongs to an exact publication");
  if (process.platform === "win32") assert.equal(opens.length, stages.length, "explicit Windows descriptor staging");
  const order = parent.flatMap(event => {
    if (event.kind === "file" && event.phase === "finish" && event.operation !== "open") return [event.operation];
    if (event.kind === "sql" && event.phase === "finish" && normalize(event.sql) === "COMMIT") return ["commit"];
    return [];
  });
  const firstStage = order.indexOf("write"), lastStage = order.lastIndexOf("replace");
  if (!held) assert.ok(isDeepStrictEqual(order.slice(firstStage, lastStage + 1),
    ["write", "replace", "commit", "write", "replace", "write", "replace"]), "pending pin precedes commit and witness settlement");
}

function assertHelperTrace(barrier: string, owned: string) {
  const helper = readTrace(barrier, "helper");
  const configurations = helper.filter(event => event.kind === "sql" && event.phase === "finish"
    && normalize(event.sql) === "PRAGMA journal_mode = WAL");
  assert.ok(configurations.length <= 1, "helper has at most one authority-open WAL configuration");
  for (const event of configurations) {
    assert.ok(event.kind === "sql");
    const opens = helper.filter(open => open.kind === "connection" && open.connection === event.connection);
    assert.equal(opens.length, 1, "helper WAL belongs to one observed native open");
    const open = opens[0];
    assert.ok(open?.kind === "connection" && open.database === owned && event.database === owned,
      "helper WAL belongs to the exact owned authority open");
    assert.ok(open.journalMode === "wal" && event.wal?.before === "wal" && event.wal.after === "wal",
      "helper authority-open WAL mode remains unchanged");
  }
  assert.equal(helper.filter(event => event.kind === "file" || (event.kind === "sql"
    && event.mutations.some(mutation => mutation.database !== "temp") && normalize(event.sql) !== "PRAGMA journal_mode = WAL")).length,
  0, "no helper authority mutation or witness attempt through exit");
  assert.equal(helper.filter(event => event.kind === "sql"
    && /(?:^|;)\s*BEGIN\s+(?:IMMEDIATE|EXCLUSIVE)\b/iu.test(event.sql)).length,
    0, "no helper outer write transaction attempt");
}
