import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { z } from "zod";
import { readAuthorityChanges, readSingletonImage, validateAuthorityChanges, validateAuthorityStore } from "../../../../src/backend/storage/sqlite/authority-change-admission.js";
import { singletonChangeKeys } from "../../../../src/backend/storage/sqlite/authority-change-log.js";
import { dropGuardTriggers, logCursor } from "../../../support/fixtures/storage/raw-authority-writer.js";
import { AuthorityTableNameSchema, type AuthorityTableName } from "../../../../src/models/config/authority.js";
import { ASSISTANT_CHAT_TTL_MS } from "../../../../src/models/dashboard/assistant.js";
import { NotificationCommandRequestSchema } from "../../../../src/rules/commands/commands.js";
import { LOCAL_OPERATOR_ACTOR_ID } from "../../../../src/rules/identity/ids.js";
import { NOW } from "../../../support/fixtures/phase1c-contract-fixtures.js";
import { seedCheckClosureStore } from "../../../support/fixtures/storage/check-closure-store.js";
import { seedAssistantPhaseOne } from "../../../support/helpers/assistant-m1-history-fixture.js";
import { createAssistantRunWatcher } from "../../../../src/backend/assistant/run-watcher.js";
import { QUEUED_RUN } from "../../../support/fixtures/phase1f-run-fixtures.js";
import { manualClock } from "../../../../src/rules/time/clock.js";
import { traceSqliteStatements } from "../../../perf/sqlite-statement-counter.js";

type Row = Record<string, unknown>;
type Mutation = Readonly<{ label: string; apply: (raw: DatabaseSync) => boolean }>;

const ColumnSchema = z.object({ name: z.string(), type: z.string(), pk: z.number().int() });
const RowSchema = z.record(z.string(), z.unknown());

function verdict(work: () => void): string | undefined {
  try { work(); return undefined; } catch (error) { return error instanceof Error ? error.message : String(error); }
}

function input(value: unknown): SQLInputValue {
  return z.union([z.string(), z.number(), z.bigint(), z.null(), z.instanceof(Uint8Array)]).parse(value);
}

function jsonObject(value: unknown): Row {
  if (typeof value !== "string" || !value.startsWith("{")) return {};
  const parsed = RowSchema.safeParse(JSON.parse(value));
  return parsed.success ? parsed.data : {};
}

/** A constraint the schema itself enforces, or a generated column that cannot parse the edited JSON, makes the edit impossible for any writer, so the case is skipped. */
function applied(raw: DatabaseSync, sql: string, values: readonly SQLInputValue[]): number | bigint | undefined {
  try { return raw.prepare(sql).run(...values).lastInsertRowid; }
  catch (error) {
    if (error instanceof Error && "errcode" in error && ([19, 20].includes(Number(error.errcode) & 0xff) || error.message === "malformed JSON")) return undefined;
    throw error;
  }
}

/** One raw edit per column of every row (a value from another row, a changed value, NULL), plus a delete and a copy of each row. */
function mutations(raw: DatabaseSync, table: AuthorityTableName): Mutation[] {
  const columns = z.array(ColumnSchema).parse(raw.prepare(`PRAGMA table_info(${table})`).all());
  const rows = raw.prepare(`SELECT rowid AS rowid_, * FROM ${table} ORDER BY rowid`).all()
    .map(row => { const { rowid_: rowid, ...values } = RowSchema.parse(row); return { rowid: z.number().int().parse(rowid), values }; });
  const result: Mutation[] = [];
  for (const [index, { rowid, values }] of rows.entries()) {
    const update = (label: string, column: string, value: unknown): Mutation => ({ label: `${table}[${String(index)}].${column} := ${label}`,
      apply: db => applied(db, `UPDATE ${table} SET ${column}=? WHERE rowid=?`, [input(value), rowid]) !== undefined });
    for (const { name } of columns) {
      const current = values[name];
      const other = rows.map(entry => entry.values[name]).find(value => value !== current && value !== null);
      if (other !== undefined) result.push(update("another row's value", name, other));
      if (typeof current === "string") result.push(update("a changed value", name, `${current}x`));
      if (typeof current === "number") result.push(update("a changed value", name, current + 1));
      if (current !== null) result.push(update("NULL", name, null));
      for (const [field, leaf] of Object.entries(jsonObject(current))) {
        const changed = typeof leaf === "string" ? `${leaf}x` : typeof leaf === "number" ? leaf + 1 : typeof leaf === "boolean" ? !leaf : undefined;
        if (changed !== undefined) result.push(update(`a changed ${field}`, name, JSON.stringify({ ...jsonObject(current), [field]: changed })));
        // A well-formed value of the same field from another row passes the row's own schema and reaches cross-row checks.
        const borrowed = rows.map(entry => jsonObject(entry.values[name])[field]).find(value => value !== undefined && JSON.stringify(value) !== JSON.stringify(leaf));
        if (borrowed !== undefined) result.push(update(`another row's ${field}`, name, JSON.stringify({ ...jsonObject(current), [field]: borrowed })));
      }
    }
    result.push({ label: `${table}[${String(index)}] deleted`, apply: db => applied(db, `DELETE FROM ${table} WHERE rowid=?`, [rowid]) !== undefined });
    result.push({ label: `${table}[${String(index)}] copied under a new key`, apply: db => {
      const copy = Object.fromEntries(columns.map(({ name, pk }) => {
        const value = values[name];
        return [name, pk === 0 ? value : typeof value === "string" ? `${value}-copy` : null];
      }));
      return applied(db, `INSERT INTO ${table}(${columns.map(({ name }) => name).join(",")}) VALUES(${columns.map(() => "?").join(",")})`,
        columns.map(({ name }) => input(copy[name]))) !== undefined;
    } });
  }
  return result;
}

describe("authority check closure", () => {
  let store: Awaited<ReturnType<typeof seedCheckClosureStore>>;
  let raw: DatabaseSync;
  let chainId: string;
  beforeAll(async () => {
    store = await seedCheckClosureStore();
    const { profileId } = store.database.getMeta();
    const { assistantHistory: history, assistantRunWatches: watches, runs } = store.database.authority;
    const watchOwner = randomUUID();
    const run = runs.get(QUEUED_RUN.envelope.runId);
    if (run === undefined) throw new Error("missing closure fixture run");
    const { envelope: { runId, workflow, enqueuedAt }, version } = run;
    expect(history.apply({ operation: "create", conversationId: watchOwner, title: "Watch closure" }, NOW).state).toBe("saved");
    watches.change({ conversationId: watchOwner, scope: { kind: "run", id: runId }, at: NOW, action: "add",
      members: [{ runId, version, park: { at: NOW, workflow, runNumber: null, enqueuedAt, outcome: "parked" } }] });
    const watcher = createAssistantRunWatcher({ store: watches, clock: manualClock(new Date(NOW)), assertCurrent() {},
      atomic: work => store.database.withAuthorityTransaction(work), run: runs.get, batch: () => [], label: () => "Person Lookup",
      append: (event, part, at) => history.appendRunWatch(event, part, at) });
    watcher.reconcile();
    expect(watcher.view().events).toHaveLength(1);
    const authorization = store.database.authority.assistantAuthorization;
    const expiresAt = new Date(Date.parse(NOW) + ASSISTANT_CHAT_TTL_MS).toISOString();
    const chat = authorization.createChat({ id: randomUUID(), profileId, epoch: 1, createdAt: NOW, expiresAt });
    const command = NotificationCommandRequestSchema.options[0].parse({ commandId: randomUUID(), requestedAt: NOW,
      requestedBy: "local-operator", source: "assistant", family: "notification", type: "notification-read",
      target: { notificationId: randomUUID(), actorId: "local-operator", expectedVersion: 1 } });
    authorization.createAction({ id: randomUUID(), chatId: chat.id, manifest: { revision: 1, entries: [] },
      binding: { profileId, accountSessionEpoch: chat.epoch, manifestRevision: 1, family: command.family, action: command.type,
        classification: "local-write", commandId: command.commandId, target: command.target, subject: { kind: "none" },
        options: { kind: "none" }, configDescriptor: { kind: "none" } },
      command, plan: null, revision: 1, state: "prepared", result: null, createdAt: NOW, expiresAt });
    store.database.authority.assistantAppliedEdits.insert({
      id: randomUUID(), actorId: command.requestedBy, committedAt: NOW, label: "Changed Headless browser",
      turn: { conversationId: chat.id, messageId: randomUUID(), profileId, epoch: chat.epoch,
        acceptedAt: NOW, ordinal: 1, acceptedRevision: 2, proposalAnswer: null },
      details: { kind: "settings", path: "browser.headless", command: "apply-settings", revision: 2,
        prior: { clear: true }, next: { set: false } },
    });
    store.closeDatabase();
    raw = new DatabaseSync(store.databasePath);
    const conversationId = seedAssistantPhaseOne(raw, profileId, expiresAt);
    chainId = randomUUID();
    raw.prepare("INSERT INTO assistant_chains(id,conversation_id,operator_id,revision,state) VALUES(?,?,?,2,'running')")
      .run(chainId, conversationId, LOCAL_OPERATOR_ACTOR_ID);
    raw.prepare(`INSERT INTO assistant_chain_steps(id,chain_id,ordinal,kind,state,proposal_id)
      SELECT ?,?,1,'saving','running',id FROM assistant_proposals WHERE conversation_id=?`)
      .run(randomUUID(), chainId, conversationId);
    raw.prepare(`INSERT INTO assistant_chain_steps(id,chain_id,ordinal,kind,state,session_claim_id)
      SELECT ?,?,2,'read-only','pending',action_id FROM assistant_session_claims WHERE conversation_id=?`)
      .run(randomUUID(), chainId, conversationId);
    // Another process's raw writer: no foreign keys and no guard triggers, inside a transaction this test rolls back. The
    // capture triggers stay, as they do for every writer that has not changed the schema.
    raw.exec("PRAGMA foreign_keys=OFF; BEGIN IMMEDIATE");
    dropGuardTriggers(raw);
  });
  afterAll(async () => {
    raw.exec("ROLLBACK");
    raw.close();
    await store.cleanup();
  });

  it("starts from a store the whole-store check accepts", () => {
    expect(verdict(() => validateAuthorityStore(raw))).toBeUndefined();
  });

  it.each([
    ["assistant_conversations", "id", "conversation", "SELECT conversation_id AS id FROM assistant_chains WHERE id=?"],
    ["assistant_proposals", "id", "proposal", "SELECT proposal_id AS id FROM assistant_chain_steps WHERE chain_id=? AND ordinal=1"],
    ["assistant_session_claims", "action_id", "session-claim", "SELECT session_claim_id AS id FROM assistant_chain_steps WHERE chain_id=? AND ordinal=2"],
  ] as const)("rechecks chain dependents of the old key when %s changes identity", (table, column, kind, boundOwner) => {
    raw.exec("SAVEPOINT chain_owner_key");
    try {
      const oldId = z.object({ id: z.uuid() }).parse(raw.prepare(boundOwner).get(chainId)).id;
      const newId = randomUUID(), cursor = logCursor(raw);
      raw.prepare(`UPDATE ${table} SET ${column}=? WHERE ${column}=?`).run(newId, oldId);
      const changes = readAuthorityChanges(raw, cursor);
      expect(changes).toMatchObject([{ table, op: "update", keys: [`${kind}:${oldId}`, `${kind}:${newId}`] }]);
      expect(() => validateAuthorityChanges(raw, changes, [])).toThrow();
    } finally { raw.exec("ROLLBACK TO chain_owner_key; RELEASE chain_owner_key"); }
  });

  it.each([
    ["assistant_messages", "UPDATE assistant_messages SET id=$newId WHERE id=$id"],
    ["assistant_run_watches", "UPDATE assistant_run_watches SET id=$newId, message_id=$newId WHERE id=$id"],
  ] as const)("refuses an orphaned watch link after renaming and deleting its %s row", (table, rename) => {
    raw.exec("SAVEPOINT watch_link");
    try {
      const { id } = z.object({ id: z.uuid() }).parse(raw.prepare("SELECT id FROM assistant_run_watches WHERE message_id IS NOT NULL").get());
      const newId = randomUUID(), cursor = logCursor(raw);
      expect(raw.prepare(rename).run({ $newId: newId, $id: id }).changes).toBe(1);
      expect(readAuthorityChanges(raw, cursor)).toMatchObject([{ table, op: "update", keys: [`watch:${id}`, `watch:${newId}`] }]);
      expect(raw.prepare(`DELETE FROM ${table} WHERE id=?`).run(newId).changes).toBe(1);

      const whole = verdict(() => validateAuthorityStore(raw));
      expect(whole).toBeDefined();
      expect(verdict(() => validateAuthorityChanges(raw, readAuthorityChanges(raw, cursor), []))).toBe(whole);
    } finally { raw.exec("ROLLBACK TO watch_link; RELEASE watch_link"); }
  });

  it.each(["assistant_messages", "assistant_run_watches"] as const)("rechecks a %s update through indexed link lookups, not a scan of every message or watch", table => {
    raw.exec("SAVEPOINT watch_cost");
    try {
      const { id } = z.object({ id: z.uuid() }).parse(raw.prepare("SELECT id FROM assistant_run_watches WHERE message_id IS NOT NULL").get());
      const cursor = logCursor(raw);
      expect(raw.prepare(`UPDATE ${table} SET id=id WHERE id=?`).run(id).changes).toBe(1);
      const { value, statements } = traceSqliteStatements(() => validateAuthorityChanges(raw, readAuthorityChanges(raw, cursor), []));
      expect(value).toBe("scoped");
      const scans = statements.flatMap(({ sql }) => raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all()
        .map(row => z.object({ detail: z.string() }).parse(row).detail)
        .filter(detail => /^SCAN (?:assistant_messages|assistant_run_watches|message|watch)\b/u.test(detail)).map(detail => `${detail} <- ${sql}`));
      expect(scans).toEqual([]);
    } finally { raw.exec("ROLLBACK TO watch_cost; RELEASE watch_cost"); }
  });

  it.each(AuthorityTableNameSchema.exclude(["debug_events"]).options)("refuses through the scoped check exactly when the whole check refuses an edit of %s", table => {
    const disagreements: string[] = [];
    let refused = 0;
    for (const mutation of mutations(raw, table)) {
      raw.exec("SAVEPOINT closure_case");
      try {
        const cursor = logCursor(raw), singleton = readSingletonImage(raw);
        if (!mutation.apply(raw)) continue;
        const whole = verdict(() => validateAuthorityStore(raw));
        const scoped = verdict(() => validateAuthorityChanges(raw, readAuthorityChanges(raw, cursor), singletonChangeKeys(singleton, readSingletonImage(raw))));
        if (whole !== undefined) refused += 1;
        if ((whole === undefined) !== (scoped === undefined)) disagreements.push(`${mutation.label}: whole=${whole ?? "valid"} scoped=${scoped ?? "valid"}`);
      } finally { raw.exec("ROLLBACK TO closure_case; RELEASE closure_case"); }
    }
    expect(disagreements).toEqual([]);
    expect(refused).toBeGreaterThan(0);
  });
});
