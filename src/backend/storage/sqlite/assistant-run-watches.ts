import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { AssistantRunWatchEventSchema, AssistantRunWatchStateSchema, type AssistantRunWatchEvent } from "../../../models/dashboard/assistant.js";
import { IsoInstantSchema, PositiveIntSchema, RunIdSchema, WorkflowIdSchema } from "../../../rules/identity/ids.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { RunOutcomeSchema } from "../../../models/run/lifecycle-vocabulary.js";

export type RunWatchScope = Readonly<{ kind: "run" | "batch"; id: string }>;
const WatchSnapshotSchema = z.strictObject({ workflow: WorkflowIdSchema, runNumber: PositiveIntSchema.nullable(),
  enqueuedAt: IsoInstantSchema, outcome: z.union([RunOutcomeSchema, z.literal("parked")]) });
const WatchParkSchema = WatchSnapshotSchema.extend({ at: IsoInstantSchema, outcome: z.literal("parked") });
export type RunWatchObservation = z.infer<typeof WatchSnapshotSchema> & Readonly<{ id: string; conversationId: string; runId: string;
  version: number; at: string; state: AssistantRunWatchEvent["state"] }>;
const LinkedRunStateSchema = z.strictObject({ conversationId: z.uuid(), runId: RunIdSchema, state: z.string().min(1),
  watching: z.literal([0, 1]) });
type LinkedRunState = z.infer<typeof LinkedRunStateSchema>;
export interface RunWatchStore {
  runIdByNumber(number: number): string | undefined;
  change(input: Readonly<{ conversationId: string; scope: RunWatchScope; at: string; action: "add" | "remove";
    members: readonly Readonly<{ runId: string; version: number; park: z.input<typeof WatchParkSchema> | null }>[] }>): void;
  pending(now: string): readonly RunWatchObservation[];
  delivered(event: AssistantRunWatchEvent): void;
  runStates(now: string): readonly LinkedRunState[];
  view(now: string): Readonly<{ events: readonly AssistantRunWatchEvent[]; needsYou: number }>;
}

const sources = `SELECT conversation_id, run_id, cycle, run_version FROM assistant_run_watches WHERE event_json IS NULL
  UNION ALL
  SELECT claims.conversation_id, json_extract(v.value,'$.target.runId'), 0, json_extract(v.value,'$.after')
  FROM (
    SELECT p.conversation_id, r.command_id FROM assistant_proposals p JOIN assistant_proposal_rows r ON r.proposal_id=p.id WHERE p.state='answered'
    UNION ALL SELECT s.conversation_id, s.command_id FROM assistant_session_claims s
  ) claims JOIN commands c ON c.id=claims.command_id, json_each(c.outcome_json,'$.versionChanges') v
  WHERE c.family='start' AND c.state='succeeded' AND json_extract(c.request_json,'$.source')='assistant'
    AND json_extract(c.outcome_json,'$.result.state') IN ('applied','already-applied')
    AND json_extract(v.value,'$.target.family')='run' AND json_extract(v.value,'$.before')=0`;
const openCycle = `NOT EXISTS (SELECT 1 FROM assistant_run_watches e WHERE e.conversation_id=s.conversation_id
  AND e.run_id=s.run_id AND e.cycle=s.cycle AND e.kind IN ('finished','failed'))`;
const watchState = (outcome: string) => outcome === "parked" ? "needs-you" : outcome === "failed" ? "failed" : "finished";
const observableStates = "('parked-gate','parked-write','terminal')";

function insertObservations(row: "NEW" | "r", runJoin: string, eligible: string): string {
  return `INSERT INTO assistant_run_watches
    SELECT lower(hex(randomblob(4))||'-'||hex(randomblob(2))||'-4'||substr(hex(randomblob(2)),2)||'-8'||substr(hex(randomblob(2)),2)||'-'||hex(randomblob(6))),
      s.conversation_id, CASE WHEN ${row}.state<>'terminal' THEN 'needs-you' WHEN ${row}.outcome='failed' THEN 'failed' ELSE 'finished' END,
      ${row}.id, ${row}.id, json_extract(${row}.lifecycle_json,CASE WHEN ${row}.state='terminal' THEN '$.lifecycle.endedAt' ELSE '$.lifecycle.parkedAt' END),
      s.cycle, ${row}.version, json_object('workflow',${row}.workflow,'runNumber',${row}.run_number,'enqueuedAt',${row}.enqueued_at,
        'outcome',coalesce(${row}.outcome,'parked')), NULL
    FROM (${sources}) s JOIN assistant_conversations c ON c.id=s.conversation_id ${runJoin}
    WHERE ${eligible} AND s.run_version<${row}.version AND ${openCycle}
    GROUP BY s.conversation_id,s.run_id,s.cycle
    ON CONFLICT(conversation_id,run_id,cycle,kind,target_id) DO NOTHING`;
}

export const ASSISTANT_RUN_WATCH_SEED_ID = "assistant-run-watch-seed";
export function seedAssistantRunWatchObservations(database: DatabaseSync, now: string): void {
  database.prepare(insertObservations("r", `JOIN runs r ON r.id=s.run_id AND r.state IN ${observableStates}`, "c.expires_at>?"))
    .run(IsoInstantSchema.parse(now));
}

export const ASSISTANT_RUN_WATCHES_TABLE = "assistant_run_watches";
export const ASSISTANT_RUN_WATCHES_SCHEMA_VERSION = 53;
export const ASSISTANT_RUN_WATCHES_STATEMENTS = Object.freeze([
  `CREATE TABLE assistant_run_watches (
    id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL REFERENCES assistant_conversations(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK(kind IN ('run','batch','needs-you','finished','failed')),
    target_id TEXT NOT NULL, run_id TEXT NOT NULL, at TEXT NOT NULL, cycle INTEGER NOT NULL CHECK(cycle>=0),
    run_version INTEGER NOT NULL CHECK(run_version>0), event_json TEXT CHECK(event_json IS NULL OR json_valid(event_json)),
    message_id TEXT REFERENCES assistant_messages(id) ON DELETE CASCADE,
    UNIQUE(conversation_id,run_id,cycle,kind,target_id),
    CHECK((kind IN ('run','batch'))=(event_json IS NULL)),
    CHECK(kind='batch' OR target_id=run_id),
    CHECK(message_id IS NULL OR (event_json IS NOT NULL AND message_id=id))
  ) STRICT`,
  `CREATE INDEX assistant_run_watches_pending ON assistant_run_watches(conversation_id,run_version,id) WHERE event_json IS NOT NULL AND message_id IS NULL`,
  `CREATE INDEX assistant_run_watches_member ON assistant_run_watches(run_id) WHERE event_json IS NULL`,
  `CREATE TRIGGER assistant_run_watches_deliver_once BEFORE UPDATE ON assistant_run_watches
    WHEN NOT (OLD.event_json IS NOT NULL AND OLD.message_id IS NULL AND NEW.message_id IS OLD.id
      AND NEW.id=OLD.id AND NEW.conversation_id=OLD.conversation_id AND NEW.kind=OLD.kind AND NEW.target_id=OLD.target_id
      AND NEW.run_id=OLD.run_id AND NEW.at=OLD.at AND NEW.cycle=OLD.cycle AND NEW.run_version=OLD.run_version)
    BEGIN SELECT RAISE(ABORT,'assistant-run-watch-immutable'); END`,
  `CREATE TRIGGER assistant_run_watches_observe AFTER UPDATE OF state ON runs
    WHEN NEW.state<>OLD.state AND NEW.state IN ${observableStates} BEGIN
    ${insertObservations("NEW", "", "s.run_id=NEW.id AND c.expires_at>NEW.updated_at")};
    DELETE FROM assistant_run_watches WHERE NEW.state='terminal' AND run_id=NEW.id AND run_version<NEW.version AND event_json IS NULL;
  END`,
]);

const ScopeKindSchema = z.enum(["run", "batch"]);
const CycleSchema = z.number().int().nonnegative();
const WatchChangeSchema = z.strictObject({ conversationId: z.uuid(), scope: z.strictObject({ kind: ScopeKindSchema, id: z.uuid() }),
  at: IsoInstantSchema, members: z.array(z.strictObject({ runId: RunIdSchema, version: PositiveIntSchema, park: WatchParkSchema.nullable() })).readonly(),
  action: z.enum(["add", "remove"]) })
  .refine(input => input.scope.kind === "batch" || input.members.every(member => member.runId === input.scope.id), "assistant-run-watch-member-mismatch");
export const AssistantRunWatchRowSchema = z.strictObject({ id: z.uuid(), conversation_id: z.uuid(),
  kind: z.union([ScopeKindSchema, AssistantRunWatchStateSchema]), target_id: z.uuid(), run_id: RunIdSchema, at: IsoInstantSchema,
  cycle: CycleSchema, run_version: PositiveIntSchema, event_json: z.string().nullable(), message_id: z.uuid().nullable(),
}).transform(row => ({ ...row,
  snapshot: row.event_json !== null && row.message_id === null ? WatchSnapshotSchema.parse(JSON.parse(row.event_json)) : null,
  event: row.event_json !== null && row.message_id !== null ? AssistantRunWatchEventSchema.parse(JSON.parse(row.event_json)) : null,
})).refine(row => (row.kind === "batch" || row.target_id === row.run_id) && (row.event !== null
  ? row.event.id === row.id && row.event.conversationId === row.conversation_id && row.event.state === row.kind
    && row.event.target.runId === row.run_id && row.event.at === row.at && row.message_id === row.id
  : row.message_id === null && (row.snapshot === null ? row.kind === "run" || row.kind === "batch" : watchState(row.snapshot.outcome) === row.kind)),
"assistant-run-watch-row-mismatch");

interface Ports {
  database: DatabaseSync;
  profileId(): string;
  read<T>(work: () => T): T;
  mutate<T>(table: typeof ASSISTANT_RUN_WATCHES_TABLE, work: () => Readonly<{ result: T; changes: number }>): T;
}

const PARKED_STATES: ReadonlySet<string> = new Set(["parked-gate", "parked-write"]);

export function createAssistantRunWatchRepository(ports: Ports): RunWatchStore {
  const { database } = ports;
  const mutate = <T>(work: () => Readonly<{ result: T; changes: number }>) => ports.mutate(ASSISTANT_RUN_WATCHES_TABLE, work);
  const events = (now: string, delivery: "pending" | "delivered") => database.prepare(`SELECT w.* FROM assistant_run_watches w
    JOIN assistant_conversations c ON c.id=w.conversation_id WHERE c.profile_id=? AND c.expires_at>?
      AND w.event_json IS NOT NULL AND w.message_id IS ${delivery === "pending" ? "NULL" : "NOT NULL"}
    ORDER BY w.run_version,w.id`).all(ports.profileId(), now).map(raw => AssistantRunWatchRowSchema.parse(raw));
  const runStates = (now: string) => database.prepare(`SELECT DISTINCT s.conversation_id AS conversationId, s.run_id AS runId, r.state AS state, ${openCycle} AS watching
    FROM (${sources}) s JOIN assistant_conversations c ON c.id=s.conversation_id JOIN runs r ON r.id=s.run_id
    WHERE c.profile_id=? AND c.expires_at>? ORDER BY s.conversation_id,s.run_id,watching`)
    .all(ports.profileId(), now).map(row => LinkedRunStateSchema.parse(row));
  return Object.freeze<RunWatchStore>({
    runIdByNumber: number => ports.read(() => {
      const rows = database.prepare("SELECT id FROM runs WHERE run_number=? LIMIT 2").all(number);
      return rows.length === 1 ? RunIdSchema.parse(rows[0]?.id) : undefined;
    }),
    change(input) {
      const { conversationId, scope, at, members, action } = WatchChangeSchema.parse(input);
      mutate(() => {
        if (database.prepare("SELECT 1 FROM assistant_conversations WHERE id=? AND profile_id=? AND expires_at>?")
          .get(conversationId, ports.profileId(), at) === undefined) throw new Error("assistant-run-watch-chat-stale");
        if (action === "remove") {
          const removed = database.prepare("DELETE FROM assistant_run_watches WHERE conversation_id=? AND kind=? AND target_id=?")
            .run(conversationId, scope.kind, scope.id);
          return { result: undefined, changes: Number(removed.changes) };
        }
        const nextCycle = database.prepare(`SELECT coalesce(max(cycle)+1,0) AS cycle FROM assistant_run_watches
          WHERE conversation_id=? AND run_id=? AND kind IN ('finished','failed')`);
        const insert = database.prepare(`INSERT INTO assistant_run_watches VALUES(?,?,?,?,?,?,?,?,?,NULL)
          ON CONFLICT(conversation_id,run_id,cycle,kind,target_id) DO NOTHING`);
        let changes = 0;
        for (const { runId, version, park } of members) {
          const { cycle } = z.strictObject({ cycle: CycleSchema }).parse(nextCycle.get(conversationId, runId));
          changes += Number(insert.run(randomUUID(), conversationId, scope.kind, scope.id, runId, at, cycle, version, null).changes);
          if (park !== null) {
            const { at: parkedAt, ...snapshot } = park;
            changes += Number(insert.run(randomUUID(), conversationId, "needs-you", runId, runId, parkedAt, cycle, version, canonicalJsonStringify(snapshot)).changes);
          }
        }
        return { result: undefined, changes };
      });
    },
    pending: now => ports.read(() => events(now, "pending").map(row => {
      if (row.snapshot === null) throw new Error("assistant-run-watch-observation-missing");
      return { ...row.snapshot, id: row.id, conversationId: row.conversation_id, runId: row.run_id, version: row.run_version,
        at: row.at, state: watchState(row.snapshot.outcome) };
    })),
    delivered(input) {
      const event = AssistantRunWatchEventSchema.parse(input);
      mutate(() => {
        const changes = Number(database.prepare(`UPDATE assistant_run_watches SET message_id=id,event_json=? WHERE id=? AND event_json IS NOT NULL
          AND message_id IS NULL AND conversation_id=? AND kind=? AND run_id=? AND at=?`)
          .run(canonicalJsonStringify(event), event.id, event.conversationId, event.state, event.target.runId, event.at).changes);
        if (changes !== 1) throw new Error("assistant-run-watch-delivery-mismatch");
        return { result: undefined, changes };
      });
    },
    runStates: now => ports.read(() => runStates(now)),
    view: now => ports.read(() => ({ events: events(now, "delivered").map(row => {
      if (row.event === null) throw new Error("assistant-run-watch-event-missing");
      return row.event;
    }), needsYou: new Set(runStates(now).filter(({ state, watching }) => watching === 1 && PARKED_STATES.has(state)).map(({ runId }) => runId)).size })),
  });
}
