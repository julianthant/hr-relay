import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import type { createAssistantActivityQuery } from "../../../src/backend/assistant/activity.js";
import { type AssistantPlugin } from "../../../src/backend/assistant/plugins/plugin.js";
import type { failurePatternsPlugin } from "../../../src/backend/assistant/plugins/failure-patterns/index.js";
import type { ProposalCheckFailure } from "../../../src/backend/assistant/proposal-guard.js";
import { AssistantM1RespondEnvelopeSchema, type AssistantM1Request, type AssistantM1RespondEnvelope, type AssistantSessionClaim, type AssistantSessionOutcome } from "../../../src/models/dashboard/assistant.js";
import { manualClock } from "../../../src/rules/time/clock.js";
import { createBoundProfileFixture } from "./admission-fixture.js";
import { createSettingsAuthorityTestWorld } from "./backend/settings-authority-world.js";
import type { typedProposalFixture } from "./assistant-typed-proposals.js";

import { DAY, measure, scenarioProvider, type Measurement, type ProviderBody, type ProviderStep, type Budget } from "./assistant-scenario-provider.js";
import { scenarioStorage, scenarioState, scenarioAssistant, SCENARIO_PERSON } from "./assistant-scenario-runtime.js";
export { assertScenarioBudget } from "./assistant-scenario-provider.js";
export { SCENARIO_PERSON } from "./assistant-scenario-runtime.js";

interface TurnObservation {
  readonly envelope: AssistantM1RespondEnvelope;
  readonly requests: readonly ProviderBody[];
  readonly measurement: Measurement;
  readonly activity: ReturnType<typeof createAssistantActivityQuery>["read"] | undefined;
  readonly proposalStarts: number;
  readonly chainLookups: readonly string[];
  readonly chainStepStates: readonly string[] | undefined;
  readonly pdfUploads: readonly string[];
  readonly sessionStarts: number;
  readonly sessionClaim: Readonly<{ claim: AssistantSessionClaim; outcome: AssistantSessionOutcome }> | undefined;
}

export interface AssistantScenario {
  readonly name: string;
  readonly budget: Budget;
  readonly activity?: { readonly earlierRefusals: number };
  readonly chain?: boolean;
  readonly exactLookupRuns?: number;
  readonly legacyPdfRows?: boolean;
  readonly failurePatterns?: Parameters<typeof failurePatternsPlugin>[0];
  readonly plugins?: readonly AssistantPlugin[];
  readonly guard?: Readonly<{
    previous?: readonly Readonly<Parameters<ReturnType<typeof typedProposalFixture>["separation"]>>[];
    failure?: ReturnType<typeof typedProposalFixture>["knobs"]["failure"];
  }>;
  readonly pdfRoster?: "saved" | "missing";
  readonly turns: readonly Readonly<{
    message: string;
    provider: readonly ProviderStep[];
    uploads?: readonly Readonly<{ name: string; mediaType: string; bytes(): Promise<Uint8Array> }>[];
    repeatSend?: boolean;
    attachmentsLeftOut?: true;
    changePlan?: boolean;
    separationBeforeTurn?: Readonly<Parameters<ReturnType<typeof typedProposalFixture>["separation"]>>;
    approvalMode?: AssistantM1Request["approvalMode"];
    fullAccess?: boolean;
    revokeAtEffect?: boolean;
    failLookup?: string;
    duringPreflight?: (chat: Pick<Conversation, "service" | "conversationId" | "signal">, call: number) => Promise<void>;
    duringRun?(chat: Pick<Conversation, "service" | "conversationId" | "signal">): Promise<void>;
    duringLookup?(chat: Pick<Conversation, "service" | "conversationId" | "signal">): Promise<void>;
    afterReply?(chat: Pick<Conversation, "service" | "conversationId">): Promise<void>;
    unknownStart?: boolean;
    advanceEpoch?: boolean;
    stopDryRun?: boolean;
    pdfs?: readonly string[];
    refusePdf?: string;
    refusePdfOccurrence?: number;
    previewTitle?: string;
    preflightFailure?: ProposalCheckFailure;
    check(observation: TurnObservation): void;
  }>[];
}

type State = Awaited<ReturnType<typeof scenarioState>>;
type Provider = Awaited<ReturnType<typeof scenarioProvider>>;
type Turn = AssistantScenario["turns"][number];
function earlierRequests({ scenario, store }: State) {
  const earlierRefusals = scenario.activity?.earlierRefusals ?? 0;
  for (let index = 0, revision = 1, refusedChat = ""; index < earlierRefusals; index++) {
    const now = new Date(Date.parse(`${DAY}T11:50:00.000Z`) + index * 1000).toISOString();
    if (index % 70 === 0) {
      refusedChat = randomUUID();
      assert.equal(store.history.apply({ operation: "create", conversationId: refusedChat, title: "Earlier requests" }, now).state, "saved");
      revision = 1;
    }
    const attempt = store.history.accept({ conversationId: refusedChat, messageId: randomUUID(), expectedRevision: revision,
      text: "Earlier request", modelText: "Earlier request", subjectRef: null, attachments: [], proposalAnswer: null, now });
    assert.ok(attempt.state === "accepted");
    const settled = store.history.settle(attempt, { delivery: "refused", code: "ASSISTANT_LIMIT",
      usage: { state: "measured", callCount: 1, inputTokens: 4, outputTokens: 2, totalTokens: 6 } }, now);
    assert.ok(settled !== undefined);
    revision = settled;
  }
}

function prepareTurn({ proposals, scenario, controls, saveFullAccess }: State, turn: Turn) {
  if (turn.changePlan) proposals.knobs.configFingerprint = "f".repeat(64);
  proposals.knobs.failure = turn.preflightFailure ?? scenario.guard?.failure;
  proposals.knobs.previewTitle = turn.previewTitle;
  if (turn.separationBeforeTurn !== undefined) proposals.separation(...turn.separationBeforeTurn);
  if (turn.fullAccess !== undefined) saveFullAccess(turn.fullAccess);
  controls.revokeAtEffect = turn.revokeAtEffect ?? false;
  controls.failLookup = turn.failLookup;
  controls.unknownStart = turn.unknownStart === true;
  controls.stopDryRun = turn.stopDryRun === true;
  controls.refusedPdfDigest = turn.refusePdf === undefined ? undefined : createHash("sha256").update(turn.refusePdf).digest("hex");
  controls.pdfMatches = 0;
  controls.refusePdfOccurrence = turn.refusePdfOccurrence ?? 1;
}

function conversation({ composed, personRun }: ReturnType<typeof scenarioAssistant>, scenario: AssistantScenario) {
  const service = composed.assistant;
  const conversationId = randomUUID(), signal = new AbortController().signal;
  assert.equal(service.history({ operation: "create", conversationId, title: scenario.name }).state, "saved");
  const respond = (request: Pick<AssistantM1Request, "expectedRevision" | "messageId" | "message" | "approvalMode" | "attachments" | "attachmentsLeftOut">) =>
    service.respond({ ...request, conversationId }, signal);
  const privateValues = new Set<string>([SCENARIO_PERSON.name, SCENARIO_PERSON.eid, personRun.envelope.runId]);
  return { composed, service, conversationId, signal, respond, privateValues };
}

type Conversation = ReturnType<typeof conversation>;
async function stageAttachments({ service, conversationId, signal, privateValues }: Conversation, turn: Turn, provider: Provider) {
  const attachmentIds: string[] = [];
  for (const pdf of turn.pdfs ?? []) {
    const staged = await service.stage({ conversationId, contentType: "application/pdf", name: "form.pdf",
      read: () => Promise.resolve(new TextEncoder().encode(pdf)) }, signal);
    assert.ok(staged.state === "staged");
    attachmentIds.push(staged.attachment.id);
    privateValues.add(staged.attachment.id);
  }
  provider.script(turn.provider);
  const firstRequest = provider.requests.length;
  for (const { mediaType, name, bytes } of turn.uploads ?? []) {
    const staged = await service.stage({ conversationId, contentType: mediaType, name, read: bytes }, signal);
    assert.equal(staged.state, "staged", JSON.stringify(staged));
    attachmentIds.push(staged.attachment.id);
  }
  return { attachmentIds, firstRequest };
}

function prepareTurnHooks(state: State, chat: Conversation, turn: Turn) {
  let preflight = 0;
  const { duringPreflight } = turn;
  state.proposals.knobs.beforePreflight = duringPreflight === undefined ? undefined : () => duringPreflight(chat, ++preflight);
  state.controls.duringRun = turn.duringRun?.bind(turn, chat);
  state.controls.duringLookup = turn.duringLookup?.bind(turn, chat);
}

async function sendTurn(state: State, chat: Conversation, provider: Provider, turn: Turn) {
  const { proposals, scenario, chainLookups, pdfUploads, proposalStore } = state;
  const { service, respond, conversationId, composed, privateValues } = chat;
  const view = await service.conversation(conversationId);
  assert.ok(view);
  prepareTurn(state, turn);
  prepareTurnHooks(state, chat, turn);
  const { attachmentIds, firstRequest } = await stageAttachments(chat, turn, provider);
  const request = {
    expectedRevision: view.revision, messageId: randomUUID(), message: turn.message, approvalMode: turn.approvalMode,
    ...(attachmentIds.length === 0 ? {} : { attachments: attachmentIds }), ...(turn.attachmentsLeftOut && { attachmentsLeftOut: true as const }),
  };
  const envelope = AssistantM1RespondEnvelopeSchema.parse(await respond(request));
  if (turn.afterReply !== undefined) await turn.afterReply(chat);
  if (turn.repeatSend) {
    const effects = proposals.submitted.length;
    assert.equal((await respond(request)).kind, "delivery");
    assert.equal(proposals.submitted.length, effects);
  }
  const { transportError, pending, requests } = provider;
  if (transportError !== undefined) throw new Error("Synthetic provider transport failed", { cause: transportError });
  assert.equal(pending.length, 0, `${scenario.name} has unused provider answers for a turn`);
  if (envelope.kind === "result" && envelope.result.state === "answered") {
    for (const part of envelope.result.reply.parts) if (part.kind === "session") privateValues.add(part.runId);
  }
  const sessionCommands = proposals.submitted.filter(({ command }) => proposalStore.sessions.byCommand(command.commandId) !== undefined);
  const lastSession = sessionCommands.at(-1);
  const turnRequests = requests.slice(firstRequest);
  turn.check({ envelope, requests: turnRequests.map(({ body }) => body), measurement: measure(turnRequests), activity: service.activity,
    chainLookups: [...chainLookups], chainStepStates: composed.chains?.latest(conversationId)?.steps.map(step => step.state), pdfUploads: [...pdfUploads],
    proposalStarts: proposals.submitted.length - sessionCommands.length,
    sessionStarts: sessionCommands.length, sessionClaim: lastSession === undefined ? undefined : proposalStore.sessions.byCommand(lastSession.command.commandId) });
}

async function runTurns(state: State, chat: Conversation, provider: Provider, advanceEpoch: () => void) {
  const { scenario } = state;
  earlierRequests(state);
  for (const turn of scenario.turns) {
    if (turn.advanceEpoch === true) advanceEpoch();
    await sendTurn(state, chat, provider, turn);
  }
  const { requests } = provider, { privateValues } = chat;
  for (const [index, { raw }] of requests.entries()) {
    for (const value of privateValues) assert.equal(raw.includes(value), false, `${scenario.name} request ${index + 1} exposed fixture data`);
  }
  return measure(requests);
}

export async function runAssistantScenario(scenario: AssistantScenario): Promise<Measurement> {
  const profile = await createBoundProfileFixture();
  const world = createSettingsAuthorityTestWorld();
  try {
    const clock = manualClock(new Date(`${DAY}T12:00:00.000Z`)), at = clock.now().toISOString();
    const provider = await scenarioProvider(profile, clock);
    try {
      const { store, advanceEpoch, activityDb, memoryStore } = await scenarioStorage(scenario, profile, clock, at);
      try {
        assert.ok(store);
        const state = await scenarioState(scenario, world, store, at);
        const chat = conversation(scenarioAssistant(state, activityDb, provider.account, clock), scenario);
        return await runTurns(state, chat, provider, advanceEpoch);
      } finally { memoryStore?.database.close(); activityDb?.close(); }
    } finally { await provider.account.close(); }
  } finally { await world.cleanup(); await profile.close(); }
}
