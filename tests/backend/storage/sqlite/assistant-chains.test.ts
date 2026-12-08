import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { z } from "zod";
import { ASSISTANT_CHAIN_EXECUTION_MIGRATION, ASSISTANT_CHAIN_STATEMENTS, createAssistantChainRepository } from "../../../../src/backend/storage/sqlite/assistant-chains.js";
import { expectedNativeSchema } from "../../../../src/backend/storage/sqlite/authority-inspection.js";
import { LOCAL_OPERATOR_ACTOR_ID } from "../../../../src/rules/identity/ids.js";

it.each([
  ["assistant_chains", "CHECK(state IN ('running','waiting-for-yes','stopped','failed','done'))"],
  ["assistant_chain_steps", "CHECK(state IN ('pending','running','waiting-for-yes','stopped','failed','done'))"],
])("preserves the schema-59 state constraint for %s", (name, constraint) => {
  const schema = z.array(z.strictObject({
    type: z.string(),
    name: z.string(),
    table: z.string(),
    sql: z.string(),
  })).parse(JSON.parse(expectedNativeSchema(59, false)));
  expect(schema.find(entry => entry.type === "table" && entry.name === name)?.sql).toContain(constraint);
});

it("persists ordered chain steps and the exact confirmation binding across progress writes", () => {
  using database = new DatabaseSync(":memory:");
  database.exec(`
    CREATE TABLE assistant_conversations (id TEXT PRIMARY KEY, profile_id TEXT NOT NULL) STRICT;
    CREATE TABLE assistant_proposals (id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL REFERENCES assistant_conversations(id) ON DELETE CASCADE) STRICT;
    CREATE TABLE assistant_session_claims (action_id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL REFERENCES assistant_conversations(id) ON DELETE CASCADE) STRICT;
  `);
  for (const statement of ASSISTANT_CHAIN_STATEMENTS) database.exec(statement);
  for (const statement of ASSISTANT_CHAIN_EXECUTION_MIGRATION.statements) database.exec(statement);
  const profileId = randomUUID(), conversationId = randomUUID(), otherConversationId = randomUUID();
  const proposalId = randomUUID(), replacementProposalId = randomUUID(), otherProposalId = randomUUID();
  const sessionClaimId = randomUUID(), replacementClaimId = randomUUID();
  const insertConversation = database.prepare("INSERT INTO assistant_conversations VALUES (?,?)");
  insertConversation.run(conversationId, profileId);
  insertConversation.run(otherConversationId, profileId);
  const insertProposal = database.prepare("INSERT INTO assistant_proposals VALUES (?,?)");
  insertProposal.run(proposalId, conversationId);
  insertProposal.run(replacementProposalId, conversationId);
  insertProposal.run(otherProposalId, otherConversationId);
  const insertClaim = database.prepare("INSERT INTO assistant_session_claims VALUES (?,?)");
  insertClaim.run(sessionClaimId, conversationId);
  insertClaim.run(replacementClaimId, conversationId);

  const ports = {
    database,
    profileId: () => profileId,
    read: <T>(work: () => T) => work(),
    mutate: <T>(_table: "assistant_chains", work: () => Readonly<{ result: T; changes: number }>) => {
      database.exec("BEGIN IMMEDIATE");
      try {
        const { result } = work();
        database.exec("COMMIT");
        return result;
      } catch (error) {
        database.exec("ROLLBACK");
        throw error;
      }
    },
  };
  const repository = createAssistantChainRepository(ports);
  const id = randomUUID(), readId = randomUUID(), saveId = randomUUID();
  const create = { id, conversationId, operatorId: LOCAL_OPERATOR_ACTOR_ID } as const;
  const readStep = { id: readId, kind: "read-only" } as const;
  const saveStep = { id: saveId, kind: "saving" } as const;
  const six = Array.from({ length: 6 }, () => ({ id: randomUUID(), kind: "read-only" as const }));
  assert.throws(() => repository.create({ ...create, steps: six }));
  assert.throws(() => repository.create({ ...create, steps: [readStep, readStep] }));
  assert.equal(repository.read(id), undefined);

  const created = repository.create({ ...create, steps: [readStep, saveStep] });
  assert.equal(created.state, "running");
  assert.deepEqual(created.steps.map(({ id, ordinal, kind, state }) => ({ id, ordinal, kind, state })), [
    { ...readStep, ordinal: 1, state: "pending" }, { ...saveStep, ordinal: 2, state: "pending" },
  ]);
  repository.recordProgress({ id, expectedRevision: 1, state: "running",
    step: { id: readId, state: "done", sessionClaimId } });
  const waiting = { id, expectedRevision: 2, state: "waiting-for-yes" } as const;
  assert.throws(() => repository.recordProgress({ ...waiting,
    step: { id: saveId, state: "waiting-for-yes", proposalId: otherProposalId } }), /assistant-chain-step-confirmation-owner-mismatch/u);
  repository.recordProgress({ ...waiting, step: { id: saveId, state: "waiting-for-yes", proposalId } });
  const writeBinding = database.prepare("UPDATE assistant_chain_steps SET proposal_id=?,session_claim_id=? WHERE id=?");
  const immutable = /assistant-chain-step-confirmation-immutable/u;
  assert.throws(() => writeBinding.run(null, null, saveId), immutable);
  assert.throws(() => writeBinding.run(replacementProposalId, null, saveId), immutable);
  assert.throws(() => writeBinding.run(null, sessionClaimId, saveId), immutable);
  assert.throws(() => writeBinding.run(null, null, readId), immutable);
  assert.throws(() => writeBinding.run(null, replacementClaimId, readId), immutable);
  assert.throws(() => writeBinding.run(proposalId, null, readId), immutable);
  assert.throws(() => repository.recordProgress({ id, expectedRevision: 2, state: "stopped" }), /assistant-chain-revision-conflict/u);
  assert.throws(() => repository.recordProgress({ id, expectedRevision: 3, state: "running",
    step: { id: saveId, state: "running", sessionClaimId } }), immutable);
  const failed = repository.recordProgress({ id, expectedRevision: 3, state: "failed",
    step: { id: saveId, state: "failed", failureReason: "synthetic refusal" } });

  const reopened = createAssistantChainRepository(ports).read(id);
  assert.deepEqual(reopened, failed);
  assert.deepEqual(failed, { ...created, revision: 4, state: "failed", steps: [
    { ...created.steps[0], state: "done", sessionClaimId },
    { ...created.steps[1], state: "failed", proposalId, failureReason: "synthetic refusal" },
  ] });
  const executionId = randomUUID(), lookupId = randomUUID(), startId = randomUUID(), now = "2026-11-29T00:00:00.000Z";
  const lookup = { kind: "lookup" as const, query: ["Synthetic person"] };
  const start = { kind: "start", workflow: "synthetic-workflow", entries: { peopleFrom: 1 }, dryRun: true } as const;
  const plan = repository.create({ ...create, id: executionId, at: now, steps: [
    { id: lookupId, kind: "read-only", operation: lookup }, { id: startId, kind: "saving", operation: start },
  ] });
  const running = repository.recordProgress({ id: executionId, expectedRevision: plan.revision, at: now, state: "running",
    step: { id: lookupId, state: "running", event: { phase: "started" } } });
  repository.recordProgress({ id: executionId, expectedRevision: running.revision, at: now, state: "stopped",
    step: { id: lookupId, state: "stopped", event: { phase: "stopped" } } });
  const recovered = createAssistantChainRepository(ports);
  assert.deepEqual(recovered.byStep(startId)?.steps[1]?.operation, start);
  assert.deepEqual(recovered.latest(conversationId)?.steps[0]?.events, [
    { phase: "started", at: now }, { phase: "stopped", at: now },
  ]);
  assert.throws(() => database.prepare("UPDATE assistant_chain_steps SET events_json='[]' WHERE id=?").run(lookupId),
    /assistant-chain-events-immutable/u);
  database.prepare("DELETE FROM assistant_conversations WHERE id=?").run(conversationId);
  assert.equal(repository.read(id), undefined);
  assert.equal(database.prepare("SELECT count(*) AS count FROM assistant_chain_steps").get()?.count, 0);
});
