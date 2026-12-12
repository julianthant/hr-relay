import { assistantFailurePart, assistantNavigation, assistantSessionPart, resolveAssistantReply, type ServerReplyBinding } from "./replies.js";
import { searchPartitionDay } from "../../models/dashboard/search-calendar.js";
import { emitFaultWithCauses } from "../logs/debug-events.js";
import { canonicalJsonStringify, JsonValueSchema, type JsonValue } from "../../rules/validation/canonical-json.js";
import { ErrorCatalogCodeSchema } from "../../models/failures/error-catalog.js";
import { z } from "zod";
import {
  ASSISTANT_FAILURES, type AssistantReplyPart, AssistantInferenceResultSchema, type AssistantFailureCode,
  type AssistantInputItem, type AssistantInferenceResult,
} from "../../models/dashboard/assistant.js";
import { ChatGptDeliveryUncertainError, ChatGptAccountError } from "../accounts/chatgpt-account-service.js";
import { AssistantToolRefusal, type AssistantProposalDraft, type AssistantSessionTool, type AssistantProposalTool } from "./plugins/plugin.js";
import { assistantProposalParts } from "./typed-proposals.js";
import { ASSISTANT_TOOL_NAMESPACE, assistantToolRegistry } from "./plugins/registry.js";
import { failurePatternReply } from "./plugins/failure-patterns/index.js";
import { AssistantWorkflowFactsError, type AssistantWorkflowFacts } from "./plugins/workflows/facts.js";
import { ASSISTANT_PROVIDER_EFFORTS, type AssistantModelPreference } from "../../models/config/assistant-model-preference.js";
import { ASSISTANT_CHAIN_TOOL } from "./chains.js";
import { requestedWorkflows, workflowArgument, workflowQuestion } from "./workflow-selection.js";
import { prepareSeparationsCrossCheck } from "./separations-cross-check.js";
import type { AssistantM1ServiceOptions } from "./service.js";
import {
  AssistantInferenceFenceError, AssistantModelChangedError, closure, toolRefusalCode, proposalTurn, type Turn,
  type ActiveTurn,
} from "./turn-state.js";

class AssistantWorkflowSelectionError extends AssistantToolRefusal {
  constructor(readonly detail: string, readonly ask: boolean) { super("ASSISTANT_PROPOSAL_REFUSED"); }
}
const MAX_MODEL_CALLS = 8, MAX_TOOL_OUTPUT_BYTES = 16_000;
function keepStartedSessions(turn: Turn, sessions: readonly AssistantReplyPart[], assertCurrent: () => void): Turn {
  if ("parts" in turn || "edit" in turn || sessions.length === 0) return turn;
  const reason = "reason" in turn ? turn.reason : "ASSISTANT_RESPONSE_INCOMPLETE";
  const text = ("reason" in turn ? turn.refusalText : undefined) ?? ASSISTANT_FAILURES[reason];
  return { modelText: `Started ${String(sessions.length)} read-only session(s), then the reply failed: ${text}`, assertCurrent,
    parts: [assistantFailurePart(ErrorCatalogCodeSchema.parse(reason), text), ...sessions] };
}

function modelRefusal(reason: AssistantFailureCode, error: unknown): Turn {
  if (reason === "ASSISTANT_USAGE_LIMIT" && error instanceof ChatGptAccountError && error.resetAtSeconds !== undefined) {
    const reset = new Date(error.resetAtSeconds * 1_000).toISOString().replace("T", " ").replace(".000Z", " UTC");
    return { reason, refusalText: `ChatGPT usage limit reached. Try again at ${reset}.` };
  }
  return { reason };
}

type Assemble = (ctx: ActiveTurn, facts: AssistantWorkflowFacts, chosen: string | undefined, prompt: string | undefined) =>
  { code: "ASSISTANT_ATTACHMENT_TOO_LARGE" | "ASSISTANT_CHAT_FULL" } | { input: AssistantInputItem[]; selectedRun: { runId: string } | undefined };
type Output = AssistantInferenceResult["output"][number];
type Call = Extract<Output, { type: "function_call" }>;
type Message = Extract<Output, { type: "message" }>;
type HistoryFull = (input: readonly AssistantInputItem[]) => boolean;

function workflowChoices(masked: string, facts: AssistantWorkflowFacts, sessionParts: AssistantReplyPart[], assertAuthority: () => void) {
  const choices = requestedWorkflows(masked, facts.facts), chosen = choices.length === 1 ? choices[0] : undefined;
  const ordered = /\b(?:then|followed by)\b/iu.test(masked) && !/\bor\b/iu.test(masked);
  const question = () => new AssistantWorkflowSelectionError(workflowQuestion(choices), true);
  const clarification = (text: string): Turn => ({ modelText: text, parts: [{ kind: "text", runs: [{ kind: "plain", text }] }, ...sessionParts], assertCurrent: assertAuthority });
  const selectWorkflow = (value: string) => {
    if (choices.length === 0) return value;
    if (chosen === undefined) throw question();
    if (workflowArgument(value, facts.facts) !== chosen.id) {
      throw new AssistantWorkflowSelectionError(`The operator requested ${chosen.label}. Use workflow ID ${chosen.id}.`, false);
    }
    return chosen.id;
  };
  const selectChainWorkflow = (value: string, kind: "session" | "start") => {
    if (choices.length === 0) return value;
    const id = workflowArgument(value, facts.facts);
    if (id === undefined || (choices.length > 1 && !ordered)) throw question();
    if ((kind === "session" || id === "person-lookup" || id === "ucpath-check" || choices.some(choice => choice.id === "ucpath-check"))
      && !choices.some(choice => choice.id === id)) throw question();
    return id;
  };
  return { choices, chosen, ordered, clarification, selectWorkflow, selectChainWorkflow };
}

function modelContext(ctx: ActiveTurn) {
  const { assertCurrent, options, request, table } = ctx;
  assertCurrent();
  const reads = options.tools();
  if (reads.plugins.some(plugin => plugin.tools.some(tool => tool.kind === "session" ? reads.sessions === undefined
    : tool.kind === "proposal" ? options.proposals === undefined
      : tool.kind === "change" && (options.atomic === undefined || typeof tool.change !== "function")))) return { early: { reason: "ASSISTANT_UNAVAILABLE" } as const };
  let facts: AssistantWorkflowFacts;
  try { facts = options.facts(); } catch (error) {
    if (closure(error)) throw error;
    const workflow = error instanceof AssistantWorkflowFactsError ? error.workflowId ?? "unknown-workflow" : "unclassified-failure";
    emitFaultWithCauses(options.debugEvents, undefined, error, { category: "http", area: "assistant-context",
      reason: /^[a-z0-9-]+$/u.test(workflow) ? workflow : "unknown-workflow", code: "ASSISTANT_CONTEXT_UNAVAILABLE" });
    return { early: { reason: "ASSISTANT_CONTEXT_UNAVAILABLE" } as const };
  }
  const crossCheck = prepareSeparationsCrossCheck(options.crossCheck, request.message, table);
  if (crossCheck !== undefined && "parts" in crossCheck) return { early: { ...crossCheck, assertCurrent } };
  const registry = assistantToolRegistry(crossCheck === undefined ? reads.plugins : [{ domain: "sessions",
    tools: reads.plugins.flatMap(plugin => plugin.tools.filter(tool => tool.name === "start_session")) }]);
  return { ready: { reads, facts, registry, crossCheck } };
}

type Ready = NonNullable<ReturnType<typeof modelContext>["ready"]>;
type Authority = Awaited<ReturnType<AssistantM1ServiceOptions["account"]["listAssistantModels"]>>["authority"];
function modelTools(ctx: ActiveTurn, ready: Ready, setup: { sessionParts: AssistantReplyPart[]; authority: Authority; assemble: Assemble }) {
  const { options, assertCurrent, masked, signal, table, acceptance, approvalMode, conversationId, assertOwner, modelCurrent } = ctx;
  const { reads, facts, crossCheck } = ready;
  const { sessionParts, authority, assemble } = setup;
  const assertAuthority = () => { assertCurrent(); if (!options.account.revalidateAuthority(authority)) throw new AssistantModelChangedError(); };
  const selection = workflowChoices(masked, facts, sessionParts, assertAuthority);
  const { chosen, selectWorkflow } = selection;
  const assembled = assemble(ctx, facts, chosen?.id, crossCheck?.prompt);
  if ("code" in assembled) return { code: assembled.code };
  const { input, selectedRun } = assembled;
  const outcomes = new Map<string, Readonly<{ output: string; code?: AssistantFailureCode }>>(), callIds = new Set<string>(), unrecovered = new Map<string, AssistantFailureCode>();
  const startedLinks = new Map<string, ServerReplyBinding>();
  const startSession = async (tool: AssistantSessionTool, parameters: unknown) => {
    if (reads.sessions === undefined) throw new AssistantToolRefusal("ASSISTANT_UNAVAILABLE");
    const request = tool.request(parameters, context);
    ctx.effectful = true;
    const runs = await reads.sessions.start(acceptance.acceptedTurn, request, { approvalMode, signal, assertCurrent: assertAuthority });
    sessionParts.push(...runs.map(run => assistantSessionPart(run, workflowLabel(run.envelope.workflow))));
    return { runs: runs.map(run => {
      const { runId, enqueuedAt } = run.envelope;
      const value = options.startedRunLabel?.(run) ?? options.runReferenceLabel(runId, run.version);
      const reference = table.issue("R", runId, value, { expand: runId, version: run.version });
      startedLinks.set(reference, { kind: "target", reference, entry: table.resolve(reference, ["R"]), value, run,
        target: { kind: "run", runId, day: searchPartitionDay(new Date(enqueuedAt)), section: "logs" } });
      return reference;
    }) };
  };
  let proposal: AssistantProposalDraft | undefined;
  const propose = async (tool: AssistantProposalTool, parameters: JsonValue) => {
    if (proposal !== undefined) throw new AssistantToolRefusal("ASSISTANT_PROPOSAL_REFUSED");
    proposal = await tool.prepare(parameters, { ...context, selectWorkflow });
    return { status: proposal.failure !== undefined ? "blocked" : proposal.rows.length === 0 ? "all-skipped" : "awaiting-yes", count: proposal.rows.length };
  };
  const workflowLabel = (id: string) => facts.facts.find(entry => entry.id === id)?.label ?? id;
  const context = { signal, references: table, actorId: options.actorId, conversationId, operatorText: masked, assertCurrent: assertAuthority,
    acceptedTurn: acceptance.acceptedTurn, editReads: new Map<string, string>(), ...(selectedRun === undefined ? {} : { selectedRunId: selectedRun.runId }),
    assertRetainedCurrent: () => { assertOwner(); modelCurrent(); if (!options.account.revalidateAuthority(authority)) throw new AssistantModelChangedError(); } };
  return { tools: { ...ready, ...selection, ctx, sessionParts, assertAuthority, input, outcomes, callIds, unrecovered, startedLinks,
    startSession, propose, context, get proposal() { return proposal; } } };
}

type Tools = NonNullable<ReturnType<typeof modelTools>["tools"]>;

async function modelReply(tools: Tools, messages: Message[]): Promise<Turn> {
  const { crossCheck, unrecovered, context, assertAuthority, choices, ordered, proposal, clarification, reads, startedLinks, sessionParts } = tools;
  const { table, acceptance } = tools.ctx;
  if (messages.length !== 1 || crossCheck !== undefined) return { reason: "ASSISTANT_INVALID" };
  const reason = unrecovered.values().next().value;
  if (reason !== undefined) return { reason };
  const report = failurePatternReply(context);
  if (report !== undefined) return { ...report, assertCurrent: assertAuthority };
  if (choices.length > 1 && !ordered && proposal === undefined) return clarification(workflowQuestion(choices));
  const modelText = messages[0].content.map(part => part.text).join("");
  const bindings = await reads.bindings(table, acceptance.acceptedTurn);
  assertAuthority();
  const navigation = assistantNavigation(context);
  return { modelText, parts: [...resolveAssistantReply(modelText, table, [...bindings.filter(binding => !startedLinks.has(binding.reference)), ...startedLinks.values()]), ...sessionParts,
    ...(proposal === undefined ? [] : assistantProposalParts(proposal))], assertCurrent: assertAuthority, ...(proposal === undefined ? {} : { proposal }),
    ...(navigation === undefined ? {} : { navigation }) };
}

function parseCall(tools: Tools, call: Call) {
  const { registry, callIds, context, proposal, sessionParts } = tools;
  const tool = call.namespace === ASSISTANT_TOOL_NAMESPACE ? registry.tools.find(entry => entry.name === call.name) : undefined;
  if (tool === undefined || callIds.has(call.call_id)) return undefined;
  if (tool.kind !== "read" && tool.kind !== "session" && tool.kind !== "proposal" && tool.kind !== "change") return undefined;
  if (tool.name === "report_failure_patterns" && (proposal !== undefined || sessionParts.length > 0 || assistantNavigation(context) !== undefined)) return undefined;
  callIds.add(call.call_id);
  const argumentsValue = JsonValueSchema.parse(JSON.parse(call.arguments)), parameters = JsonValueSchema.parse(tool.parameters.parse(argumentsValue));
  if (canonicalJsonStringify(parameters) !== canonicalJsonStringify(argumentsValue)) return undefined;
  return { tool, parameters };
}

type ParsedCall = NonNullable<ReturnType<typeof parseCall>>;

async function proposeChain(tools: Tools, parameters: JsonValue): Promise<Turn> {
  const { ctx, proposal, sessionParts, unrecovered, context, selectChainWorkflow, assertAuthority, clarification } = tools;
  const { options, acceptance, signal, operatorStop, assertRetained } = ctx;
  if (options.chains === undefined || proposal !== undefined || sessionParts.length > 0 || unrecovered.size > 0) return { reason: "ASSISTANT_PROPOSAL_REFUSED" };
  ctx.effectful = true;
  try {
    const progress = await options.chains.propose(parameters, acceptance, context, selectChainWorkflow);
    if (signal.reason === operatorStop) return { parts: progress.parts, modelText: progress.modelText, assertCurrent: assertRetained };
    return { ...progress, assertCurrent: assertAuthority };
  } catch (error) { if (error instanceof AssistantWorkflowSelectionError && error.ask) return clarification(error.detail); throw error; }
}

async function invokeTool(tools: Tools, call: Call, parsed: ParsedCall): Promise<Turn | undefined> {
  const { tool, parameters } = parsed;
  const { crossCheck, ctx, reads, assertAuthority, context, proposal, sessionParts } = tools;
  const { acceptance, signal, operatorStop, assertRetained, crossChecks, conversationId } = ctx;
  if (crossCheck !== undefined) {
    ctx.effectful = true;
    const report = await crossCheck.execute(parameters, { accepted: acceptance.acceptedTurn, start: reads.sessions?.start, signal,
      stopped: () => signal.reason === operatorStop, assertOwner: assertRetained, assertCurrent: assertAuthority,
      progress: read => { if (read === undefined) crossChecks.delete(conversationId); else crossChecks.set(conversationId, read); } });
    return { ...report, assertCurrent: signal.reason === operatorStop ? assertRetained : assertAuthority };
  }
  if (tool.name === ASSISTANT_CHAIN_TOOL) return proposeChain(tools, parameters);
  if (tool.kind === "change") {
    if (proposal !== undefined || sessionParts.length > 0) return { reason: "ASSISTANT_EDIT_REFUSED" };
    ctx.effectful = true;
    return { edit: await tool.change(parameters, context) };
  }
  return readTool(tools, call, tool, parameters);
}

async function dispatchRead(tools: Tools, tool: Exclude<ParsedCall["tool"], { kind: "change" }>, parameters: JsonValue, session: { workflow: string } | undefined) {
  const { selectWorkflow, startSession, propose, context, assertAuthority } = tools;
  const dispatchParameters = session === undefined ? parameters : { ...session, workflow: selectWorkflow(session.workflow) };
  const output = canonicalJsonStringify(JsonValueSchema.parse(tool.output.parse(tool.kind === "session" ? await startSession(tool, dispatchParameters)
    : tool.kind === "proposal" ? await propose(tool, parameters) : await tool.invoke(parameters, context))));
  assertAuthority();
  if (Buffer.byteLength(output) > MAX_TOOL_OUTPUT_BYTES) throw new AssistantToolRefusal("ASSISTANT_LIMIT");
  return output;
}

async function readTool(tools: Tools, call: Call, tool: Exclude<ParsedCall["tool"], { kind: "change" }>, parameters: JsonValue): Promise<Turn | undefined> {
  const { choices, facts, outcomes, clarification } = tools;
  const session = tool.kind === "session" && choices.length > 0 ? z.looseObject({ workflow: z.string() }).parse(parameters) : undefined;
  const key = canonicalJsonStringify({ name: tool.name, arguments: session === undefined ? parameters
    : { ...session, workflow: workflowArgument(session.workflow, facts.facts) ?? session.workflow } });
  let outcome = outcomes.get(key);
  if (outcome === undefined) {
    try {
      const output = await dispatchRead(tools, tool, parameters, session);
      outcome = { output };
    } catch (error) {
      if (error instanceof AssistantWorkflowSelectionError && error.ask) return clarification(error.detail);
      const code = toolRefusalCode(error);
      if (code === undefined) throw error;
      const text = error instanceof AssistantWorkflowSelectionError ? error.detail : ASSISTANT_FAILURES[code];
      outcome = { code, output: canonicalJsonStringify({ error: code, text }) };
    }
    outcomes.set(key, outcome);
  }
  return recordOutput(tools, call, outcome);
}

function recordOutput(tools: Tools, call: Call, outcome: { code?: AssistantFailureCode; output: string }): Turn | undefined {
  const { unrecovered, proposal, assertAuthority, sessionParts, input } = tools;
  if (outcome.code === undefined) unrecovered.delete(call.name);
  else if (!unrecovered.has(call.name)) unrecovered.set(call.name, outcome.code);
  if (outcome.code === undefined && proposal !== undefined && (proposal.reply !== undefined || proposal.failure !== undefined || proposal.skipped !== undefined)) {
    const reason = unrecovered.values().next().value;
    return reason === undefined ? proposalTurn(proposal, assertAuthority, sessionParts) : { reason };
  }
  input.push({ type: "function_call_output", call_id: call.call_id, namespace: call.namespace, name: call.name,
    ...(call.caller === undefined ? {} : { caller: call.caller }), output: outcome.output });
  return undefined;
}

async function infer(tools: Tools, historyFull: HistoryFull, preference: AssistantModelPreference): Promise<Turn> {
  const { input, assertAuthority, registry, context } = tools;
  const { options, calls, signal, assertCurrent } = tools.ctx;
  const { slug: model, effort } = preference;
  for (let step = 0; step < MAX_MODEL_CALLS; step++) {
    assertAuthority();
    if (historyFull(input)) return { reason: "ASSISTANT_LIMIT" };
    const slot = calls.length; calls.push(undefined);
    const turn = AssistantInferenceResultSchema.parse(await options.account.inferAssistant({ model, reasoning: { effort: ASSISTANT_PROVIDER_EFFORTS[effort] }, input, tools: [registry.namespace] }, signal, recordedQuota => {
      try {
        if (recordedQuota) assertCurrent();
        else assertAuthority();
      } catch (error) { if (closure(error)) throw error; throw new AssistantInferenceFenceError(error); }
    }));
    calls[slot] = turn.usage;
    assertAuthority();
    if (turn.model !== model) return { reason: "ASSISTANT_INVALID" };
    input.push(...turn.output);
    const toolCalls = turn.output.filter(item => item.type === "function_call"), messages = turn.output.filter(item => item.type === "message");
    if (toolCalls.length === 0) return modelReply(tools, messages);
    if (toolCalls.length !== 1 || messages.length !== 0) return { reason: "ASSISTANT_INVALID" };
    if (failurePatternReply(context) !== undefined) return { reason: "ASSISTANT_INVALID" };
    const call = toolCalls[0], parsed = parseCall(tools, call);
    if (parsed === undefined) return { reason: "ASSISTANT_INVALID" };
    const result = await invokeTool(tools, call, parsed);
    if (result !== undefined) return result;
  }
  return { reason: "ASSISTANT_LIMIT" };
}

async function modelTurn(ctx: ActiveTurn, sessionParts: AssistantReplyPart[], assemble: Assemble, historyFull: HistoryFull): Promise<Turn> {
  const { options, signal, assertCurrent, selected, operatorStop, failure } = ctx;
  try {
    const prepared = modelContext(ctx);
    if (prepared.early !== undefined) return prepared.early;
    const { catalog, authority } = await options.account.listAssistantModels(signal);
    assertCurrent();
    if (!options.account.revalidateAuthority(authority)) throw new AssistantModelChangedError();
    const { slug: model } = selected.preference;
    if (!catalog.models.some(entry => entry.slug === model)) return { reason: "ASSISTANT_MODEL_UNAVAILABLE" };
    const result = modelTools(ctx, prepared.ready, { sessionParts, authority, assemble });
    if (result.tools === undefined) return { reason: result.code };
    return await infer(result.tools, historyFull, selected.preference);
  } catch (error) {
    if (signal.reason === operatorStop && !closure(error) && (!ctx.effectful || sessionParts.length > 0)) return { reason: "ASSISTANT_CANCELLED" };
    if (error instanceof ChatGptDeliveryUncertainError) return { uncertain: true };
    return modelRefusal(failure(error, signal), error);
  }
}

export async function runModelTurn(ctx: ActiveTurn, assemble: Assemble, historyFull: HistoryFull): Promise<Turn> {
  const { signal, operatorStop, assertRetained, assertCurrent } = ctx;
  const sessionParts: AssistantReplyPart[] = [];
  const turn = await modelTurn(ctx, sessionParts, assemble, historyFull);
  return keepStartedSessions(turn, sessionParts, signal.reason === operatorStop ? assertRetained : assertCurrent);
}
