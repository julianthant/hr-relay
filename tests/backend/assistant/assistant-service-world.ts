import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { createAssistantM1Service, type AssistantM1ServiceOptions } from "../../../src/backend/assistant/service.js";
import { assistantPersonBinding } from "../../../src/backend/assistant/replies.js";
import { AssistantToolRefusal, referenceSchema, type AssistantChangeTool, type AssistantReadTool } from "../../../src/backend/assistant/plugins/plugin.js";
import { sessionsPlugin } from "../../../src/backend/assistant/plugins/sessions/index.js";
import { assistantWorkflowFacts } from "../../../src/backend/assistant/plugins/workflows/facts.js";
import { sessionComparison } from "../../../src/backend/assistant/authorization.js";
import { DESCRIPTORS } from "../../../src/backend/app/registries/workflow-registry.js";
import { AssistantInferenceRequestSchema, type AssistantApprovalMode, type AssistantM1RespondEnvelope } from "../../../src/models/dashboard/assistant.js";
import { RunRecordSchema } from "../../../src/models/run/record.js";
import { PersonLookupCanonicalInput } from "../../../src/models/workflows/person-lookup/input.js";
import { parseCanonicalInputSnapshot } from "../../../src/models/workflow/canonical-input.js";
import { createDebugEventWriter } from "../../../src/backend/logs/debug-events.js";
import { chatGptFixture } from "../../support/helpers/chatgpt-account-fixtures.js";
import { completedResponseStream } from "../../support/helpers/chatgpt-response-stream.js";
import { assistantM1HistoryFixture } from "../../support/helpers/assistant-m1-history-fixture.js";
import { debugTimelineFixture } from "../../support/helpers/backend/debug-timeline-fixture.js";
import { EXECUTOR_EID, personLookupQueuedRun } from "../../support/helpers/phase1f-executor-harness.js";
import { typedProposalFixture } from "../../support/helpers/assistant-typed-proposals.js";
import { type AssistantModelPreference } from "../../../src/models/config/assistant-model-preference.js";

const usage = { input_tokens: 4, output_tokens: 2, total_tokens: 6 };
export const message = (text: string, tokens: unknown = usage) => completedResponseStream([{ type: "message",
  role: "assistant", status: "completed", content: [{ type: "output_text", text }] }], "gpt-6.1-sol", randomUUID(), tokens === null ? undefined : tokens);
export const call = (name = "read_fixture", args: unknown = { query: "lookup" }) => completedResponseStream([{ type: "function_call",
  namespace: "relay", name, call_id: randomUUID(), arguments: JSON.stringify(args), status: "completed" }], "gpt-6.1-sol", randomUUID(), usage);
const Wire = AssistantInferenceRequestSchema.safeExtend({ store: z.literal(false), stream: z.literal(true), parallel_tool_calls: z.literal(false), include: z.tuple([z.literal("reasoning.encrypted_content")]) });
type Step = string | ((body: z.infer<typeof Wire>, signal: AbortSignal | null | undefined) => string | ReadableStream<Uint8Array>);
type TurnSessions = NonNullable<ReturnType<AssistantM1ServiceOptions["tools"]>["sessions"]>;
export type AssistantM1Sessions = Pick<TurnSessions, "start"> & Readonly<{ forTurn?: (approvalMode: AssistantApprovalMode) => TurnSessions }>;
const compare = sessionComparison({ resolve: id => DESCRIPTORS.find(descriptor => descriptor.id === id) });
const turnSessions = (offered: AssistantM1Sessions | undefined, approvalMode: AssistantApprovalMode): { sessions?: TurnSessions } =>
  offered === undefined ? {} : { sessions: offered.forTurn?.(approvalMode) ?? { start: offered.start, compare, fullAccessHeld: () => true } };

function scriptedProvider(account: Awaited<ReturnType<typeof chatGptFixture>>) {
  let catalogs = 0, onPost: (() => void) | undefined;
  const script: Step[] = [], bodies: z.infer<typeof Wire>[] = [];
  account.setModelsHook(async () => { catalogs++; return Response.json({ models: [{ slug: "gpt-6.1-sol", display_name: "Synthetic", visibility: "list" }] }); });
  account.setResponse(init => {
    onPost?.(); if (typeof init.body !== "string") throw new Error("scripted JSON body required");
    const body = Wire.parse(JSON.parse(init.body)); bodies.push(body);
    const step = script.shift(); if (step === undefined) throw new Error("unscripted response");
    return new Response(typeof step === "string" ? step : step(body, init.signal), { headers: { "content-type": "text/event-stream" } });
  });
  return { script, bodies, catalogs: () => catalogs, onPost: (hook: () => void) => { onPost = hook; } };
}

function debugUsage(account: Awaited<ReturnType<typeof chatGptFixture>>) {
  const timeline = debugTimelineFixture(), writer = createDebugEventWriter({ repository: timeline.repository, clock: account.clock, build: "test", development: true, writeStderr() {} });
  account.service.setDebugEvents(writer);
  let failLog: (() => never | Promise<never>) | undefined, usageAttempts = 0;
  const debugEvents: AssistantM1ServiceOptions["debugEvents"] = {
    emit(event) {
      if (event.area === "assistant-usage") {
        usageAttempts++;
        if (failLog !== undefined) return failLog();
      }
      writer.emit(event);
    },
  };
  const usageEvents = () => timeline.records.flatMap(record => record.payload.kind === "debug" && record.payload.event.assistantUsage !== undefined ? [record.payload.event] : []);
  return { debugEvents, usageEvents, attempts: () => usageAttempts, logFailure: (fail: NonNullable<typeof failLog>) => { failLog = fail; } };
}

function faultableHistory(storage: ReturnType<typeof assistantM1HistoryFixture>) {
  let historyFault: "read" | "write" | undefined;
  const leftOut = new Set<string>();
  const history = { ...storage.history,
    turnAttachments: (...args: Parameters<typeof storage.history.turnAttachments>) => leftOut.has(args[0]) ? [] : storage.history.turnAttachments(...args),
    repeat(...args: Parameters<typeof storage.history.repeat>) { if (historyFault === "read") throw new Error("PRIVATE_HISTORY_CANARY"); return storage.history.repeat(...args); },
    settle(...args: Parameters<typeof storage.history.settle>) { if (historyFault === "write") throw new Error("PRIVATE_HISTORY_CANARY"); return storage.history.settle(...args); } };
  return { history, failHistory: (operation: "read" | "write") => { historyFault = operation; }, leaveFilesOut: (messageId: string) => { leftOut.add(messageId); } };
}

function switchableAccount({ service }: Awaited<ReturnType<typeof chatGptFixture>>) {
  const former = new WeakSet<object>();
  let latest: object | undefined, switching = false;
  const account: AssistantM1ServiceOptions["account"] = {
    readAuthority: admission => service.readAuthority(admission),
    readAssistantModels: () => service.readAssistantModels(),
    inferAssistant: (input, signal, assertCurrent) => service.inferAssistant(input, signal, assertCurrent),
    revalidateAuthority: (view, admission) => !former.has(view) && service.revalidateAuthority(view, admission),
    async listAssistantModels(signal) {
      const listed = await service.listAssistantModels(signal);
      if (switching && latest !== undefined) former.add(latest);
      latest = listed.authority;
      return listed;
    },
  };
  return { account, switchAccount: () => { switching = true; } };
}

function forwardedProposals(owner: () => ReturnType<typeof typedProposalFixture>["owner"], issueFails: () => boolean, answering: () => void): AssistantM1ServiceOptions["proposals"] {
  return { open: id => owner().open(id), marks: messages => owner().marks(messages), supersede: id => owner().supersede(id),
    issue: (...args) => {
      if (issueFails()) throw new Error("PRIVATE_ISSUE_CANARY");
      return owner().issue(...args);
    },
    answer: (...args) => {
      answering();
      return owner().answer(...args);
    },
    needsYou: () => owner().needsYou() };
}

function withForeignInput(row: z.output<typeof RunRecordSchema>) {
  const value = parseCanonicalInputSnapshot(PersonLookupCanonicalInput, row.input.parsed);
  return RunRecordSchema.parse({ ...row, input: { ...row.input, parsed: { ...row.input.parsed, value: { ...value, emplId: "10000001" } } } });
}

export async function world(fixtureFacts?: ReturnType<typeof assistantWorkflowFacts>) {
  const account = await chatGptFixture(); await account.connected();
  const timestamp = account.clock.now().toISOString(), storage = assistantM1HistoryFixture({ now: timestamp, acceptedAt: timestamp, profileId: account.admission.profileBinding.profileId });
  const debug = debugUsage(account), access = switchableAccount(account), tokens = new Set<string>();
  let current = true, profileId = storage.profileId(), personLabel = `Person ${EXECUTOR_EID}`, onBindings: (() => void | Promise<void>) | undefined;
  let effort: AssistantModelPreference["effort"] = "medium", editTool: AssistantChangeTool | undefined;
  let sessions: AssistantM1Sessions | undefined, sessionTools = false, typed = typedProposalFixture(storage, timestamp);
  let tools = 0, facts = 0, refuseTool = false, failIssue = false, onAnswer: (() => void) | undefined;
  const { history, failHistory, leaveFilesOut } = faultableHistory(storage);
  let row = RunRecordSchema.parse(personLookupQueuedRun({ runId: randomUUID(), itemId: randomUUID() }));
  const { script, bodies, catalogs, onPost } = scriptedProvider(account);
  const tool: AssistantReadTool = { kind: "read", tier: "read", name: "read_fixture", description: "Read the canonical synthetic Lookup row.", parameters: z.strictObject({ query: z.literal("lookup") }),
    output: z.strictObject({ person: referenceSchema("P") }), privacy: [{ path: "person", origin: "repository-authored" }],
    async invoke(_input, context) {
      tools++; if (refuseTool) throw new AssistantToolRefusal("ASSISTANT_READ_UNAVAILABLE");
      const token = context.references.issue("P", row.envelope.runId, personLabel, { expand: EXECUTOR_EID, version: row.version });
      tokens.add(token);
      return { person: token };
    } };
  const options: AssistantM1ServiceOptions = { account: access.account,
    proposals: forwardedProposals(() => typed.owner, () => failIssue, () => onAnswer?.()), history: () => history, atomic: storage.outer, clock: account.clock, actorId: "local-operator",
    owner: () => ({ profileId, epoch: storage.epoch() }), assertComposition() { if (profileId !== storage.profileId()) throw new AssistantToolRefusal("ASSISTANT_CONTEXT_STALE"); },
    selectedModel() {
      const preference = { slug: "gpt-6.1-sol", effort };
      return { preference, assertCurrent() { if (!current || preference.effort !== effort) throw new Error("model changed"); } };
    },
    facts: () => { facts++; return fixtureFacts ?? assistantWorkflowFacts(DESCRIPTORS.filter(descriptor => ["person-lookup", "separations"].includes(descriptor.id))); }, runReferenceLabel: () => "Lookup",
    tools: mode => ({ plugins: [{ domain: "fixture", tools: editTool ? [tool, editTool] : [tool] }, typed.owner.plugin, ...(sessionTools ? [sessionsPlugin()] : [])],
      ...turnSessions(sessions, mode), bindings(table) {
      const held = onBindings?.(), collect = () => [...tokens].map(token => assistantPersonBinding(table, token, row));
      return held === undefined ? collect() : held.then(collect);
    } }),
    debugEvents: debug.debugEvents };
  let service = createAssistantM1Service(options);
  const create = () => { const id = randomUUID(); assert.equal(service.history({ operation: "create", conversationId: id, title: "Chat" }).state, "saved"); return id; };
  const request = (id = create(), text = "Explain") => { const view = storage.history.conversation(id, account.clock.now().toISOString()); assert.ok(view); return { conversationId: id, expectedRevision: view.revision, messageId: randomUUID(), message: text }; };
  const send = (input = request(), signal = new AbortController().signal) => service.respond(input, signal);
  return { account, storage, script, bodies, tool, create, request, send, usageEvents: debug.usageEvents, run: () => row, service: () => service,
    counts: () => ({ catalogs: catalogs(), posts: bodies.length, tools, facts, usageAttempts: debug.attempts() }), restart() { service = createAssistantM1Service(options); },
    typed: () => typed, restartOwner() { typed = typedProposalFixture(storage, timestamp); service = createAssistantM1Service(options); },
    onPost, onBindings(hook: () => void | Promise<void>) { onBindings = hook; },
    failHistory, leaveFilesOut, switchAccount: access.switchAccount, failIssue() { failIssue = true; }, onAnswer(hook: () => void) { onAnswer = hook; },
    offerChecks(crossCheck: NonNullable<AssistantM1ServiceOptions["crossCheck"]>) { service = createAssistantM1Service({ ...options, crossCheck }); },
    offerEdit(candidate: AssistantChangeTool) { editTool = candidate; },
    changeModel() { current = false; }, pickEffort(next: typeof effort) { effort = next; }, offerSessions(owner?: AssistantM1Sessions) { sessionTools = true; sessions = owner; }, changeOwner() { profileId = randomUUID(); }, refuseTool() { refuseTool = true; },
    personLabel(value: string) { personLabel = value; },
    logFailure: debug.logFailure, changeRevision() { row = RunRecordSchema.parse({ ...row, version: row.version + 1 }); },
    foreignInput() { row = withForeignInput(row); },
    async close() { storage.database.close(); await account.cleanup(); } };
}

export function result(envelope: AssistantM1RespondEnvelope) { assert.equal(envelope.kind, "result"); if (envelope.kind !== "result") assert.fail(); return envelope.result; }
export const answered = (envelope: AssistantM1RespondEnvelope) => { const r = result(envelope); assert.equal(r.state, "answered"); if (r.state !== "answered") assert.fail(); return r.reply; };
