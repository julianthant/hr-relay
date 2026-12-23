import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { it, vi } from "vitest";
import { createAssistantChains } from "../../../../src/backend/assistant/chains.js";
import { createAssistantReferenceTable } from "../../../../src/backend/assistant/references.js";
import { ASSISTANT_CHAIN_EXECUTION_MIGRATION, ASSISTANT_CHAIN_STATEMENTS, createAssistantChainRepository } from "../../../../src/backend/storage/sqlite/assistant-chains.js";
import { RunRecordSchema } from "../../../../src/models/run/record.js";
import { LOCAL_OPERATOR_ACTOR_ID } from "../../../../src/rules/identity/ids.js";
import { assistantM1HistoryFixture } from "../../../support/helpers/assistant-m1-history-fixture.js";
import { SCENARIO_PERSON, type AssistantScenario } from "../../../support/helpers/assistant-scenario.js";
import { typedProposalFixture } from "../../../support/helpers/assistant-typed-proposals.js";
import { first, lookup, pdfBatch, plan, reply, separation, states } from "./chain-steps.js";
import { chainExecutionScenarios } from "./chain-execution.js";
import { pdf } from "./pdf-batch.js";

const second = "Second synthetic lookup";
const contact = { ...pdfBatch, entries: ["[[A1.g1]]"] };
const completedPdf = "%PDF-1.7\nCompleted fixture\n%%EOF", refusedPdf = "%PDF-1.7\nRefused fixture\n%%EOF";

it.each(["failed", "done"] as const)("Retry checks every claimed read when the second read is %s", async outcome => {
  const at = "2026-10-12T12:00:00.000Z";
  const history = assistantM1HistoryFixture({ now: at, acceptedAt: at });
  using database = history.database;
  const { sessions } = history.proposals();
  for (const statement of [...ASSISTANT_CHAIN_STATEMENTS, ...ASSISTANT_CHAIN_EXECUTION_MIGRATION.statements]) database.exec(statement);
  const store = createAssistantChainRepository({ database, profileId: history.profileId, read: history.outer,
    mutate: (_table, work) => history.outer(work).result });
  const { clock, owner, ports, run } = typedProposalFixture(history, at);
  const conversationId = history.create(), id = randomUUID(), stepId = randomUUID(), actionId = randomUUID();
  const accepted = history.history.accept(history.input(conversationId));
  assert.ok(accepted.state === "accepted");
  const plan = ports.plans.plan({ workflowId: "person-lookup", dryRun: false, browserMode: "headless", captureBrowserScreenshots: true,
    submissions: [{ emplId: SCENARIO_PERSON.eid }, { emplId: SCENARIO_PERSON.eid }] });
  assert.equal(sessions.claim({ actionId, acceptedTurn: accepted.acceptedTurn, approvalMode: "ask", dryRun: false,
    contractFingerprint: plan.fingerprints.descriptorFingerprint, requestDigest: plan.fingerprints.inputFingerprint, claimedAt: at,
    command: { commandId: randomUUID(), requestedAt: at, requestedBy: LOCAL_OPERATOR_ACTOR_ID, source: "assistant", family: "start", type: "start-run",
      target: { workflowId: plan.workflowId, startPlanId: plan.startPlanId, expectedVersion: plan.expectedVersion }, payload: plan.fingerprints } }), true);
  const records = (["done", outcome] as const).map(kind => {
    const queued = run(false);
    const result = kind === "done" ? { kind, resultDigest: "a".repeat(64) } : { kind, failureId: randomUUID() };
    return RunRecordSchema.parse({ ...queued, version: 2, claimGeneration: 1, updatedAt: at,
      lifecycle: { state: "terminal", outcome: kind, endedAt: at, ...(result.kind === "failed" ? { failureId: result.failureId } : {}) },
      completion: { ...result, schemaVersion: 1, expectedVersion: 1, authorizedAt: at, claim: { workerId: "scenario-worker", claimGeneration: 1 } } });
  });
  const runIds = records.map(record => record.envelope.runId);
  sessions.settle(actionId, { state: "started", runIds });
  const chain = store.create({ id, conversationId, operatorId: LOCAL_OPERATOR_ACTOR_ID, at, steps: [{ id: stepId, kind: "read-only",
    operation: { kind: "session", workflow: "person-lookup", entries: [[SCENARIO_PERSON.eid]] } }] });
  const started = store.recordProgress({ id, expectedRevision: chain.revision, at, state: "running",
    step: { id: stepId, state: "running", event: { phase: "session", sessionClaimId: actionId } } });
  const stopped = store.recordProgress({ id, expectedRevision: started.revision, at, state: "stopped",
    step: { id: stepId, state: "stopped", event: { phase: "stopped" } } });
  const start = vi.fn(async () => records);
  const chains = createAssistantChains({ store, clock, proposals: owner, readClaim: claimId => sessions.byAction(claimId), session: { start },
    runs: { read(runId) {
      const record = records.find(record => record.envelope.runId === runId);
      assert.ok(record);
      return { state: "present", run: record, disposition: "live" };
    } }, attachment: () => undefined, plugins: () => [], label: () => "Person Lookup", atomic: history.outer });
  const result = await chains.retry(stopped, accepted, { signal: new AbortController().signal, conversationId, operatorText: "retry",
    actorId: LOCAL_OPERATOR_ACTOR_ID, references: createAssistantReferenceTable(1), assertCurrent() {}, assertRetainedCurrent() {} });
  assert.equal(start.mock.calls.length, 0);
  const expected = outcome === "done" ? "done" : "failed";
  assert.equal(store.read(id)?.state, expected);
  assert.equal(store.read(id)?.steps[0]?.state, expected);
  assert.equal(result.parts.find(part => part.kind === "plan")?.steps[0]?.state, expected);
  assert.deepEqual(store.read(id)?.steps[0]?.events.findLast(event => event.phase === "runs")?.runIds, runIds);
});

export const chainScenarios: readonly AssistantScenario[] = [{
  name: "Two lookups precede a dry run approved with one yes",
  chain: true,
  budget: { largestRequest: 2600, total: 2600 },
  turns: [{
    message: "Look up two people in order and then start a dry run for 4502.",
    provider: [plan(lookup(first), lookup(second), separation("4502"))],
    check(observation) {
      assert.deepEqual(states(observation), ["done", "done", "waiting-for-yes"]);
      assert.deepEqual(observation.chainLookups, [first, second]);
      assert.equal(observation.proposalStarts, 0);
    },
  }, {
    message: "yes",
    provider: [],
    check(observation) {
      assert.deepEqual(states(observation), ["done", "done", "done"]);
      assert.equal(observation.proposalStarts, 1);
      assert.ok(observation.activity?.().rows.some(row => row.label === "Chain completed"));
    },
  }],
}, {
  name: "A refusal in the first guarded group requires fresh yes for both groups on Retry",
  chain: true,
  budget: { largestRequest: 2600, total: 2600 },
  turns: [{
    message: "Start Separations for 4502 and then for 4503.",
    provider: [plan(separation("4502", false), separation("4503", false))],
    check(observation) {
      assert.deepEqual(states(observation), ["waiting-for-yes", "waiting-for-yes"]);
      assert.equal(observation.proposalStarts, 0);
    },
  }, {
    message: "yes", provider: [], preflightFailure: { code: "ASSISTANT_PROPOSAL_REFUSED", text: "Fixture preflight refused." },
    check(observation) {
      assert.deepEqual(states(observation), ["failed", "skipped"]);
      assert.equal(observation.proposalStarts, 0);
    },
  }, {
    message: "retry", provider: [],
    check(observation) {
      assert.deepEqual(states(observation), ["waiting-for-yes", "waiting-for-yes"]);
      assert.deepEqual(reply(observation).filter(part => part.kind === "bullets").flatMap(part => part.items),
        [[{ kind: "value", value: "4502" }], [{ kind: "value", value: "4503" }]]);
      assert.equal(observation.proposalStarts, 0);
    },
  }, {
    message: "yes", provider: [],
    check(observation) {
      assert.deepEqual(states(observation), ["done", "done"]);
      assert.equal(observation.proposalStarts, 2);
    },
  }],
}, {
  name: "An exact EID yields one complete chain person when its six Lookup runs are truncated",
  chain: true,
  exactLookupRuns: 6,
  budget: { largestRequest: 2600, total: 2600 },
  turns: [{
    message: `Look up ${SCENARIO_PERSON.eid} and start Person Lookup for the result.`,
    provider: [plan(lookup("[[E1.g1]]"), { kind: "start", workflow: "person-lookup", entries: { peopleFrom: 1 }, dryRun: false })],
    check(observation) {
      assert.deepEqual(states(observation), ["done", "waiting-for-yes"], JSON.stringify(reply(observation)));
      assert.match(JSON.stringify(reply(observation)), /1 found\./u);
      assert.equal(observation.proposalStarts, 0);
    },
  }, {
    message: "yes", provider: [],
    check(observation) {
      assert.deepEqual(states(observation), ["done", "done"]);
      assert.equal(observation.proposalStarts, 1);
    },
  }],
}, {
  name: "Retry refuses an ambiguous legacy completion for byte-identical PDFs",
  chain: true,
  legacyPdfRows: true,
  budget: { largestRequest: 2600, total: 2600 },
  turns: [{
    message: "Start Emergency Contact for both attached PDFs.",
    pdfs: [completedPdf, completedPdf],
    provider: [plan(pdfBatch)],
    check(observation) { assert.deepEqual(states(observation), ["waiting-for-yes"]); },
  }, {
    message: "yes", provider: [], refusePdf: completedPdf, refusePdfOccurrence: 2,
    check(observation) {
      assert.deepEqual(states(observation), ["failed"]);
      assert.equal(observation.proposalStarts, 1);
    },
  }, {
    message: "retry", provider: [],
    check(observation) {
      assert.deepEqual(states(observation), ["failed"]);
      assert.match(JSON.stringify(reply(observation)), /uniquely match the PDFs that already ran/u);
      assert.deepEqual(observation.pdfUploads, [completedPdf, completedPdf]);
      assert.equal(observation.proposalStarts, 1);
    },
  }],
}, {
  name: "An oversized grouped preview fails durably and can be retried immediately",
  chain: true,
  budget: { largestRequest: 2600, total: 2600 },
  turns: [{
    message: "Dry run Separations for 4502 and then for 4503.",
    previewTitle: "Synthetic preview title ".repeat(180),
    provider: [plan(separation("4502"), separation("4503"))],
    check({ envelope, chainStepStates, activity, proposalStarts }) {
      assert.ok(envelope.kind === "result" && envelope.result.state === "no-reply");
      assert.equal(envelope.result.reason, "ASSISTANT_LIMIT");
      assert.deepEqual(chainStepStates, ["failed", "pending"]);
      assert.ok(activity?.().rows.some(row => row.label === "Chain failed"));
      assert.equal(proposalStarts, 0);
    },
  }, {
    message: "retry", provider: [],
    check(observation) {
      assert.deepEqual(states(observation), ["waiting-for-yes", "waiting-for-yes"]);
      assert.equal(observation.proposalStarts, 0);
    },
  }],
}, ...[false, true].map(legacyPdfRows => ({
  name: legacyPdfRows ? "Retry re-proposes an unfinished PDF beside a legacy completed row without an attachment ID"
    : "Retry re-proposes only the refused PDF when both attachments have the same name",
  chain: true,
  legacyPdfRows,
  budget: { largestRequest: 2600, total: 2600 },
  turns: [{
    message: "Start Emergency Contact for both attached PDFs.",
    pdfs: [completedPdf, refusedPdf],
    provider: [plan(pdfBatch)],
    check(observation) {
      assert.deepEqual(states(observation), ["waiting-for-yes"], JSON.stringify(reply(observation)));
      assert.deepEqual(observation.pdfUploads, [completedPdf, refusedPdf]);
      assert.equal(observation.proposalStarts, 0);
    },
  }, {
    message: "yes", provider: [], refusePdf: refusedPdf,
    check(observation) {
      assert.deepEqual(states(observation), ["failed"]);
      assert.equal(observation.proposalStarts, 1);
    },
  }, {
    message: "retry", provider: [],
    check(observation) {
      assert.deepEqual(states(observation), ["waiting-for-yes"], JSON.stringify(reply(observation)));
      assert.deepEqual(observation.pdfUploads, [completedPdf, refusedPdf, refusedPdf]);
      assert.equal(observation.proposalStarts, 1);
      const rows = reply(observation).find(part => part.kind === "bullets");
      assert.deepEqual(rows?.items, [[{ kind: "value", value: "form.pdf" }]]);
    },
  }, {
    message: "yes", provider: [],
    check(observation) {
      assert.deepEqual(states(observation), ["done"]);
      assert.equal(observation.proposalStarts, 2);
    },
  }],
} satisfies AssistantScenario)), {
  name: "A follow-up stops every group in the proposal and stale yes runs none",
  chain: true,
  budget: { largestRequest: 2600, total: 7800 },
  turns: [{
    message: "Look up a person, dry run 4502, look up another person, and dry run 4503.",
    provider: [plan(lookup(first), separation("4502"), lookup(second), separation("4503"))],
    check(observation) {
      assert.deepEqual(states(observation), ["done", "waiting-for-yes", "pending", "waiting-for-yes"]);
      assert.deepEqual(observation.chainLookups, [first]);
      assert.deepEqual(observation.activity?.().rows.filter(row => row.label.startsWith("Chain ")).map(row => row.label), ["Chain waiting for yes"]);
    },
  }, {
    message: "What does a dry run do?",
    provider: ["A dry run checks the workflow before saving."],
    check(observation) {
      assert.match(JSON.stringify(reply(observation)), /A dry run checks the workflow/u);
      assert.deepEqual(observation.activity?.().rows.filter(row => row.label.startsWith("Chain ")).map(row => row.label), ["Chain stopped"]);
      assert.deepEqual(observation.chainStepStates, ["done", "stopped", "pending", "stopped"]);
      assert.equal(observation.proposalStarts, 0);
    },
  }, {
    message: "yes", provider: ["There is no open proposal."],
    check(observation) { assert.equal(observation.proposalStarts, 0); },
  }, {
    message: "retry", provider: [],
    check(observation) {
      assert.deepEqual(states(observation), ["done", "waiting-for-yes", "pending", "waiting-for-yes"]);
      assert.deepEqual(observation.chainLookups, [first]);
      assert.equal(observation.proposalStarts, 0);
    },
  }, {
    message: "yes", provider: [],
    check(observation) {
      assert.deepEqual(states(observation), ["done", "done", "done", "done"]);
      assert.equal(observation.proposalStarts, 2);
    },
  }],
}, ...[false, true].map(leftOut => ({
  name: leftOut ? "Retry asks for the missing PDF" : "Retry asks which workflow to use for the corrected PDF",
  chain: true,
  pdfRoster: "saved",
  budget: { largestRequest: 3000, total: 6000 },
  turns: [{
    message: "Dry run the attached form, then look up a person, then file the form. Use Emergency Contact. Skip OnBase.",
    uploads: [pdf("form.pdf", 1)],
    provider: [plan({ ...contact, dryRun: true }, lookup(first), contact)],
    check(observation) { assert.deepEqual(states(observation), ["waiting-for-yes", "pending", "waiting-for-yes"]); },
  }, {
    message: "yes", provider: [], failLookup: first,
    check(observation) {
      assert.deepEqual(states(observation), ["done", "failed", "skipped"]);
      assert.equal(observation.proposalStarts, 1);
    },
  }, {
    message: "Here is the correction.", provider: ["Noted."],
    ...(leftOut ? { attachmentsLeftOut: true as const } : { uploads: [pdf("form.pdf", 2)] }),
    check(observation) { assert.equal(observation.proposalStarts, 1); },
  }, {
    message: "Retry", provider: [],
    check(observation) {
      assert.equal(observation.proposalStarts, 1);
      assert.deepEqual(states(observation), ["done", "done", "failed"]);
      const text = leftOut ? "Attach the PDFs to start Emergency Contact." : "Which workflow should I use for these PDFs?";
      assert.deepEqual(reply(observation).at(-1), { kind: "text", runs: [{ kind: "plain", text }] });
    },
  }],
} satisfies AssistantScenario)), ...chainExecutionScenarios];
