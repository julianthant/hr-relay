import { z } from "zod";
import type { DatabaseSync } from "node:sqlite";
import { ASSISTANT_START_ROWS_MAX, AssistantProposalRecordSchema, AssistantProposalSnapshotSchema, AssistantRowResultSchema,
  AssistantSessionClaimSchema, AssistantSessionOutcomeSchema, AssistantProposalStepSchema,
  type AssistantProposalRecord, type AssistantProposalSnapshot, type AssistantProposalStep } from "../../../models/dashboard/assistant.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { assistantM1MessageFromRow, type AssistantM1Attempt, type AssistantM1HistoryRepository } from "./assistant-history.js";

const proposalRowsTable = (maximum: number) => `CREATE TABLE assistant_proposal_rows (
    id TEXT PRIMARY KEY, proposal_id TEXT NOT NULL REFERENCES assistant_proposals(id) ON DELETE CASCADE,
    ordinal INTEGER NOT NULL CHECK(ordinal BETWEEN 1 AND ${String(maximum)}), command_id TEXT UNIQUE,
    state TEXT NOT NULL CHECK(state IN ('not-started','claimed','applied','refused','unknown')),
    result_json TEXT NOT NULL CHECK(json_valid(result_json)), UNIQUE(proposal_id,ordinal),
    CHECK(state IN ('not-started','refused') OR command_id IS NOT NULL), CHECK(state<>'not-started' OR command_id IS NULL)
  ) STRICT`;
const proposalRowsTrigger = `CREATE TRIGGER assistant_proposal_rows_settle_once BEFORE UPDATE ON assistant_proposal_rows
    WHEN NOT (NEW.id=OLD.id AND NEW.proposal_id=OLD.proposal_id AND NEW.ordinal=OLD.ordinal
      AND ((OLD.state='not-started' AND NEW.state IN ('claimed','refused') AND (NEW.state='refused' OR NEW.command_id IS NOT NULL))
        OR (OLD.state='claimed' AND NEW.state IN ('applied','refused','unknown') AND NEW.command_id IS OLD.command_id)))
    BEGIN SELECT RAISE(ABORT,'assistant-proposal-row-immutable'); END`;

export const ASSISTANT_PROPOSAL_STATEMENTS = Object.freeze([
  `CREATE TABLE assistant_proposals (
    id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL REFERENCES assistant_conversations(id) ON DELETE CASCADE,
    revision INTEGER NOT NULL CHECK(revision>0), rendered_message_id TEXT NOT NULL UNIQUE, rendered_digest TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('open','answered','superseded')), answer_message_id TEXT UNIQUE,
    snapshot_json TEXT NOT NULL CHECK(json_valid(snapshot_json)), created_at TEXT NOT NULL,
    CHECK((state='answered')=(answer_message_id IS NOT NULL))
  ) STRICT`,
  "CREATE UNIQUE INDEX assistant_proposals_one_open ON assistant_proposals(conversation_id) WHERE state='open'",
  `CREATE TRIGGER assistant_proposals_answer_once BEFORE UPDATE ON assistant_proposals
    WHEN NOT (OLD.state='open' AND NEW.state IN ('answered','superseded') AND NEW.id=OLD.id AND NEW.conversation_id=OLD.conversation_id
      AND NEW.revision=OLD.revision AND NEW.rendered_message_id=OLD.rendered_message_id AND NEW.rendered_digest=OLD.rendered_digest
      AND NEW.snapshot_json=OLD.snapshot_json AND NEW.created_at=OLD.created_at)
    BEGIN SELECT RAISE(ABORT,'assistant-proposal-immutable'); END`,
  proposalRowsTable(ASSISTANT_START_ROWS_MAX),
  proposalRowsTrigger,
  `CREATE TABLE assistant_session_claims (
    action_id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL REFERENCES assistant_conversations(id) ON DELETE CASCADE,
    accepted_message_id TEXT NOT NULL, request_digest TEXT NOT NULL, command_id TEXT NOT NULL UNIQUE,
    state TEXT NOT NULL CHECK(state IN ('claimed','started','refused','unknown')),
    claim_json TEXT NOT NULL CHECK(json_valid(claim_json)), outcome_json TEXT NOT NULL CHECK(json_valid(outcome_json)),
    UNIQUE(accepted_message_id,request_digest)
  ) STRICT`,
  `CREATE TRIGGER assistant_session_claims_settle_once BEFORE UPDATE ON assistant_session_claims
    WHEN NOT (OLD.state='claimed' AND NEW.state IN ('started','refused','unknown') AND NEW.action_id=OLD.action_id AND NEW.conversation_id=OLD.conversation_id
      AND NEW.accepted_message_id=OLD.accepted_message_id AND NEW.request_digest=OLD.request_digest AND NEW.command_id=OLD.command_id AND NEW.claim_json=OLD.claim_json)
    BEGIN SELECT RAISE(ABORT,'assistant-session-claim-immutable'); END`,
]);

export const ASSISTANT_CHAIN_PROPOSAL_STATEMENTS = Object.freeze([
  "ALTER TABLE assistant_proposal_rows RENAME TO assistant_proposal_rows_prior",
  "DROP TRIGGER assistant_proposal_rows_change_delete",
  proposalRowsTable(5 * ASSISTANT_START_ROWS_MAX),
  "INSERT INTO assistant_proposal_rows SELECT * FROM assistant_proposal_rows_prior",
  "DROP TABLE assistant_proposal_rows_prior",
  proposalRowsTrigger,
]);

type Table = "assistant_proposals" | "assistant_proposal_rows" | "assistant_session_claims";
interface Ports {
  database: DatabaseSync;
  profileId(): string;
  read<T>(work: () => T): T;
  mutate<T>(table: Table, work: () => Readonly<{ result: T; changes: number }>): T;
  readonly accepted: Pick<AssistantM1HistoryRepository, "sending">;
}
const ProposalRowSchema = z.strictObject({ id: z.uuid(), conversation_id: z.uuid(), revision: z.number(), rendered_message_id: z.uuid(), rendered_digest: z.string(),
  state: z.string(), answer_message_id: z.string().nullable(), snapshot_json: z.string(), created_at: z.string() });
const RenderedRowSchema = z.strictObject({ rendered_message_id: z.uuid(), state: z.enum(["open", "answered", "superseded"]), label: z.string().min(1),
  dry_run: z.literal([0, 1]), facts: z.string().nullable(), chain_steps: z.string().nullable(), answer_message_id: z.uuid().nullable(),
  save_decision: z.literal([0, 1]), row_count: z.int().positive() });
const RenderedStepSchema = z.object(AssistantProposalStepSchema.shape);
const renderedSteps = ({ label, dry_run, facts, chain_steps }: z.infer<typeof RenderedRowSchema>): AssistantProposalStep[] => chain_steps === null
  ? [RenderedStepSchema.parse({ label, dryRun: dry_run === 1, ...(facts === null ? {} : { facts: JSON.parse(facts) as unknown }) })]
  : z.array(RenderedStepSchema).min(1).parse(JSON.parse(chain_steps));
const ResultRowSchema = z.strictObject({ id: z.uuid(), state: z.string(), command_id: z.string().nullable(), result_json: z.string() });
const ClaimRowSchema = z.strictObject({ state: z.string(), claim_json: z.string(), outcome_json: z.string() });

export function createAssistantProposalRepository(ports: Ports) {
  const { database } = ports;
  const conflict = (reason: string): never => { throw new Error(`assistant-proposal-${reason}`); };
  const owned = (conversationId: string) => {
    const row = database.prepare("SELECT profile_id FROM assistant_conversations WHERE id=?").get(conversationId);
    if (z.object({ profile_id: z.uuid() }).safeParse(row).data?.profile_id !== ports.profileId()) conflict("conversation-not-owned");
  };
  const message = (id: string) => {
    const raw = database.prepare("SELECT * FROM assistant_messages WHERE id=?").get(id);
    return raw === undefined ? undefined : assistantM1MessageFromRow(raw);
  };
  const answeredBy = (snapshot: AssistantProposalSnapshot, answerMessageId: string) => {
    const answer = message(answerMessageId), recording = answer?.payload.recording;
    if (answer?.conversationId !== snapshot.conversationId || recording?.kind !== "accepted-turn") return undefined;
    const turn = recording.acceptedTurn;
    return turn.messageId === answer.id && turn.conversationId === snapshot.conversationId && turn.profileId === ports.profileId()
      && canonicalJsonStringify(turn.proposalAnswer) === canonicalJsonStringify({ proposalId: snapshot.id, proposalRevision: snapshot.revision,
        renderedMessageId: snapshot.renderedMessageId, renderedDigest: snapshot.renderedDigest }) ? answer : undefined;
  };
  const record = (raw: unknown): AssistantProposalRecord => {
    const row = ProposalRowSchema.parse(raw), snapshot = AssistantProposalSnapshotSchema.parse(JSON.parse(row.snapshot_json));
    if (snapshot.id !== row.id || snapshot.conversationId !== row.conversation_id || snapshot.revision !== row.revision || snapshot.renderedMessageId !== row.rendered_message_id
      || snapshot.renderedDigest !== row.rendered_digest || snapshot.createdAt !== row.created_at || snapshot.profileId !== ports.profileId()) conflict("record-invalid");
    const results = database.prepare("SELECT id,state,command_id,result_json FROM assistant_proposal_rows WHERE proposal_id=? ORDER BY ordinal").all(row.id).map(raw => {
      const result = ResultRowSchema.parse(raw), parsed = AssistantRowResultSchema.parse(JSON.parse(result.result_json));
      if (parsed.state !== result.state || ("commandId" in parsed ? parsed.commandId : null) !== result.command_id) conflict("row-invalid");
      return { rowId: result.id, result: parsed };
    });
    if (canonicalJsonStringify(results.map(entry => entry.rowId)) !== canonicalJsonStringify(snapshot.rows.map(entry => entry.id))) conflict("rows-invalid");
    if (row.state === "answered" && (row.answer_message_id === null || answeredBy(snapshot, row.answer_message_id) === undefined)) conflict("answer-invalid");
    return AssistantProposalRecordSchema.parse({ snapshot, rows: results,
      lifecycle: row.state === "answered" ? { state: "answered", answerMessageId: row.answer_message_id } : { state: row.state } });
  };
  const find = (id: string) => {
    const raw = database.prepare("SELECT * FROM assistant_proposals WHERE id=?").get(z.uuid().parse(id));
    return raw === undefined ? undefined : record(raw);
  };
  const claimRecord = (raw: unknown) => {
    const row = ClaimRowSchema.parse(raw), claim = AssistantSessionClaimSchema.parse(JSON.parse(row.claim_json)), outcome = AssistantSessionOutcomeSchema.parse(JSON.parse(row.outcome_json));
    if (outcome.state !== row.state || claim.acceptedTurn.profileId !== ports.profileId()) conflict("session-claim-invalid");
    return Object.freeze({ claim, outcome });
  };
  const sessions = {
    claim(input: z.input<typeof AssistantSessionClaimSchema>) {
      const claim = AssistantSessionClaimSchema.parse(input);
      if (claim.acceptedTurn.profileId !== ports.profileId()) conflict("session-claim-not-owned");
      return ports.mutate("assistant_session_claims", () => {
        owned(claim.acceptedTurn.conversationId);
        const inserted = database.prepare(`INSERT INTO assistant_session_claims(action_id,conversation_id,accepted_message_id,request_digest,command_id,state,claim_json,outcome_json)
          VALUES(?,?,?,?,?,'claimed',?,?) ON CONFLICT DO NOTHING`).run(claim.actionId, claim.acceptedTurn.conversationId, claim.acceptedTurn.messageId, claim.requestDigest,
          claim.command.commandId, canonicalJsonStringify(claim), canonicalJsonStringify({ state: "claimed" }));
        return { result: inserted.changes === 1, changes: Number(inserted.changes) };
      });
    },
    settle(actionId: string, input: Exclude<z.input<typeof AssistantSessionOutcomeSchema>, { state: "claimed" }>) {
      const outcome = AssistantSessionOutcomeSchema.parse(input);
      ports.mutate("assistant_session_claims", () => {
        const updated = database.prepare("UPDATE assistant_session_claims SET state=?,outcome_json=? WHERE action_id=? AND state='claimed'")
          .run(outcome.state, canonicalJsonStringify(outcome), z.uuid().parse(actionId));
        if (updated.changes !== 1) conflict("session-claim-not-claimed");
        return { result: undefined, changes: 1 };
      });
    },
    byCommand(commandId: string) {
      return ports.read(() => {
        const raw = database.prepare("SELECT state,claim_json,outcome_json FROM assistant_session_claims WHERE command_id=?").get(z.uuid().parse(commandId));
        return raw === undefined ? undefined : claimRecord(raw);
      });
    },
    byAction(id: string) {
      return ports.read(() => {
        const raw = database.prepare("SELECT state,claim_json,outcome_json FROM assistant_session_claims WHERE action_id=?").get(z.uuid().parse(id));
        return raw === undefined ? undefined : claimRecord(raw);
      });
    },
    startedForActivity(day: string, now: string) {
      const since = `${z.iso.date().parse(day)}T00:00:00.000Z`;
      return ports.read(() => database.prepare(`SELECT s.state,s.claim_json,s.outcome_json FROM assistant_session_claims s
        JOIN assistant_conversations c ON c.id=s.conversation_id
        WHERE c.profile_id=? AND c.expires_at>? AND s.state='started'
          AND (json_extract(s.claim_json,'$.claimedAt')>=? OR EXISTS (
            SELECT 1 FROM json_each(s.outcome_json,'$.runIds') ids JOIN runs r ON r.id=ids.value WHERE r.local_day=?
          ))`).all(ports.profileId(), z.iso.datetime().parse(now), since, day).map(claimRecord));
    },
  };
  return Object.freeze({
    sessions,
    issue(input: AssistantProposalSnapshot): AssistantProposalRecord {
      const snapshot = AssistantProposalSnapshotSchema.parse(input);
      if (snapshot.profileId !== ports.profileId()) conflict("not-owned");
      return ports.mutate("assistant_proposals", () => {
        owned(snapshot.conversationId);
        const rendered = message(snapshot.renderedMessageId), latest = z.object({ ordinal: z.number().int() })
          .parse(database.prepare("SELECT MAX(ordinal) AS ordinal FROM assistant_messages WHERE conversation_id=?").get(snapshot.conversationId)).ordinal;
        if (rendered?.conversationId !== snapshot.conversationId || rendered.payload.recording.kind !== "reply"
          || rendered.payload.recording.acceptedMessageId !== snapshot.sourceMessageId || rendered.ordinal !== latest) conflict("rendered-message-invalid");
        const superseded = database.prepare("UPDATE assistant_proposals SET state='superseded' WHERE conversation_id=? AND state='open'").run(snapshot.conversationId);
        database.prepare(`INSERT INTO assistant_proposals(id,conversation_id,revision,rendered_message_id,rendered_digest,state,answer_message_id,snapshot_json,created_at)
          VALUES(?,?,?,?,?,'open',NULL,?,?)`).run(snapshot.id, snapshot.conversationId, snapshot.revision, snapshot.renderedMessageId, snapshot.renderedDigest,
          canonicalJsonStringify(snapshot), snapshot.createdAt);
        const insertRow = database.prepare("INSERT INTO assistant_proposal_rows(id,proposal_id,ordinal,command_id,state,result_json) VALUES(?,?,?,NULL,'not-started',?)");
        for (const row of snapshot.rows) insertRow.run(row.id, snapshot.id, row.ordinal, canonicalJsonStringify({ state: "not-started" }));
        const issued = find(snapshot.id) ?? conflict("issue-unproved");
        return { result: issued, changes: 1 + snapshot.rows.length + Number(superseded.changes) };
      });
    },
    read: (id: string) => ports.read(() => find(id)),
    rendered(messageIds: readonly string[]) {
      return ports.read(() => database.prepare(`SELECT p.rendered_message_id,p.state,p.answer_message_id,json_extract(p.snapshot_json,'$.label') AS label,
          json_extract(p.snapshot_json,'$.dryRun') AS dry_run,json_extract(p.snapshot_json,'$.facts') AS facts,json_extract(p.snapshot_json,'$.chainSteps') AS chain_steps,
          json_extract(p.snapshot_json,'$.rows[0].operation.action') IS 'recheck-write' AS save_decision,json_array_length(p.snapshot_json,'$.rows') AS row_count
        FROM json_each(?) ids JOIN assistant_proposals p ON p.rendered_message_id=ids.value
        WHERE json_extract(p.snapshot_json,'$.profileId')=? ORDER BY ids.key`).all(JSON.stringify(messageIds), ports.profileId()).map(raw => {
        const row = RenderedRowSchema.parse(raw);
        const lifecycle = row.state !== "answered" ? { state: row.state } : { state: row.state, answerMessageId: row.answer_message_id ?? conflict("answer-invalid") };
        return { messageId: row.rendered_message_id, lifecycle, steps: renderedSteps(row), chain: row.chain_steps !== null, saveDecision: row.save_decision === 1, rowCount: row.row_count };
      }));
    },
    answerTurn(id: string) {
      return ports.read(() => {
        const record = find(id);
        if (record?.lifecycle.state !== "answered") return undefined;
        const recording = answeredBy(record.snapshot, record.lifecycle.answerMessageId)?.payload.recording;
        return recording?.kind === "accepted-turn" ? recording.acceptedTurn : undefined;
      });
    },
    forActivity(since: string, now: string) {
      const row = ProposalRowSchema.extend({ answered_at: z.iso.datetime().nullable() });
      const lowerBound = z.iso.datetime().parse(since);
      return ports.read(() => database.prepare(`SELECT p.*, a.updated_at AS answered_at FROM assistant_proposals p
        JOIN assistant_conversations c ON c.id=p.conversation_id
        LEFT JOIN assistant_messages a ON a.id=p.answer_message_id
        WHERE c.profile_id=? AND c.expires_at>? AND (p.created_at>=? OR a.updated_at>=?)`)
        .all(ports.profileId(), z.iso.datetime().parse(now), lowerBound, lowerBound).map(raw => {
          const { answered_at, ...proposal } = row.parse(raw);
          return { ...record(proposal), answeredAt: answered_at };
        }));
    },
    open(conversationId: string) {
      return ports.read(() => {
        const raw = database.prepare("SELECT * FROM assistant_proposals WHERE conversation_id=? AND state='open'").get(z.uuid().parse(conversationId));
        return raw === undefined ? undefined : record(raw);
      });
    },
    claimAnswer(input: Readonly<{ proposalId: string; proposalRevision: number; renderedMessageId: string; renderedDigest: string; attempt: AssistantM1Attempt; now: string }>): boolean {
      const answerMessageId = input.attempt.acceptedTurn.messageId;
      return ports.mutate("assistant_proposals", () => {
        const shown = find(input.proposalId), answer = shown === undefined ? undefined : answeredBy(shown.snapshot, answerMessageId);
        const rendered = shown === undefined ? undefined : message(shown.snapshot.renderedMessageId);
        if (shown === undefined || answer === undefined || rendered === undefined || answer.ordinal <= rendered.ordinal
          || database.prepare(`SELECT 1 FROM assistant_messages WHERE conversation_id=? AND ordinal>? AND ordinal<?
            AND json_extract(payload_json,'$.recording.kind') IS NOT 'run-watch' LIMIT 1`)
            .get(answer.conversationId, rendered.ordinal, answer.ordinal) !== undefined
          || canonicalJsonStringify(answer.payload.recording.kind === "accepted-turn" ? answer.payload.recording.acceptedTurn : null) !== canonicalJsonStringify(input.attempt.acceptedTurn)
          || !ports.accepted.sending(input.attempt, input.now)) return { result: false, changes: 0 };
        owned(shown.snapshot.conversationId);
        const updated = database.prepare(`UPDATE assistant_proposals SET state='answered',answer_message_id=?
          WHERE id=? AND state='open' AND revision=? AND rendered_message_id=? AND rendered_digest=?`)
          .run(answerMessageId, z.uuid().parse(input.proposalId), input.proposalRevision, z.uuid().parse(input.renderedMessageId), input.renderedDigest);
        return { result: updated.changes === 1, changes: Number(updated.changes) };
      });
    },
    supersede(conversationId: string): void {
      ports.mutate("assistant_proposals", () => {
        const updated = database.prepare("UPDATE assistant_proposals SET state='superseded' WHERE conversation_id=? AND state='open'").run(z.uuid().parse(conversationId));
        return { result: undefined, changes: Number(updated.changes) };
      });
    },
    claimRow(proposalId: string, rowId: string, commandId: string): boolean {
      return ports.mutate("assistant_proposal_rows", () => {
        if (find(proposalId)?.lifecycle.state !== "answered") conflict("not-answered");
        const result = AssistantRowResultSchema.parse({ state: "claimed", commandId });
        if (result.state !== "claimed") return conflict("row-claim-invalid");
        const updated = database.prepare("UPDATE assistant_proposal_rows SET state='claimed',command_id=?,result_json=? WHERE id=? AND proposal_id=? AND state='not-started'")
          .run(result.commandId, canonicalJsonStringify(result), z.uuid().parse(rowId), proposalId);
        return { result: updated.changes === 1, changes: Number(updated.changes) };
      });
    },
    settleRow(proposalId: string, rowId: string, input: Exclude<z.input<typeof AssistantRowResultSchema>, { state: "not-started" | "claimed" }>): void {
      const result = AssistantRowResultSchema.parse(input);
      if (result.state === "not-started" || result.state === "claimed") return conflict("row-settlement-invalid");
      ports.mutate("assistant_proposal_rows", () => {
        const updated = result.state === "refused" && result.commandId === null
          ? database.prepare("UPDATE assistant_proposal_rows SET state='refused',result_json=? WHERE id=? AND proposal_id=? AND state='not-started'")
            .run(canonicalJsonStringify(result), z.uuid().parse(rowId), proposalId)
          : database.prepare("UPDATE assistant_proposal_rows SET state=?,result_json=? WHERE id=? AND proposal_id=? AND state='claimed' AND command_id=?")
            .run(result.state, canonicalJsonStringify(result), z.uuid().parse(rowId), proposalId, result.commandId);
        if (updated.changes !== 1) conflict("row-not-claimable");
        return { result: undefined, changes: 1 };
      });
    },
    hasRowCommand(commandId: string): boolean {
      return ports.read(() => database.prepare("SELECT 1 FROM assistant_proposal_rows WHERE command_id=?").get(z.uuid().parse(commandId)) !== undefined);
    },
    needsYou(now: string): number {
      return ports.read(() => z.object({ count: z.number().int().nonnegative() }).parse(database.prepare(`SELECT COUNT(*) AS count FROM assistant_proposals p
        JOIN assistant_conversations c ON c.id=p.conversation_id WHERE p.state='open' AND c.profile_id=? AND c.expires_at>?`).get(ports.profileId(), now)).count);
    },
  });
}
export type AssistantProposalRepository = ReturnType<typeof createAssistantProposalRepository>;
export type RenderedAssistantProposal = ReturnType<AssistantProposalRepository["rendered"]>[number];
