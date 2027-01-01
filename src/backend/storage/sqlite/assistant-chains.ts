import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { IsoInstantSchema, LOCAL_OPERATOR_ACTOR_ID, PositiveIntSchema, RunIdSchema } from "../../../rules/identity/ids.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { AssistantRunActionSchema } from "../../../models/run/lifecycle-command.js";
import { AssistantChainProgressSchema } from "../../../models/dashboard/assistant.js";

export const ASSISTANT_CHAIN_SCHEMA_VERSION = 50;
const MAX_STEPS = 5;
const { running, stopped } = AssistantChainProgressSchema.shape.state.enum;
const ChainStateSchema = z.enum([running, "waiting-for-yes", stopped, "failed", "done"]);
const StepKindSchema = z.enum(["read-only", "saving"]);
const StepStateSchema = z.enum(["pending", ...ChainStateSchema.options]);
const OperatorIdSchema = z.literal(LOCAL_OPERATOR_ACTOR_ID);
const FailureReasonSchema = z.string().min(1);
const sqlEnum = (values: readonly string[]) => values.map(value => `'${value}'`).join(",");

export const ASSISTANT_CHAIN_EXECUTION_MIGRATION = Object.freeze({ version: 51, statements: Object.freeze([
  "ALTER TABLE assistant_chains ADD COLUMN updated_at TEXT",
  "ALTER TABLE assistant_chain_steps ADD COLUMN operation_json TEXT CHECK(operation_json IS NULL OR json_valid(operation_json))",
  "ALTER TABLE assistant_chain_steps ADD COLUMN events_json TEXT NOT NULL DEFAULT '[]' CHECK(json_type(events_json)='array')",
  "CREATE INDEX assistant_chains_updated_idx ON assistant_chains(updated_at)",
  "CREATE INDEX assistant_chains_latest_idx ON assistant_chains(conversation_id,updated_at DESC)",
  `CREATE TRIGGER assistant_chain_operation_immutable BEFORE UPDATE OF operation_json ON assistant_chain_steps
    WHEN OLD.operation_json IS NOT NEW.operation_json
    BEGIN SELECT RAISE(ABORT,'assistant-chain-operation-immutable'); END`,
  `CREATE TRIGGER assistant_chain_events_append_only BEFORE UPDATE OF events_json ON assistant_chain_steps
    WHEN OLD.events_json IS NOT NEW.events_json AND (
      json_array_length(NEW.events_json) != json_array_length(OLD.events_json)+1 OR EXISTS(
        SELECT 1 FROM json_each(OLD.events_json) AS prior
          WHERE json_extract(NEW.events_json,'$['||prior.key||']') IS NOT prior.value))
    BEGIN SELECT RAISE(ABORT,'assistant-chain-events-immutable'); END`,
]) });

const ChainReferenceSchema = z.strictObject({
  kind: z.enum(["E", "P", "R", "A", "X"]), target: z.string().min(1).max(500), display: z.string().min(1).max(500),
  expand: z.string().min(1).max(500), version: PositiveIntSchema.optional(),
});
export const AssistantChainTextSchema = z.array(z.union([z.string().min(1).max(500), ChainReferenceSchema])).min(1).max(20);
const entries = z.array(AssistantChainTextSchema).min(1).max(20);
const workflow = z.string().min(1).max(80);
const action = AssistantRunActionSchema;
const RunActionFields = { kind: z.literal("action"), run: ChainReferenceSchema.safeExtend({ kind: z.literal("R") }) };
export const AssistantChainOperationSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("lookup"), query: AssistantChainTextSchema }),
  z.strictObject({ kind: z.literal("session"), workflow, entries: entries.max(1) }),
  z.strictObject({ kind: z.literal("start"), workflow, entries: z.union([entries, z.strictObject({ peopleFrom: PositiveIntSchema.max(MAX_STEPS) })]), dryRun: z.boolean() }),
  z.strictObject({ kind: z.literal("rerun"), run: ChainReferenceSchema.safeExtend({ kind: z.literal("R") }), dryRun: z.boolean() }),
  z.discriminatedUnion("action", [
    z.strictObject({ ...RunActionFields, action }),
    z.strictObject({ ...RunActionFields, action: z.literal("answer-save"), checkFrom: PositiveIntSchema.max(MAX_STEPS) }),
  ]),
]);
export type AssistantChainOperation = z.infer<typeof AssistantChainOperationSchema>;
export const assistantChainStepKind = (operation: AssistantChainOperation): "read-only" | "saving" =>
  operation.kind === "lookup" || operation.kind === "session" ? "read-only" : "saving";
const EventSchema = z.discriminatedUnion("phase", [
  z.strictObject({ phase: z.literal("started"), at: IsoInstantSchema.optional() }),
  z.strictObject({ phase: z.literal("stopped"), reason: z.literal("files-changed").optional(), at: IsoInstantSchema.optional() }),
  z.strictObject({ phase: z.literal("failed"), at: IsoInstantSchema.optional() }),
  z.strictObject({ phase: z.literal("unknown"), at: IsoInstantSchema.optional() }),
  z.strictObject({ phase: z.literal("proposal"), at: IsoInstantSchema.optional(), proposalId: z.uuid() }),
  z.strictObject({ phase: z.literal("approved"), at: IsoInstantSchema.optional(), proposalId: z.uuid() }),
  z.strictObject({ phase: z.literal("session"), at: IsoInstantSchema.optional(), sessionClaimId: z.uuid() }),
  z.strictObject({ phase: z.literal("runs"), at: IsoInstantSchema.optional(), runIds: z.array(RunIdSchema).min(1).max(20) }),
  z.strictObject({ phase: z.literal("done"), at: IsoInstantSchema.optional(), people: z.array(ChainReferenceSchema.safeExtend({ kind: z.literal("P") })).max(20).optional() }),
]);
export type AssistantChainEvent = z.input<typeof EventSchema>;
const EventsSchema = z.array(EventSchema).refine(events => events.every(event => event.at !== undefined), "assistant-chain-event-time-missing");
const decode = <T extends z.ZodType>(schema: T) => z.string().transform((raw): unknown => JSON.parse(raw)).pipe(schema);

export const ASSISTANT_CHAIN_STATEMENTS = Object.freeze([
  `CREATE TABLE assistant_chains (
    id TEXT PRIMARY KEY,
    conversation_id TEXT NOT NULL REFERENCES assistant_conversations(id) ON DELETE CASCADE,
    operator_id TEXT NOT NULL CHECK(operator_id='${LOCAL_OPERATOR_ACTOR_ID}'),
    revision INTEGER NOT NULL CHECK(revision>0),
    state TEXT NOT NULL CHECK(state IN (${sqlEnum(ChainStateSchema.options)}))
  ) STRICT`,
  "CREATE INDEX assistant_chains_conversation_idx ON assistant_chains(conversation_id)",
  `CREATE TABLE assistant_chain_steps (
    id TEXT PRIMARY KEY,
    chain_id TEXT NOT NULL REFERENCES assistant_chains(id) ON DELETE CASCADE,
    ordinal INTEGER NOT NULL CHECK(ordinal BETWEEN 1 AND ${String(MAX_STEPS)}),
    kind TEXT NOT NULL CHECK(kind IN (${sqlEnum(StepKindSchema.options)})),
    state TEXT NOT NULL CHECK(state IN (${sqlEnum(StepStateSchema.options)})),
    proposal_id TEXT REFERENCES assistant_proposals(id),
    session_claim_id TEXT REFERENCES assistant_session_claims(action_id),
    failure_reason TEXT,
    UNIQUE(chain_id,ordinal),
    CHECK(proposal_id IS NULL OR session_claim_id IS NULL),
    CHECK((state='failed')=(failure_reason IS NOT NULL)),
    CHECK(failure_reason IS NULL OR length(failure_reason)>0)
  ) STRICT`,
  "CREATE INDEX assistant_chain_steps_proposal_idx ON assistant_chain_steps(proposal_id)",
  "CREATE INDEX assistant_chain_steps_claim_idx ON assistant_chain_steps(session_claim_id)",
  `CREATE TRIGGER assistant_chain_steps_confirmation_immutable
    BEFORE UPDATE OF proposal_id,session_claim_id ON assistant_chain_steps
    WHEN (OLD.proposal_id IS NOT NULL OR OLD.session_claim_id IS NOT NULL)
      AND (OLD.proposal_id IS NOT NEW.proposal_id OR OLD.session_claim_id IS NOT NEW.session_claim_id)
    BEGIN SELECT RAISE(ABORT,'assistant-chain-step-confirmation-immutable'); END`,
]);

export const AssistantChainRowSchema = z.strictObject({
  id: z.uuid(), conversation_id: z.uuid(), operator_id: OperatorIdSchema,
  revision: PositiveIntSchema, state: ChainStateSchema, updated_at: IsoInstantSchema.nullable().optional(),
});

export const AssistantChainStepRowSchema = z.strictObject({
  id: z.uuid(), chain_id: z.uuid(), ordinal: PositiveIntSchema.max(MAX_STEPS),
  kind: StepKindSchema, state: StepStateSchema, proposal_id: z.uuid().nullable(),
  session_claim_id: z.uuid().nullable(), failure_reason: FailureReasonSchema.nullable(),
  operation_json: decode(AssistantChainOperationSchema).nullable().optional(),
  events_json: decode(EventsSchema).optional(),
}).refine(row => (row.proposal_id === null || row.session_claim_id === null)
  && (row.state === "failed") === (row.failure_reason !== null)
  && (row.operation_json == null || assistantChainStepKind(row.operation_json) === row.kind), "assistant-chain-step-invalid");

const CreateChainSchema = z.strictObject({
  id: z.uuid(), conversationId: z.uuid(), operatorId: OperatorIdSchema,
  at: IsoInstantSchema.optional(),
  steps: z.array(z.strictObject({ id: z.uuid(), kind: StepKindSchema, operation: AssistantChainOperationSchema.optional() })).min(1).max(MAX_STEPS),
}).refine(chain => chain.steps.every(({ operation, kind }, index) => operation === undefined ? chain.at === undefined
  : chain.at !== undefined && assistantChainStepKind(operation) === kind
    && (operation.kind !== "start" || Array.isArray(operation.entries)
      || operation.entries.peopleFrom <= index && chain.steps[operation.entries.peopleFrom - 1]?.operation?.kind === "lookup")), "assistant-chain-dependency-invalid");

const ChainProgressSchema = z.strictObject({
  id: z.uuid(), expectedRevision: PositiveIntSchema, state: ChainStateSchema, at: IsoInstantSchema.optional(),
  step: z.strictObject({
    id: z.uuid(), state: StepStateSchema, proposalId: z.uuid().optional(),
    sessionClaimId: z.uuid().optional(), failureReason: FailureReasonSchema.optional(), event: EventSchema.optional(),
  }).optional(),
}).refine(progress => progress.step?.event === undefined || progress.at !== undefined, "assistant-chain-event-time-missing");

export function assertAssistantChainConfirmationOwner(database: DatabaseSync, conversationId: string,
  proposalId: string | null, sessionClaimId: string | null): void {
  const binding = proposalId !== null
    ? database.prepare("SELECT 1 FROM assistant_proposals WHERE id=? AND conversation_id=?").get(proposalId, conversationId)
    : sessionClaimId !== null
      ? database.prepare("SELECT 1 FROM assistant_session_claims WHERE action_id=? AND conversation_id=?").get(sessionClaimId, conversationId)
      : true;
  if (binding === undefined) throw new Error("assistant-chain-step-confirmation-owner-mismatch");
}

export function assertAssistantChainStepOwners(database: DatabaseSync, conversationId: string, step: z.infer<typeof AssistantChainStepRowSchema>): void {
  assertAssistantChainConfirmationOwner(database, conversationId, step.proposal_id, step.session_claim_id);
  let pendingApproval: string | undefined;
  for (const event of step.events_json ?? []) {
    if (event.phase === "proposal") {
      assertAssistantChainConfirmationOwner(database, conversationId, event.proposalId, null);
      pendingApproval = event.proposalId;
    }
    if (event.phase === "approved") {
      if (event.proposalId !== pendingApproval) throw new Error("assistant-chain-approval-proposal-mismatch");
      pendingApproval = undefined;
    }
    if (event.phase === "session") assertAssistantChainConfirmationOwner(database, conversationId, null, event.sessionClaimId);
  }
}

interface Ports {
  database: DatabaseSync;
  profileId(): string;
  read<T>(work: () => T): T;
  mutate<T>(table: "assistant_chains", work: () => Readonly<{ result: T; changes: number }>): T;
}

export function createAssistantChainRepository(ports: Ports) {
  const { database } = ports;
  const readChain = (id: string) => {
    const raw = database.prepare(`SELECT chain.* FROM assistant_chains chain
      JOIN assistant_conversations conversation ON conversation.id=chain.conversation_id
      WHERE chain.id=? AND conversation.profile_id=?`).get(id, ports.profileId());
    if (raw === undefined) return undefined;
    const { conversation_id, operator_id, revision, state, updated_at } = AssistantChainRowSchema.parse(raw);
    const steps = database.prepare("SELECT * FROM assistant_chain_steps WHERE chain_id=? ORDER BY ordinal").all(id).map(rawStep => {
      const step = AssistantChainStepRowSchema.parse(rawStep);
      assertAssistantChainStepOwners(database, conversation_id, step);
      return { id: step.id, ordinal: step.ordinal, kind: step.kind, state: step.state,
        proposalId: step.proposal_id, sessionClaimId: step.session_claim_id, failureReason: step.failure_reason,
        operation: step.operation_json ?? undefined, events: step.events_json ?? [] };
    });
    if (steps.length === 0 || steps.some((step, index) => step.ordinal !== index + 1)) {
      throw new Error("assistant-chain-step-order-invalid");
    }
    if (updated_at != null) CreateChainSchema.parse({ id, conversationId: conversation_id, operatorId: operator_id, at: updated_at,
      steps: steps.map(({ id, kind, operation }) => ({ id, kind, operation })) });
    return { id, conversationId: conversation_id, operatorId: operator_id, revision, state, steps, updatedAt: updated_at ?? undefined };
  };
  const requireChain = (id: string) => {
    const chain = readChain(id);
    if (chain === undefined) throw new Error("assistant-chain-not-owned");
    return chain;
  };

  return Object.freeze({
    create(input: z.input<typeof CreateChainSchema>) {
      const { id, conversationId, operatorId, steps, at } = CreateChainSchema.parse(input);
      return ports.mutate("assistant_chains", () => {
        const owner = database.prepare("SELECT 1 FROM assistant_conversations WHERE id=? AND profile_id=?").get(conversationId, ports.profileId());
        if (owner === undefined) throw new Error("assistant-chain-not-owned");
        database.prepare("INSERT INTO assistant_chains(id,conversation_id,operator_id,revision,state,updated_at) VALUES(?,?,?,1,'running',?)")
          .run(id, conversationId, operatorId, at ?? null);
        const insertStep = database.prepare("INSERT INTO assistant_chain_steps(id,chain_id,ordinal,kind,state,operation_json) VALUES(?,?,?,?,'pending',?)");
        steps.forEach((step, index) => insertStep.run(step.id, id, index + 1, step.kind,
          step.operation === undefined ? null : canonicalJsonStringify(step.operation)));
        return { result: requireChain(id), changes: 1 + steps.length };
      });
    },
    read(id: string) {
      const parsed = z.uuid().parse(id);
      return ports.read(() => readChain(parsed));
    },
    latest(conversationId: string) {
      return ports.read(() => {
        const row = database.prepare(`SELECT id FROM assistant_chains WHERE conversation_id=? AND updated_at IS NOT NULL
          ORDER BY updated_at DESC,rowid DESC LIMIT 1`).get(z.uuid().parse(conversationId));
        return row === undefined ? undefined : readChain(z.strictObject({ id: z.uuid() }).parse(row).id);
      });
    },
    byStep(stepId: string) {
      return ports.read(() => {
        const row = database.prepare("SELECT chain_id FROM assistant_chain_steps WHERE id=?").get(z.uuid().parse(stepId));
        return row === undefined ? undefined : readChain(z.strictObject({ chain_id: z.uuid() }).parse(row).chain_id);
      });
    },
    activity(since: string, now: string) {
      return ports.read(() => database.prepare(`SELECT chain.id,chain.updated_at,chain.state FROM assistant_chains chain
        JOIN assistant_conversations chat ON chat.id=chain.conversation_id WHERE chat.profile_id=? AND chat.expires_at>? AND chain.updated_at>=?`)
        .all(ports.profileId(), IsoInstantSchema.parse(now), IsoInstantSchema.parse(since)).map(raw =>
          z.strictObject({ id: z.uuid(), updated_at: IsoInstantSchema, state: ChainStateSchema }).parse(raw)));
    },
    interrupted() {
      return ports.read(() => database.prepare(`SELECT chain.id FROM assistant_chains chain JOIN assistant_conversations chat
        ON chat.id=chain.conversation_id WHERE chat.profile_id=? AND chain.updated_at IS NOT NULL AND chain.state='running'`)
        .all(ports.profileId()).map(raw => requireChain(z.strictObject({ id: z.uuid() }).parse(raw).id)));
    },
    recordProgress(input: z.input<typeof ChainProgressSchema>) {
      const { id, expectedRevision, state, step, at } = ChainProgressSchema.parse(input);
      return ports.mutate("assistant_chains", () => {
        const prior = requireChain(id);
        if (prior.state === "done" && state !== "done") throw new Error("assistant-chain-already-done");
        const advanced = database.prepare("UPDATE assistant_chains SET state=?,revision=revision+1,updated_at=coalesce(?,updated_at) WHERE id=? AND revision=?")
          .run(state, at ?? null, id, expectedRevision);
        if (advanced.changes !== 1) throw new Error("assistant-chain-revision-conflict");
        if (step !== undefined) {
          const current = prior.steps.find(candidate => candidate.id === step.id);
          if (current === undefined) throw new Error("assistant-chain-step-not-owned");
          if (current.state === "done" && step.state !== "done" || current.events.at(-1)?.phase === "unknown")
            throw new Error("assistant-chain-step-final");
          if ((current.proposalId !== null || current.sessionClaimId !== null)
            && ((step.proposalId !== undefined && step.proposalId !== current.proposalId)
              || (step.sessionClaimId !== undefined && step.sessionClaimId !== current.sessionClaimId))) {
            throw new Error("assistant-chain-step-confirmation-immutable");
          }
          const proposalId = step.proposalId ?? current.proposalId;
          const sessionClaimId = step.sessionClaimId ?? current.sessionClaimId;
          assertAssistantChainConfirmationOwner(database, prior.conversationId, proposalId, sessionClaimId);
          const events = step.event === undefined ? current.events : [...current.events, { ...step.event, at: IsoInstantSchema.parse(at) }];
          database.prepare("UPDATE assistant_chain_steps SET state=?,proposal_id=?,session_claim_id=?,failure_reason=?,events_json=? WHERE chain_id=? AND id=?")
            .run(step.state, proposalId, sessionClaimId, step.failureReason ?? null, canonicalJsonStringify(events), id, step.id);
        }
        return { result: requireChain(id), changes: step === undefined ? 1 : 2 };
      });
    },
  });
}
export type AssistantChainRepository = ReturnType<typeof createAssistantChainRepository>;
export type AssistantChain = NonNullable<ReturnType<AssistantChainRepository["read"]>>;
