import { unusedWorkerPool } from "./unused-worker-pool.js";
import { createCommandKernel } from "../../../../src/backend/runs/commands/command-kernel.js";
import { createSettingsApplicationExecutor } from "../../../../src/backend/runs/commands/settings-service.js";
import { resolveConfigWithProvenance } from "../../../../src/backend/app/config/resolve.js";
import { ASSISTANT_DEFAULT_MODEL, ASSISTANT_DEFAULT_EFFORT, AssistantProposalSnapshotSchema, assistantProposalDigest, type AssistantAcceptedTurn } from "../../../../src/models/dashboard/assistant.js";
import { NO_INTAKE_PROJECTIONS, UNWIRED_INTAKE_PARSER } from "../../fixtures/intake-kernel-seams.js";
import { boundProfileAdmission, boundProfileCredentials } from "../admission-fixture.js";
import { testRunService } from "../../fixtures/run-lifecycle-fixtures.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { HASH_A, NOW } from "../../fixtures/phase1c-contract-fixtures.js";
import { QUEUED_RUN, RUN_ID } from "../../fixtures/phase1f-run-fixtures.js";
import type { AuthorityDatabase } from "../synthetic-storage-admission.js";

import type { AccountingWorld } from "./authority-accounting-mutations.js";
import type { MutationCase } from "./authority-accounting-world.js";
const ASSISTANT_CHAT_ID = "6f9c3b1e-2a4d-4c8e-9b7a-1d2e3f4a5b6c";

function assistant(db: AuthorityDatabase, { databasePaths, CLOCK }: AccountingWorld) {
  const path = databasePaths.get(db); assert.ok(path);
  const admission = boundProfileAdmission(path), profileId = admission.profileBinding.profileId;
  const settings = createSettingsApplicationExecutor(value => resolveConfigWithProvenance(value, { primaryDisplay: null }, CLOCK,
    { stateRoot: admission.stateRoot, artifactRoot: admission.artifactRoot }), boundProfileCredentials(admission));
  const unavailable = (): never => { throw new Error("unrequested accounting fixture effect"); };
  const runtime = db.authority.runtimeConfig.get(); assert.ok(runtime);
  const dependencies = { authority: db, clock: CLOCK, ids: { uuid: randomUUID }, settings, authorityProfileId: profileId };
  const kernel = createCommandKernel({ ...dependencies, lifecycle: testRunService(db, CLOCK), appVersion: "0.1.0",
    configIdentity: { configSnapshotId: runtime.configSnapshotId, configFingerprint: runtime.configFingerprint },
    descriptors: { resolve: () => undefined }, intakeParser: UNWIRED_INTAKE_PARSER, intakeProjections: NO_INTAKE_PROJECTIONS,
    writeResolution: { recheck: unavailable, resolveAbsent: unavailable },
    workerRuntime: { pool: unusedWorkerPool(unavailable) },
    prepareAssistantModelPreference: async () => () => true });
  return { profileId, kernel };
}

function phaseOne(db: AuthorityDatabase) {
  db.bindAssistantEpoch(() => 1);
  const history = db.authority.assistantHistory, proposals = db.authority.assistantProposals, conversationId = randomUUID();
  assert.equal(history.apply({ operation: "create", conversationId, title: "Proposal accounting" }, NOW).state, "saved");
  const accept = (text: string, proposalAnswer: AssistantAcceptedTurn["proposalAnswer"] = null) => {
    const chat = history.conversation(conversationId, NOW); assert.ok(chat);
    const turn = history.accept({ conversationId, expectedRevision: chat.revision, messageId: randomUUID(), text, modelText: text,
      subjectRef: null, attachments: [], proposalAnswer, now: NOW });
    if (turn.state !== "accepted") assert.fail("accounting turn was not accepted");
    return turn;
  };
  const source = accept("Start Person Lookup"), renderedMessageId = randomUUID(), rowId = randomUUID();
  assert.ok(history.settle(source, { delivery: "answered", usage: { state: "measured", callCount: 1, inputTokens: 1, outputTokens: 1, totalTokens: 2 },
    reply: { id: renderedMessageId, kind: "answer", parts: [{ kind: "text", runs: [{ kind: "plain", text: "Ready to start" }] }], modelText: "Ready to start" } }, NOW));
  const draft = { id: randomUUID(), profileId: source.acceptedTurn.profileId, conversationId, renderedMessageId, revision: 1,
    sourceMessageId: source.acceptedTurn.messageId, label: "Start Person Lookup", dryRun: true, createdAt: NOW,
    options: { browserMode: "headless", captureBrowserScreenshots: true, priority: "interactive" } as const,
    rows: [{ id: rowId, ordinal: 1, title: "Synthetic row", display: { kind: "request" } as const,
      operation: { kind: "workflow-start", workflowId: "person-lookup", submission: {}, reviewed: HASH_A } as const }] };
  const shown = AssistantProposalSnapshotSchema.parse({ ...draft, renderedDigest: assistantProposalDigest(draft) });
  const binding = { proposalId: shown.id, proposalRevision: shown.revision, renderedMessageId, renderedDigest: shown.renderedDigest };
  return { proposals, shown, rowId, accept, answer: () => {
    proposals.issue(shown);
    const yes = accept("yes", binding);
    assert.equal(proposals.claimAnswer({ ...binding, attempt: yes, now: NOW }), true);
    return yes;
  } };
}
export function assistantCases(world: AccountingWorld): MutationCase[] {
  const phaseOnes = new WeakMap<AuthorityDatabase, ReturnType<typeof phaseOne>>();
  const sessionTurns = new WeakMap<AuthorityDatabase, ReturnType<ReturnType<typeof phaseOne>["accept"]>>();
  const preparedPhaseOne = (db: AuthorityDatabase) => { const prepared = phaseOnes.get(db); assert.ok(prepared); return prepared; };
  return [
    { table: "assistant_proposals", prepare: db => { phaseOnes.set(db, phaseOne(db)); }, mutate: db => {
      const { proposals, shown } = preparedPhaseOne(db);
      assert.deepEqual(proposals.issue(shown).lifecycle, { state: "open" });
    } },
    { table: "assistant_proposal_rows", prepare: db => { const prepared = phaseOne(db); prepared.answer(); phaseOnes.set(db, prepared); }, mutate: db => {
      const { proposals, shown, rowId } = preparedPhaseOne(db);
      assert.equal(proposals.claimRow(shown.id, rowId, randomUUID()), true);
    } },
    { table: "assistant_session_claims", prepare: db => { const prepared = phaseOne(db); sessionTurns.set(db, prepared.accept("Look up 10800000")); phaseOnes.set(db, prepared); }, mutate: db => {
      const { proposals } = preparedPhaseOne(db), turn = sessionTurns.get(db); assert.ok(turn);
      assert.equal(proposals.sessions.claim({ actionId: randomUUID(), approvalMode: "ask", dryRun: false, contractFingerprint: HASH_A,
        requestDigest: HASH_A, claimedAt: NOW, acceptedTurn: turn.acceptedTurn,
        command: { commandId: randomUUID(), requestedAt: NOW, requestedBy: "local-operator", source: "assistant", family: "start", type: "start-run",
          target: { workflowId: "person-lookup", startPlanId: randomUUID(), expectedVersion: 1 },
          payload: { descriptorFingerprint: HASH_A, configFingerprint: HASH_A, ingressSchemaHash: HASH_A, canonicalInputSchemaHash: HASH_A, inputFingerprint: HASH_A } } }), true);
    } },
    { table: "assistant_model_preference", mutate: async db => {
      const { kernel, profileId } = assistant(db, world);
      assert.equal((await kernel.executeAssistantModelPreference({ family: "assistant-model-preference", type: "set-assistant-model-preference",
        commandId: randomUUID(), requestedAt: NOW, requestedBy: "local-operator", source: "dashboard", target: { profileId, epoch: 0, expectedRevision: 0 },
        payload: { slug: ASSISTANT_DEFAULT_MODEL, effort: ASSISTANT_DEFAULT_EFFORT } })).state, "applied");
    } },
    { table: "assistant_conversations", mutate: db => {
      assert.equal(db.authority.assistantHistory.apply({ operation: "create", conversationId: ASSISTANT_CHAT_ID, title: "Chat" }, NOW).state, "saved");
    } },
    { table: "assistant_messages", prepare: db => { db.authority.assistantHistory.apply({ operation: "create", conversationId: ASSISTANT_CHAT_ID, title: "Chat" }, NOW); }, mutate: db => {
      assert.equal(db.authority.assistantHistory.apply({ operation: "local", conversationId: ASSISTANT_CHAT_ID, expectedRevision: 1, messageId: randomUUID(), text: "Assistant verification completed." }, NOW).state, "saved");
    } },
    { table: "assistant_run_watches", prepare: db => {
      assert.equal(db.authority.assistantHistory.apply({ operation: "create", conversationId: ASSISTANT_CHAT_ID, title: "Chat" }, NOW).state, "saved");
      assert.equal(db.authority.runs.enqueue(QUEUED_RUN).state, "inserted");
    }, mutate: db => {
      db.authority.assistantRunWatches.change({ conversationId: ASSISTANT_CHAT_ID, scope: { kind: "run", id: RUN_ID },
        at: NOW, action: "add", members: [{ runId: RUN_ID, version: QUEUED_RUN.version, park: null }] });
    } },
    { table: "assistant_attachments", prepare: db => {
      assert.equal(db.authority.assistantHistory.apply({ operation: "create", conversationId: ASSISTANT_CHAT_ID, title: "Attachment accounting" }, NOW).state, "saved");
    }, mutate: db => {
      db.authority.assistantHistory.stage({ id: randomUUID(), conversationId: ASSISTANT_CHAT_ID, mediaType: "text/plain", name: "accounting.txt",
        bytes: new TextEncoder().encode("Synthetic attachment accounting"), now: NOW });
    } },
  ];
}
