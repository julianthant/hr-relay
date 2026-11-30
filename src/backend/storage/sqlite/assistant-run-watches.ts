import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { RUN_REFERENCES_TABLE } from "../../../models/config/authority.js";
import { AssistantRunWatchEventSchema, AssistantRunWatchStateSchema, type AssistantRunWatchEvent } from "../../../models/dashboard/assistant.js";
import { RunOutcomeSchema, type RunOutcome } from "../../../models/run/record.js";
import { IsoInstantSchema, PositiveIntSchema, RunIdSchema } from "../../../rules/identity/ids.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { deletedRunFromRow } from "./deleted-run-row.js";

export type RunWatchScope = Readonly<{ kind: "run" | "batch"; id: string }>;
export type RunWatchIdentity = Readonly<{ runId: string; workflow: string; runNumber: number | null; enqueuedAt: string }>;
export type RunWatchCandidate = Readonly<{ conversationId: string; runId: string; since: string; cycle: number;
  enqueuedAt: string | null; afterVersion: number; needsRecorded: boolean }>;
type RunWatchTerminal = Readonly<{ outcome: RunOutcome | "history deleted"; endedAt: string }>;
export interface RunWatchStore {
  change(input: Readonly<{ conversationId: string; scope: RunWatchScope; at: string; action: "add" | "remove";
    members: readonly Readonly<{ runId: string; enqueuedAt: string; version: number; park: AssistantRunWatchEvent | null }>[] }>): void;
  candidates(now: string, conversationId?: string, scope?: RunWatchScope): readonly RunWatchCandidate[];
  firstPark(candidate: RunWatchCandidate, through?: string): string | undefined;
  firstTerminal(candidate: RunWatchCandidate): RunWatchTerminal | undefined;
  deletedTerminal(candidate: RunWatchCandidate): (RunWatchIdentity & RunWatchTerminal) | undefined;
  observe(event: AssistantRunWatchEvent, cycle: number): void;
  pending(now: string): readonly AssistantRunWatchEvent[];
  delivered(id: string): void;
  view(now: string): Readonly<{ events: readonly AssistantRunWatchEvent[]; needsYou: number }>;
}

export const ASSISTANT_RUN_WATCHES_TABLE = "assistant_run_watches";
export const ASSISTANT_RUN_WATCHES_SCHEMA_VERSION = 52;
export const ASSISTANT_RUN_WATCHES_STATEMENTS = Object.freeze([
  `CREATE TABLE assistant_run_watches (
    id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL REFERENCES assistant_conversations(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK(kind IN ('run','batch','needs-you','finished','failed')),
    target_id TEXT NOT NULL, run_id TEXT NOT NULL, at TEXT NOT NULL, cycle INTEGER NOT NULL CHECK(cycle>=0),
    enqueued_at TEXT, after_version INTEGER CHECK(after_version>0),
    event_json TEXT CHECK(event_json IS NULL OR json_valid(event_json)),
    message_id TEXT REFERENCES assistant_messages(id) ON DELETE CASCADE,
    UNIQUE(conversation_id,run_id,cycle,kind,target_id),
    CHECK((kind IN ('run','batch'))=(event_json IS NULL)),
    CHECK((enqueued_at IS NULL)=(event_json IS NOT NULL)),
    CHECK((after_version IS NULL)=(event_json IS NOT NULL)),
    CHECK(kind='batch' OR target_id=run_id),
    CHECK(message_id IS NULL OR (event_json IS NOT NULL AND message_id=id))
  ) STRICT`,
  `CREATE INDEX assistant_run_watches_pending ON assistant_run_watches(conversation_id,at,id) WHERE event_json IS NOT NULL AND message_id IS NULL`,
  `CREATE TRIGGER assistant_run_watches_deliver_once BEFORE UPDATE ON assistant_run_watches
    WHEN NOT (OLD.event_json IS NOT NULL AND OLD.message_id IS NULL AND NEW.message_id IS OLD.id
      AND NEW.id=OLD.id AND NEW.conversation_id=OLD.conversation_id AND NEW.kind=OLD.kind AND NEW.target_id=OLD.target_id
      AND NEW.run_id=OLD.run_id AND NEW.at=OLD.at AND NEW.cycle=OLD.cycle AND NEW.enqueued_at IS OLD.enqueued_at
      AND NEW.after_version IS OLD.after_version AND NEW.event_json=OLD.event_json)
    BEGIN SELECT RAISE(ABORT,'assistant-run-watch-immutable'); END`,
]);

const ScopeKindSchema = z.enum(["run", "batch"]);
const CycleSchema = z.number().int().nonnegative();
const WatchMemberSchema = z.strictObject({ runId: RunIdSchema, enqueuedAt: IsoInstantSchema, version: PositiveIntSchema,
  park: AssistantRunWatchEventSchema.nullable() });
const WatchChangeSchema = z.strictObject({ conversationId: z.uuid(), scope: z.strictObject({ kind: ScopeKindSchema, id: z.uuid() }),
  at: IsoInstantSchema, members: z.array(WatchMemberSchema).readonly(), action: z.enum(["add", "remove"]) })
  .refine(input => input.members.every(member => (input.scope.kind === "batch" || member.runId === input.scope.id) &&
    (member.park === null || member.park.conversationId === input.conversationId && member.park.target.runId === member.runId && member.park.state === "needs-you")),
  "assistant-run-watch-member-mismatch");
export const AssistantRunWatchRowSchema = z.strictObject({ id: z.uuid(), conversation_id: z.uuid(),
  kind: z.union([ScopeKindSchema, AssistantRunWatchStateSchema]), target_id: z.uuid(), run_id: RunIdSchema, at: IsoInstantSchema,
  cycle: CycleSchema, enqueued_at: IsoInstantSchema.nullable(), after_version: PositiveIntSchema.nullable(),
  event_json: z.string().nullable(), message_id: z.uuid().nullable(),
}).transform(row => ({ ...row, event: row.event_json === null ? null : AssistantRunWatchEventSchema.parse(JSON.parse(row.event_json)) }))
  .refine(row => (row.kind === "batch" || row.target_id === row.run_id) && (row.event === null
    ? row.enqueued_at !== null && row.after_version !== null && row.message_id === null && (row.kind === "run" || row.kind === "batch")
    : row.event.id === row.id && row.event.conversationId === row.conversation_id && row.event.state === row.kind
      && row.enqueued_at === null && row.after_version === null && row.event.target.runId === row.run_id
      && row.event.at === row.at && (row.message_id === null || row.message_id === row.id)),
  "assistant-run-watch-row-mismatch");

interface Ports {
  database: DatabaseSync;
  profileId(): string;
  read<T>(work: () => T): T;
  mutate<T>(table: typeof ASSISTANT_RUN_WATCHES_TABLE, work: () => Readonly<{ result: T; changes: number }>): T;
}

const CandidateRow = z.strictObject({ conversation_id: z.uuid(), run_id: RunIdSchema, since: IsoInstantSchema,
  cycle: CycleSchema, enqueued_at: IsoInstantSchema.nullable(), after_version: z.number().int().nonnegative(), needs_recorded: z.literal([0, 1]) });
const TerminalEvidenceRow = z.strictObject({ outcome: RunOutcomeSchema, ended_at: IsoInstantSchema });
const WatchCount = z.strictObject({ count: z.number().int().nonnegative() });

// Start attribution follows the applied command and the conversation's existing claim, including a chain's claims.
const sourcesSql = `WITH chats AS (
  SELECT id FROM assistant_conversations WHERE profile_id=? AND expires_at>?
), claims AS (
  SELECT p.conversation_id, r.command_id FROM chats JOIN assistant_proposals p ON p.conversation_id=chats.id
  JOIN assistant_proposal_rows r ON r.proposal_id=p.id WHERE r.command_id IS NOT NULL AND p.state='answered'
  UNION ALL
  SELECT s.conversation_id, s.command_id FROM chats JOIN assistant_session_claims s ON s.conversation_id=chats.id
), sources AS (
  SELECT w.conversation_id,w.run_id,w.at,w.cycle,w.enqueued_at,w.after_version
  FROM chats JOIN assistant_run_watches w ON w.conversation_id=chats.id WHERE w.event_json IS NULL
  UNION ALL
  SELECT cl.conversation_id, json_extract(target.value,'$.runId'), c.created_at, 0, NULL, 0 FROM claims cl JOIN commands c ON c.id=cl.command_id,
    json_each(c.outcome_json,'$.result.affectedTargets') target
    WHERE c.family='start' AND json_extract(c.request_json,'$.source')='assistant'
      AND json_extract(c.outcome_json,'$.result.state') IN ('applied','already-applied') AND json_extract(target.value,'$.family')='run'
), watched AS (
  SELECT s.conversation_id,s.run_id,min(s.at) AS since,s.cycle,max(s.enqueued_at) AS enqueued_at,min(s.after_version) AS after_version FROM sources s
    WHERE NOT EXISTS (SELECT 1 FROM assistant_run_watches w WHERE w.conversation_id=s.conversation_id AND w.run_id=s.run_id
      AND w.cycle=s.cycle AND w.kind IN ('finished','failed'))
    GROUP BY s.conversation_id,s.run_id,s.cycle
)`;

export function createAssistantRunWatchRepository(ports: Ports): RunWatchStore {
  const { database } = ports;
  const mutate = <T>(work: () => Readonly<{ result: T; changes: number }>) => ports.mutate(ASSISTANT_RUN_WATCHES_TABLE, work);
  const eventFromRow = (raw: unknown) => {
    const { event } = AssistantRunWatchRowSchema.parse(raw);
    if (event === null) throw new Error("assistant-run-watch-event-missing");
    return event;
  };
  const events = (now: string, delivery: "pending" | "delivered") => database.prepare(`SELECT w.* FROM assistant_run_watches w
    JOIN assistant_conversations c ON c.id=w.conversation_id WHERE c.profile_id=? AND c.expires_at>?
      AND w.event_json IS NOT NULL AND w.message_id IS ${delivery === "pending" ? "NULL" : "NOT NULL"}
    ORDER BY w.at,w.cycle,w.kind<>'needs-you',w.id`).all(ports.profileId(), now).map(eventFromRow);
  const insertEvent = (event: AssistantRunWatchEvent, cycle: number) => Number(database.prepare(
    `INSERT INTO assistant_run_watches VALUES(?,?,?,?,?,?,?,NULL,NULL,?,NULL)
     ON CONFLICT(conversation_id,run_id,cycle,kind,target_id) DO NOTHING`)
    .run(event.id, event.conversationId, event.state, event.target.runId, event.target.runId, event.at, cycle, canonicalJsonStringify(event)).changes);
  function firstTerminal(candidate: RunWatchCandidate, deletedFailures = 0): RunWatchTerminal | undefined {
    const raw = database.prepare(`WITH journal AS (
      SELECT json_extract(request_json,'$.operation') AS operation,
        json_extract(request_json,'$.request.claim') AS claim,
        json_extract(outcome_json,'$.completedAt') AS completed_at,
        json_extract(request_json,'$.request.now') AS recovery_at,
        coalesce(json_extract(outcome_json,'$.result.terminal.outcome'),json_extract(request_json,'$.request.terminal.authorization.kind'),
          CASE WHEN json_extract(request_json,'$.request.lifecycle.outcome')='interrupted' THEN 'interrupted' END) AS outcome,
        coalesce(json_extract(outcome_json,'$.result.terminal.endedAt'),
          CASE WHEN json_extract(request_json,'$.request.lifecycle.outcome')='interrupted' THEN json_extract(request_json,'$.request.lifecycle.endedAt') END,
          json_extract(request_json,'$.request.terminal.authorization.authorizedAt')) AS ended_at,
        json_extract(outcome_json,'$.result.appliedVersion') AS version
      FROM commands WHERE family='run-lifecycle' AND state='succeeded' AND json_extract(outcome_json,'$.result.runId')=?
    ), terminals AS (
      SELECT outcome,ended_at,version,0 AS inferred FROM journal WHERE outcome IS NOT NULL
      UNION ALL
      SELECT 'interrupted',completed_at,version-1,1 FROM journal WHERE operation='requeue' AND claim IS NULL AND outcome IS NULL
      UNION ALL
      SELECT 'failed',recovery_at,version,0 FROM journal
        WHERE operation='recover-crash' AND outcome IS NULL
          AND version=(SELECT max(version) FROM journal WHERE operation='recover-crash')
          AND ? > (SELECT count(*) FROM journal WHERE outcome='failed')
    ) SELECT outcome,ended_at FROM terminals WHERE version>? AND ended_at>=?
      ORDER BY version,inferred LIMIT 1`).get(candidate.runId, deletedFailures, candidate.afterVersion, candidate.since);
    if (raw === undefined) return undefined;
    const { outcome, ended_at } = TerminalEvidenceRow.parse(raw);
    return { outcome, endedAt: ended_at };
  }
  return Object.freeze<RunWatchStore>({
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
        const insert = database.prepare(`INSERT INTO assistant_run_watches VALUES(?,?,?,?,?,?,?,?,?,NULL,NULL)
          ON CONFLICT(conversation_id,run_id,cycle,kind,target_id) DO NOTHING`);
        let changes = 0;
        for (const { runId, enqueuedAt, version, park } of members) {
          const { cycle } = z.strictObject({ cycle: CycleSchema }).parse(nextCycle.get(conversationId, runId));
          changes += Number(insert.run(randomUUID(), conversationId, scope.kind, scope.id, runId, at, cycle, enqueuedAt, version).changes);
          if (park !== null) changes += insertEvent(park, cycle);
        }
        return { result: undefined, changes };
      });
    },
    candidates: (now, conversationId, scope) => ports.read(() => database.prepare(`${sourcesSql}
      SELECT w.*, EXISTS(SELECT 1 FROM assistant_run_watches e WHERE e.conversation_id=w.conversation_id
        AND e.run_id=w.run_id AND e.cycle=w.cycle AND e.kind='needs-you') AS needs_recorded
      FROM watched w WHERE (? IS NULL OR w.conversation_id=?) AND (? IS NULL OR EXISTS(
        SELECT 1 FROM assistant_run_watches s WHERE s.conversation_id=w.conversation_id AND s.run_id=w.run_id
          AND s.cycle=w.cycle AND s.kind=? AND s.target_id=?)) ORDER BY w.conversation_id,w.run_id,w.cycle`)
      .all(ports.profileId(), now, conversationId ?? null, conversationId ?? null, scope?.kind ?? null, scope?.kind ?? null, scope?.id ?? null).map(raw => {
        const { conversation_id, run_id, since, cycle, enqueued_at, after_version, needs_recorded } = CandidateRow.parse(raw);
        return { conversationId: conversation_id, runId: run_id, since, cycle, enqueuedAt: enqueued_at, afterVersion: after_version,
          needsRecorded: needs_recorded === 1 };
      })),
    firstPark: (candidate, through) => ports.read(() => {
      // shortcut: Write attempts lack a run version, so a timestamp tie needs a versioned lifecycle record.
      const row = database.prepare(`SELECT min(at) AS at FROM (
        SELECT json_extract(c.request_json,'$.request.lifecycle.parkedAt') AS at FROM ${RUN_REFERENCES_TABLE} r
          JOIN commands c ON c.id=json_extract(r.row_key,'$[0]') WHERE r.run_id=? AND r.table_name='commands' AND c.family='run-lifecycle'
          AND c.state='succeeded' AND json_extract(c.outcome_json,'$.result.runId')=r.run_id
          AND json_extract(c.request_json,'$.request.lifecycle.state') IN ('parked-gate','parked-write')
          AND json_extract(c.outcome_json,'$.result.appliedVersion')>?
        UNION ALL
        SELECT a.created_at FROM write_attempts a JOIN write_intents i ON i.id=a.intent_id
          WHERE i.run_id=? AND a.run_id=i.run_id AND json_extract(a.payload_json,'$.outcome.state')='parked'
          AND (?=0 OR a.created_at>?)
      ) WHERE at>=? AND (? IS NULL OR at<=?)`).get(candidate.runId, candidate.afterVersion, candidate.runId,
        candidate.afterVersion, candidate.since, candidate.since, through ?? null, through ?? null);
      return z.strictObject({ at: IsoInstantSchema.nullable() }).parse(row).at ?? undefined;
    }),
    firstTerminal: candidate => ports.read(() => firstTerminal(candidate)),
    deletedTerminal: candidate => ports.read(() => {
      const raw = database.prepare("SELECT * FROM deleted_runs WHERE run_id=?").get(candidate.runId);
      if (raw === undefined) return undefined;
      const { receipt } = deletedRunFromRow(raw);
      // The deletion receipt counts the crash failure row even after the row itself is gone.
      const evidence = firstTerminal(candidate, receipt.removed.find(entry => entry.table === "run_failures")?.rows ?? 0);
      const birth = candidate.enqueuedAt ?? z.strictObject({ at: IsoInstantSchema.nullable() }).parse(database.prepare(
        `SELECT min(created_at) AS at FROM commands WHERE family='run-lifecycle' AND state='succeeded' AND json_extract(outcome_json,'$.result.runId')=?
          AND json_extract(request_json,'$.operation')='create'`).get(candidate.runId)).at ?? candidate.since;
      // A tombstone proves terminality even when the command history lacks the exact outcome.
      return { runId: receipt.runId, workflow: receipt.workflow, runNumber: receipt.runNumber, enqueuedAt: birth,
        outcome: evidence?.outcome ?? "history deleted", endedAt: evidence?.endedAt ?? receipt.deletedAt };
    }),
    observe(input: AssistantRunWatchEvent, inputCycle: number) {
      const event = AssistantRunWatchEventSchema.parse(input), cycle = CycleSchema.parse(inputCycle), runId = event.target.runId;
      mutate(() => {
        const inserted = insertEvent(event, cycle);
        const removed = event.state === "needs-you" ? 0 : Number(database.prepare(`DELETE FROM assistant_run_watches
          WHERE conversation_id=? AND run_id=? AND cycle=? AND event_json IS NULL`).run(event.conversationId, runId, cycle).changes);
        return { result: undefined, changes: inserted + removed };
      });
    },
    pending: now => ports.read(() => events(now, "pending")),
    delivered(id) {
      mutate(() => {
        const changes = Number(database.prepare("UPDATE assistant_run_watches SET message_id=id WHERE id=? AND event_json IS NOT NULL AND message_id IS NULL")
          .run(z.uuid().parse(id)).changes);
        if (changes !== 1) throw new Error("assistant-run-watch-delivery-mismatch");
        return { result: undefined, changes };
      });
    },
    view: now => ports.read(() => ({ events: events(now, "delivered"), needsYou: WatchCount.parse(database.prepare(`${sourcesSql}
      SELECT count(DISTINCT w.run_id) AS count FROM watched w JOIN runs r ON r.id=w.run_id WHERE r.state IN ('parked-gate','parked-write')`)
        .get(ports.profileId(), now)).count })),
  });
}
