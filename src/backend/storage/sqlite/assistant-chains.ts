import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { LOCAL_OPERATOR_ACTOR_ID, PositiveIntSchema } from "../../../rules/identity/ids.js";

export const ASSISTANT_CHAIN_SCHEMA_VERSION = 50;
const MAX_STEPS = 5;
const ChainStateSchema = z.enum(["running", "waiting-for-yes", "stopped", "failed", "done"]);
const StepKindSchema = z.enum(["read-only", "saving"]);
const StepStateSchema = z.enum(["pending", ...ChainStateSchema.options]);
const OperatorIdSchema = z.literal(LOCAL_OPERATOR_ACTOR_ID);
const FailureReasonSchema = z.string().min(1);
const sqlEnum = (values: readonly string[]) => values.map(value => `'${value}'`).join(",");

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
  revision: PositiveIntSchema, state: ChainStateSchema,
});

export const AssistantChainStepRowSchema = z.strictObject({
  id: z.uuid(), chain_id: z.uuid(), ordinal: PositiveIntSchema.max(MAX_STEPS),
  kind: StepKindSchema, state: StepStateSchema, proposal_id: z.uuid().nullable(),
  session_claim_id: z.uuid().nullable(), failure_reason: FailureReasonSchema.nullable(),
}).refine(row => (row.proposal_id === null || row.session_claim_id === null)
  && (row.state === "failed") === (row.failure_reason !== null), "assistant-chain-step-invalid");

const CreateChainSchema = z.strictObject({
  id: z.uuid(), conversationId: z.uuid(), operatorId: OperatorIdSchema,
  steps: z.array(z.strictObject({ id: z.uuid(), kind: StepKindSchema })).min(1).max(MAX_STEPS),
});

const ChainProgressSchema = z.strictObject({
  id: z.uuid(), expectedRevision: PositiveIntSchema, state: ChainStateSchema,
  step: z.strictObject({
    id: z.uuid(), state: StepStateSchema, proposalId: z.uuid().optional(),
    sessionClaimId: z.uuid().optional(), failureReason: FailureReasonSchema.optional(),
  }).optional(),
});

export function assertAssistantChainConfirmationOwner(database: DatabaseSync, conversationId: string,
  proposalId: string | null, sessionClaimId: string | null): void {
  const binding = proposalId !== null
    ? database.prepare("SELECT 1 FROM assistant_proposals WHERE id=? AND conversation_id=?").get(proposalId, conversationId)
    : sessionClaimId !== null
      ? database.prepare("SELECT 1 FROM assistant_session_claims WHERE action_id=? AND conversation_id=?").get(sessionClaimId, conversationId)
      : true;
  if (binding === undefined) throw new Error("assistant-chain-step-confirmation-owner-mismatch");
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
    const { conversation_id, operator_id, revision, state } = AssistantChainRowSchema.parse(raw);
    const steps = database.prepare("SELECT * FROM assistant_chain_steps WHERE chain_id=? ORDER BY ordinal").all(id).map(rawStep => {
      const step = AssistantChainStepRowSchema.parse(rawStep);
      assertAssistantChainConfirmationOwner(database, conversation_id, step.proposal_id, step.session_claim_id);
      return { id: step.id, ordinal: step.ordinal, kind: step.kind, state: step.state,
        proposalId: step.proposal_id, sessionClaimId: step.session_claim_id, failureReason: step.failure_reason };
    });
    if (steps.length === 0 || steps.some((step, index) => step.ordinal !== index + 1)) {
      throw new Error("assistant-chain-step-order-invalid");
    }
    return { id, conversationId: conversation_id, operatorId: operator_id, revision, state, steps };
  };
  const requireChain = (id: string) => {
    const chain = readChain(id);
    if (chain === undefined) throw new Error("assistant-chain-not-owned");
    return chain;
  };

  return Object.freeze({
    create(input: z.input<typeof CreateChainSchema>) {
      const { id, conversationId, operatorId, steps } = CreateChainSchema.parse(input);
      return ports.mutate("assistant_chains", () => {
        const owner = database.prepare("SELECT 1 FROM assistant_conversations WHERE id=? AND profile_id=?").get(conversationId, ports.profileId());
        if (owner === undefined) throw new Error("assistant-chain-not-owned");
        database.prepare("INSERT INTO assistant_chains(id,conversation_id,operator_id,revision,state) VALUES(?,?,?,1,'running')")
          .run(id, conversationId, operatorId);
        const insertStep = database.prepare("INSERT INTO assistant_chain_steps(id,chain_id,ordinal,kind,state) VALUES(?,?,?,?,'pending')");
        steps.forEach((step, index) => insertStep.run(step.id, id, index + 1, step.kind));
        return { result: requireChain(id), changes: 1 + steps.length };
      });
    },
    read(id: string) {
      const parsed = z.uuid().parse(id);
      return ports.read(() => readChain(parsed));
    },
    recordProgress(input: z.input<typeof ChainProgressSchema>) {
      const { id, expectedRevision, state, step } = ChainProgressSchema.parse(input);
      return ports.mutate("assistant_chains", () => {
        const prior = requireChain(id);
        const advanced = database.prepare("UPDATE assistant_chains SET state=?,revision=revision+1 WHERE id=? AND revision=?")
          .run(state, id, expectedRevision);
        if (advanced.changes !== 1) throw new Error("assistant-chain-revision-conflict");
        if (step !== undefined) {
          const current = prior.steps.find(candidate => candidate.id === step.id);
          if (current === undefined) throw new Error("assistant-chain-step-not-owned");
          if ((current.proposalId !== null || current.sessionClaimId !== null)
            && ((step.proposalId !== undefined && step.proposalId !== current.proposalId)
              || (step.sessionClaimId !== undefined && step.sessionClaimId !== current.sessionClaimId))) {
            throw new Error("assistant-chain-step-confirmation-immutable");
          }
          const proposalId = step.proposalId ?? current.proposalId;
          const sessionClaimId = step.sessionClaimId ?? current.sessionClaimId;
          assertAssistantChainConfirmationOwner(database, prior.conversationId, proposalId, sessionClaimId);
          database.prepare("UPDATE assistant_chain_steps SET state=?,proposal_id=?,session_claim_id=?,failure_reason=? WHERE chain_id=? AND id=?")
            .run(step.state, proposalId, sessionClaimId, step.failureReason ?? null, id, step.id);
        }
        return { result: requireChain(id), changes: step === undefined ? 1 : 2 };
      });
    },
  });
}
