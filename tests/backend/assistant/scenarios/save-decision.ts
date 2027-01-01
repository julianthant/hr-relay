import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { createAssistantM1Service } from "../../../../src/backend/assistant/service.js";
import { assistantChainPlugin, createAssistantChains } from "../../../../src/backend/assistant/chains.js";
import { referenceSchema, type AssistantReadTool } from "../../../../src/backend/assistant/plugins/plugin.js";
import { compareSaveDecision, type BoundSaveDecision } from "../../../../src/backend/assistant/save-decision-evidence.js";
import { assistantWorkflowFacts } from "../../../../src/backend/assistant/plugins/workflows/facts.js";
import { DESCRIPTORS } from "../../../../src/backend/app/registries/workflow-registry.js";
import { ASSISTANT_CHAIN_EXECUTION_MIGRATION, ASSISTANT_CHAIN_STATEMENTS, createAssistantChainRepository } from "../../../../src/backend/storage/sqlite/assistant-chains.js";
import { RunRecordSchema } from "../../../../src/models/run/record.js";
import { RunResultRecordSchema, deriveRunResultDigest, deriveTerminalDependencyDigest } from "../../../../src/models/run/result.js";
import { deriveSchemaHash } from "../../../../src/models/validation/schema-bound-value.js";
import { UcpathCheckInput, UcpathCheckResult, ucpathCheckTransactionExample } from "../../../../src/models/workflows/ucpath-check/input.js";
import { CommandRequestSchema } from "../../../../src/rules/commands/commands.js";
import { FingerprintSchema } from "../../../../src/rules/identity/ids.js";
import { assertScenarioBudget } from "../../../support/helpers/assistant-scenario.js";
import { assistantM1HistoryFixture } from "../../../support/helpers/assistant-m1-history-fixture.js";
import { typedProposalFixture } from "../../../support/helpers/assistant-typed-proposals.js";
import { chatGptFixture } from "../../../support/helpers/chatgpt-account-fixtures.js";
import { completedResponseStream } from "../../../support/helpers/chatgpt-response-stream.js";

const hash = FingerprintSchema.parse("a".repeat(64));
const model = "gpt-6.1-sol";
const identity = { id: "ucpath-check", version: 2 };
const expectedInput = UcpathCheckInput.parse(ucpathCheckTransactionExample);

function checkedRun(row: z.output<typeof RunRecordSchema>, at: string, outcome: typeof saveDecisionScenarios[number]) {
  const input = outcome === "conflicting-proof" ? { ...expectedInput, transactionNumber: "T7654321" }
    : outcome === "wrong-person" ? { ...expectedInput, emplId: String(Number(expectedInput.emplId) + 1) } : expectedInput;
  const savedDate = "10/12/26 9:12:34.123456AM";
  const result = { schemaHash: deriveSchemaHash(UcpathCheckResult, "output"), value: UcpathCheckResult.parse(
    outcome === "no-proof" ? { state: "transaction-not-found" }
      : outcome === "Error" || outcome === "Pushed Back" ? { state: "not-saved", status: outcome, savedDate }
        : { state: "saved", status: "Pending", savedDate },
  ) };
  const envelope = { ...row.envelope, workflow: identity.id, descriptorVersion: identity.version, enqueuedAt: at };
  const proof = RunResultRecordSchema.parse({ runId: envelope.runId, workflowId: envelope.workflow, attempt: envelope.attempt,
    descriptorVersion: envelope.descriptorVersion, contractFingerprint: envelope.contractFingerprint, configFingerprint: envelope.configFingerprint,
    configSnapshotId: envelope.configSnapshotId, resultSchemaHash: result.schemaHash, result, resultDigest: deriveRunResultDigest(result),
    dependencies: [], dependencyDigest: deriveTerminalDependencyDigest([]), createdAt: at });
  const failureId = randomUUID();
  const failed = outcome === "failed-check";
  const run = RunRecordSchema.parse({ ...row, envelope, createdAt: at, updatedAt: at, version: 2, claimGeneration: 1,
    lifecycle: { state: "terminal", endedAt: at, ...(failed ? { outcome: "failed", failureId } : { outcome: "done" }) },
    completion: { schemaVersion: 1, expectedVersion: 1, claim: { workerId: "scenario-worker", claimGeneration: 1 }, authorizedAt: at,
      ...(failed ? { kind: "failed", failureId } : { kind: "done", resultDigest: proof.resultDigest }) },
    input: { ...row.input, parsed: { ...row.input.parsed, schemaHash: deriveSchemaHash(UcpathCheckInput, "output"), value: input } } });
  return { run, proof };
}

export const saveDecisionScenarios = ["proposal", "no-proof", "conflicting-proof", "Error", "Pushed Back", "unbound", "wrong-person", "failed-check",
  "changed", "model-bypass", "approve", "chain"] as const;

type Scenario = typeof saveDecisionScenarios[number];
type Account = Awaited<ReturnType<typeof chatGptFixture>>;
type Storage = ReturnType<typeof assistantM1HistoryFixture>;

function decisionFixture(storage: Storage, at: string, scenario: Scenario) {
  const fixture = typedProposalFixture(storage, at), conversationId = storage.create();
  const writeIntentId = randomUUID(), writeAttemptId = randomUUID();
  const parked = fixture.separation("4502", { state: "parked-write", writeIntentId, intentGeneration: 1, parkedAt: at,
    code: "unknown", message: "Save outcome unknown" });
  const checked = checkedRun(fixture.run(false), at, scenario);
  const candidate = CommandRequestSchema.parse({ commandId: randomUUID(), requestedAt: at, requestedBy: "local-operator",
    source: "run-detail", family: "run", type: "recheck-write",
    target: { runId: parked.envelope.runId, expectedVersion: parked.version, writeIntentId, intentGeneration: 1, writeAttemptId, bindingProofDigest: hash },
    payload: { occurrenceKeyDigest: hash } });
  assert.ok(candidate.type === "recheck-write");
  const binding: BoundSaveDecision = { target: candidate.target, occurrenceKeyDigest: hash,
    input: { emplId: expectedInput.emplId, transactionNumber: ucpathCheckTransactionExample.transactionNumber }, retainedBinding: hash, parkedAt: at };
  let changed = false;
  Object.assign(fixture.ports, { saveDecision: (runId: string, checkId: string) => {
    assert.equal(runId, parked.envelope.runId);
    assert.equal(checkId, checked.run.envelope.runId);
    if (scenario === "unbound") return { state: "unbound" };
    return compareSaveDecision(changed ? { ...binding, retainedBinding: "b".repeat(64) } : binding, checked.run,
      { runResults: { get: () => checked.proof, getSettlement: () => undefined, getInitialSettlement: () => undefined, refreshedSettlementVersion: () => undefined } }, identity);
  } });
  const selected: AssistantReadTool = { kind: "read", tier: "read", name: "read_fixture_runs",
    description: "Read the synthetic waiting run and check run.", parameters: z.strictObject({ scope: z.literal("waiting") }),
    output: z.strictObject({ run: referenceSchema("R"), check: referenceSchema("R") }), privacy: [],
    async invoke(_input, { references }) {
      return { run: references.issue("R", parked.envelope.runId, "Waiting separation", { expand: parked.envelope.runId, version: parked.version }),
        check: references.issue("R", checked.run.envelope.runId, "Check in UCPath", { expand: checked.run.envelope.runId }) };
    } };
  const plugins = [{ domain: "fixture", tools: [selected] }, fixture.owner.plugin, ...(scenario === "chain" ? [assistantChainPlugin()] : [])];
  return { fixture, conversationId, candidate, checked, plugins, changeBinding() { changed = true; } };
}

function decisionService(account: Account, storage: Storage, scenario: Scenario, setup: ReturnType<typeof decisionFixture>) {
  const { fixture, checked, plugins, conversationId } = setup;
  let chains: ReturnType<typeof createAssistantChains> | undefined;
  let sessions = 0;
  if (scenario === "chain") {
    for (const statement of [...ASSISTANT_CHAIN_STATEMENTS, ...ASSISTANT_CHAIN_EXECUTION_MIGRATION.statements]) storage.database.exec(statement);
    const store = createAssistantChainRepository({ database: storage.database, profileId: storage.profileId,
      read: work => work(), mutate: (_table, work) => storage.outer(() => work().result) });
    const proposals = storage.proposals();
    Object.assign(fixture.ports, { chainStore: store, chainAnswerTurn: proposals.answerTurn, chainHistory: storage.history });
    chains = createAssistantChains({ store, proposals: fixture.owner, readClaim: id => proposals.sessions.byAction(id),
      runs: { read: id => id === checked.run.envelope.runId ? { state: "present", disposition: "live", run: checked.run } : fixture.ports.runs.read(id) },
      session: { async start(_turn, request) { assert.equal(request.workflowId, identity.id); sessions++; return [checked.run]; } },
      atomic: storage.outer, clock: account.clock, plugins: () => plugins, attachment: () => undefined, label: id => id });
  }
  const service = createAssistantM1Service({ account: account.service, clock: account.clock, actorId: "local-operator",
    selectedModel: () => ({ preference: { slug: model, effort: "medium" }, assertCurrent() {} }),
    owner: () => ({ profileId: storage.profileId(), epoch: storage.epoch() }), history: () => storage.history, atomic: storage.outer,
    proposals: fixture.owner, chains, tools: () => ({ plugins, bindings: () => [] }),
    facts: () => assistantWorkflowFacts(DESCRIPTORS.filter(descriptor => descriptor.id === identity.id)), runReferenceLabel: () => "Run",
    debugEvents: { emit() {} } });
  const request = (message: string) => ({ conversationId, messageId: randomUUID(), message, expectedRevision: storage.revision(conversationId) });
  const send = (message: ReturnType<typeof request>) => service.respond(message, new AbortController().signal);
  const marks = async () => (await service.conversation(conversationId))?.proposals?.map(({ from, state }) => ({ from, state }));
  return { chains, sessions: () => sessions, request, send, marks };
}

function scriptDecision(account: Account, scenario: Scenario) {
  const call = (name: string, args: object) => ({ type: "function_call", namespace: "relay", name, call_id: randomUUID(),
    arguments: JSON.stringify(args), status: "completed" });
  const operation = scenario === "chain" ? call("propose_chain", { steps: [
    { kind: "session", workflow: identity.id, entry: "Check the bound transaction" },
    { kind: "action", run: "[[R1.g1]]", action: "answer-save", checkFrom: 1 },
  ] }) : call("propose_run_action", { run: "[[R1.g1]]", action: "answer-save", check: "[[R2.g1]]" });
  const script: unknown[] = [call("read_fixture_runs", { scope: "waiting" }), scenario === "model-bypass" ? call("recheck_write", {}) : operation];
  const requests: string[] = [];
  account.setResponse(init => {
    assert.ok(typeof init.body === "string");
    requests.push(init.body);
    const next = script.shift();
    assert.ok(next, "Unexpected inference call");
    return new Response(completedResponseStream([next], model, randomUUID(), { input_tokens: 4, output_tokens: 2, total_tokens: 6 }),
      { headers: { "content-type": "text/event-stream" } });
  });
  return { requests, script };
}

function prepareDecision(account: Account, storage: Storage, scenario: Scenario, at: string) {
  const setup = decisionFixture(storage, at, scenario);
  return { ...setup, ...decisionService(account, storage, scenario, setup), ...scriptDecision(account, scenario), scenario };
}

type Decision = ReturnType<typeof prepareDecision>;

function prepareAnswer(decision: Decision) {
  const { scenario, request, script } = decision;
  const approve = scenario === "approve";
  const answerRequest = request(approve ? "approve" : "yes");
  if (scenario === "changed") decision.changeBinding();
  if (approve) script.push({ type: "message", role: "assistant", status: "completed",
    content: [{ type: "output_text", text: "This requires a typed yes." }] });
  return { answerRequest, approve };
}

async function assertAnswer(decision: Decision) {
  const { scenario, send, fixture, candidate, checked, chains, conversationId } = decision;
  const { answerRequest, approve } = prepareAnswer(decision);
  const answer = await send(answerRequest);
  assert.ok(answer.kind === "result" && answer.result.state === "answered", JSON.stringify(answer));
  assert.equal(answer.result.reply.usage.callCount, approve ? 1 : 0);
  const command = fixture.submitted[0]?.command;
  const submits = scenario === "proposal" || scenario === "chain";
  if (submits) {
    assert.ok(command?.type === "recheck-write");
    assert.equal(command.source, "assistant");
    assert.deepEqual(command.target, candidate.target);
    assert.equal(command.payload.assistantEvidence?.runId, checked.run.envelope.runId);
    assert.equal(command.payload.assistantEvidence?.resultDigest, checked.proof.resultDigest);
    if (scenario === "chain") assert.deepEqual(chains?.latest(conversationId)?.steps.map(step => step.state), ["done", "done"]);
    else assert.match(JSON.stringify(answer.result.reply.parts), /once Relay verifies the selected transaction number and records your answer/u);
  } else assert.equal(command, undefined);
  assert.equal((await send(answerRequest)).kind, "delivery");
  assert.equal(fixture.submitted.length, submits ? 1 : 0);
}

function refusalText(scenario: Scenario) {
  if (scenario === "unbound") return "I cannot prove which UCPath transaction belongs to this decision.";
  if (scenario === "no-proof" || scenario === "failed-check") return "I don’t have a finished check that proves this record saved in UCPath.";
  if (scenario === "conflicting-proof" || scenario === "Error" || scenario === "Pushed Back" || scenario === "wrong-person")
    return "The UCPath check conflicts with the waiting record. I left the decision unanswered.";
  return undefined;
}

async function assertProposal(decision: Decision) {
  const { scenario, request, send, fixture, script, conversationId, chains, sessions, checked } = decision;
  const proposal = await send(request("Did this record save in UCPath?"));
  assert.equal(fixture.submitted.length, 0);
  assert.equal(script.length, 0);
  if (scenario === "model-bypass") {
    assert.ok(proposal.kind === "result" && proposal.result.state === "no-reply");
    assert.equal(fixture.owner.open(conversationId), undefined);
    return;
  }
  assert.ok(proposal.kind === "result" && proposal.result.state === "answered", JSON.stringify(proposal));
  if (scenario === "chain") {
    assert.equal(sessions(), 1);
    assert.deepEqual(chains?.latest(conversationId)?.steps.map(step => step.state), ["done", "waiting-for-yes"]);
  }
  const parts = proposal.result.reply.parts.filter(part => part.kind !== "plan");
  assert.equal(parts[0]?.kind, "bullets", JSON.stringify(parts));
  const text = refusalText(scenario);
  if (text !== undefined) {
    assert.deepEqual(parts, [{ kind: "bullets", items: [[{ kind: "plain", text }]] }]);
    assert.equal(fixture.owner.open(conversationId), undefined);
  } else {
    assert.deepEqual(parts, [{ kind: "bullets", items: [[{ kind: "plain", text: "UCPath shows T1234567 saved 10/12. " },
        { kind: "link", label: "Check in UCPath", target: { kind: "run", runId: checked.run.envelope.runId, day: "2026-10-12", section: "logs" } }]] },
      { kind: "text", runs: [{ kind: "plain", text: "Reply yes to answer ‘Saved in UCPath’." }] }]);
    assert.ok(fixture.owner.open(conversationId));
    assert.deepEqual(await decision.marks(), [{ from: 0, state: "open" }]);
    await assertAnswer(decision);
  }
  return parts;
}

export async function assertSaveDecisionScenario(scenario: typeof saveDecisionScenarios[number]) {
  const account = await chatGptFixture();
  const at = account.clock.now().toISOString();
  const storage = assistantM1HistoryFixture({ now: at, acceptedAt: at, profileId: account.admission.profileBinding.profileId });
  try {
    await account.connected();
    const decision = prepareDecision(account, storage, scenario, at);
    const parts = await assertProposal(decision);
    if (!parts) return;
    const { requests, checked } = decision;
    assert.ok(requests.every(body => !body.includes(checked.run.envelope.runId) && !body.includes(ucpathCheckTransactionExample.transactionNumber)));
    const frames = parts.map(part => part.kind === "bullets" ? part.items.map(runs => runs.map(run => run.kind === "plain" ? run.text
      : run.kind === "link" ? `[${run.label}]` : "").join("")) : []);
    if (scenario === "proposal" || scenario === "no-proof" || scenario === "conflicting-proof")
      console.info(`assistant-evidence-frame | ${scenario} | ${JSON.stringify(frames)}`);
    const measured = requests.map(body => Math.ceil(Buffer.byteLength(body) / 4));
    assertScenarioBudget(scenario, scenario === "chain" ? { largestRequest: 2500, total: 4800 }
      : { largestRequest: 1800, total: scenario === "approve" ? 5200 : 3500 },
      { largestRequest: Math.max(...measured), total: measured.reduce((sum, size) => sum + size, 0), contributors: [] });
  } finally {
    storage.database.close();
    await account.cleanup();
  }
}
