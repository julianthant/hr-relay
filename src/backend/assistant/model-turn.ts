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
import { ASSISTANT_PROVIDER_EFFORTS } from "../../models/config/assistant-model-preference.js";
import { ASSISTANT_CHAIN_TOOL } from "./chains.js";
import { workflowArgument, workflowQuestion, workflowRequest, type WorkflowRequest } from "./workflow-selection.js";
import { prepareSeparationsCrossCheck } from "./separations-cross-check.js";
import type { CheckTurn } from "./check-batch.js";
import { prepareWorksheetCheck } from "./worksheet-check.js";
import type { AssistantM1ServiceOptions } from "./service.js";
import { carriedCallIds, interruptible, nextMessage, type Handover, type InputRules, type SelectedRun } from "./turn-steering.js";
import {
  AssistantInferenceFenceError, AssistantModelChangedError, closure, MAX_MODEL_CALLS, MAX_TOOL_OUTPUT_BYTES, toolRefusalCode, proposalTurn, startedSessionsText,
  type ActiveTurn, type Turn,
} from "./turn-state.js";

class AssistantWorkflowSelectionError extends AssistantToolRefusal {
  constructor(readonly detail: string, readonly ask: boolean) { super("ASSISTANT_PROPOSAL_REFUSED"); }
}
const REPLY_TOOLS: ReadonlySet<string> = new Set(["navigate", "report_failure_patterns"]);
function keepStartedSessions(turn: Turn, sessions: readonly AssistantReplyPart[], assertCurrent: () => void): Turn {
  if ("parts" in turn || "edit" in turn || sessions.length === 0) return turn;
  const reason = "reason" in turn ? turn.reason : "ASSISTANT_RESPONSE_INCOMPLETE";
  const text = ("reason" in turn ? turn.refusalText : undefined) ?? ASSISTANT_FAILURES[reason];
  return { modelText: `${startedSessionsText(sessions.length)}, then the reply failed: ${text}`, assertCurrent,
    parts: [assistantFailurePart(ErrorCatalogCodeSchema.parse(reason), text), ...sessions] };
}

function modelRefusal(reason: AssistantFailureCode, error: unknown): Turn {
  if (reason === "ASSISTANT_USAGE_LIMIT" && error instanceof ChatGptAccountError && error.resetAtSeconds !== undefined) {
    const reset = new Date(error.resetAtSeconds * 1_000).toISOString().replace("T", " ").replace(".000Z", " UTC");
    return { reason, refusalText: `ChatGPT usage limit reached. Try again at ${reset}.` };
  }
  return { reason };
}

export type Assemble = (ctx: ActiveTurn, facts: AssistantWorkflowFacts, chosen: string | undefined, prompt: string | undefined) =>
  { code: "ASSISTANT_ATTACHMENT_TOO_LARGE" | "ASSISTANT_CHAT_FULL" } | { input: AssistantInputItem[]; selectedRun: SelectedRun | undefined };
type Output = AssistantInferenceResult["output"][number];
type Call = Extract<Output, { type: "function_call" }>;
type Message = Extract<Output, { type: "message" }>;
export type ToolOutcome = Readonly<{ output: string; code?: AssistantFailureCode; starts?: boolean }>;
export type HistoryFull = (input: readonly AssistantInputItem[], spareBytes?: number) => boolean;

function workflowChoices({ choices, ordered }: WorkflowRequest, facts: AssistantWorkflowFacts, sessionParts: AssistantReplyPart[], assertAuthority: () => void) {
  const chosen = choices.length === 1 ? choices[0] : undefined;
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

function worksheetCheck(ctx: ActiveTurn) {
  const { check, checks, conversationId, options, owner, request: { worksheet }, table } = ctx;
  if (check?.kind === "follow-up" || check?.kind === "confirmed") ctx.effectful = true;
  return prepareWorksheetCheck(options.crossCheck, check, table, { worksheet, retain(memory) { checks.retain(conversationId, owner, memory); },
    began() { ctx.checkStage = "checking"; } });
}

const recordLookups = (ctx: ActiveTurn, start: CheckTurn["start"]): CheckTurn["start"] => start === undefined ? undefined : (...args) => {
  ctx.checkStage = "lookups";
  return start(...args);
};

function modelContext(ctx: ActiveTurn) {
  const { assertCurrent, options, request, table } = ctx;
  assertCurrent();
  const reads = options.tools(ctx.approvalMode);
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
  const crossCheck = prepareSeparationsCrossCheck(options.crossCheck, request.message, table) ?? worksheetCheck(ctx);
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
  const selection = workflowChoices(ctx.carry?.workflows ?? workflowRequest(masked, facts.facts), facts, sessionParts, assertAuthority);
  const { chosen, selectWorkflow } = selection;
  const assembled = assemble(ctx, facts, chosen?.id, crossCheck?.prompt);
  if ("code" in assembled) return { code: assembled.code };
  const { input, selectedRun } = assembled, firstStep = input.length;
  const outcomes = new Map<string, ToolOutcome>(ctx.carry?.outcomes), unshown = new Set<string>(), callIds = new Set(carriedCallIds(ctx.carry));
  const startedCalls = new Set<string>(), unrecovered = new Map<string, AssistantFailureCode>(ctx.carry?.unrecovered);
  const startedLinks = new Map<string, ServerReplyBinding>(ctx.carry?.startedLinks);
  const startSession = async (tool: AssistantSessionTool, parameters: unknown, key: string) => {
    if (reads.sessions === undefined) throw new AssistantToolRefusal("ASSISTANT_UNAVAILABLE");
    const request = tool.request(parameters, context);
    ctx.effectful = true;
    const runs = await reads.sessions.start(acceptance.acceptedTurn, request, { approvalMode, signal, assertCurrent: assertAuthority });
    startedCalls.add(key);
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
  const context = { signal, references: table, actorId: options.actorId, conversationId, operatorText: masked, screen: ctx.request.screen, assertCurrent: assertAuthority,
    pdfChoiceSource: ctx.pdfChoiceSource, acceptedTurn: acceptance.acceptedTurn, editReads: new Map<string, string>(), ...(selectedRun === undefined ? {} : { selectedRunId: selectedRun.runId }),
    assertRetainedCurrent: () => { assertOwner(); modelCurrent(); if (!options.account.revalidateAuthority(authority)) throw new AssistantModelChangedError(); } };
  return { tools: { ...ready, ...selection, ctx, sessionParts, assertAuthority, authority, input, firstStep, selectedRun, outcomes, unshown, callIds, startedCalls, unrecovered, startedLinks,
    startSession, propose, context, get proposal() { return proposal; } } };
}

export type Tools = NonNullable<ReturnType<typeof modelTools>["tools"]>;

function completed(done: Turn) {
  return { kind: "done" as const, done };
}

function modelReply(tools: Tools, messages: Message[]) {
  const { crossCheck, unrecovered, context, assertAuthority, choices, ordered, proposal, clarification } = tools;
  if (messages.length !== 1 || crossCheck !== undefined) return completed({ reason: "ASSISTANT_INVALID" });
  const reason = unrecovered.values().next().value;
  if (reason !== undefined) return completed({ reason });
  const report = failurePatternReply(context);
  if (report !== undefined) return completed({ ...report, assertCurrent: assertAuthority });
  if (choices.length > 1 && !ordered && proposal === undefined) return completed(clarification(workflowQuestion(choices)));
  return { kind: "message" as const, modelText: messages[0].content.map(part => part.text).join("") };
}

function boundReply(tools: Tools, modelText: string, bindings: readonly ServerReplyBinding[]): Turn {
  const { assertAuthority, context, startedLinks, sessionParts, proposal, ctx: { table } } = tools;
  assertAuthority();
  const navigation = assistantNavigation(context);
  const served = [...sessionParts, ...(proposal === undefined ? [] : assistantProposalParts(proposal))];
  const facts = [...bindings.filter(binding => !startedLinks.has(binding.reference)), ...startedLinks.values()];
  return { modelText, parts: [...resolveAssistantReply(modelText, table, facts, served), ...served], assertCurrent: assertAuthority, ...(proposal === undefined ? {} : { proposal }),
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

function toolAction(tools: Tools, call: Call, { tool, parameters }: ParsedCall) {
  const { crossCheck, ctx, reads, assertAuthority, context, proposal, sessionParts, unrecovered, selectChainWorkflow } = tools;
  const { acceptance, signal, operatorStop, assertRetained, options } = ctx;
  if (crossCheck !== undefined) {
    ctx.effectful = true;
    const report = crossCheck.execute(parameters, { accepted: acceptance.acceptedTurn, start: recordLookups(ctx, reads.sessions?.start), signal,
      stopped: () => signal.reason === operatorStop, assertOwner: assertRetained, assertCurrent: assertAuthority });
    return { kind: "report" as const, report };
  }
  if (tool.name === ASSISTANT_CHAIN_TOOL) {
    if (options.chains === undefined || proposal !== undefined || sessionParts.length > 0 || unrecovered.size > 0)
      return completed({ reason: "ASSISTANT_PROPOSAL_REFUSED" });
    ctx.effectful = true;
    return { kind: "chain" as const, progress: options.chains.propose(parameters, acceptance, context, selectChainWorkflow) };
  }
  if (tool.kind === "change") {
    if (proposal !== undefined || sessionParts.length > 0) return completed({ reason: "ASSISTANT_EDIT_REFUSED" });
    ctx.effectful = true;
    return { kind: "change" as const, edit: tool.change(parameters, context) };
  }
  return readAction(tools, call, tool, parameters);
}

function sessionKey(tool: AssistantSessionTool, parameters: Record<string, unknown>, { context, reads }: Tools) {
  try {
    const request = tool.request(parameters, context);
    return reads.sessions?.compare(request) ?? request;
  }
  catch (error) {
    if (toolRefusalCode(error) === "ASSISTANT_READ_STALE") return parameters;
    throw error;
  }
}

function readAction(tools: Tools, call: Call, tool: Exclude<ParsedCall["tool"], { kind: "change" }>, parameters: JsonValue) {
  const { facts, outcomes, selectWorkflow, startSession, propose, context, assertAuthority } = tools;
  const session = tool.kind === "session" ? z.looseObject({ workflow: z.string() }).parse(parameters) : undefined;
  const args = tool.kind === "session" && session !== undefined
    ? sessionKey(tool, { ...session, workflow: workflowArgument(session.workflow, facts.facts) ?? session.workflow }, tools) : parameters;
  const key = canonicalJsonStringify({ name: tool.name, arguments: args });
  function validate(value: unknown) {
    const output = canonicalJsonStringify(JsonValueSchema.parse(tool.output.parse(value)));
    assertAuthority();
    if (Buffer.byteLength(output) > MAX_TOOL_OUTPUT_BYTES) throw new AssistantToolRefusal("ASSISTANT_LIMIT");
    return { output };
  }
  function invoke() {
    const dispatchParameters = session === undefined ? parameters : { ...session, workflow: selectWorkflow(session.workflow) };
    return tool.kind === "session" ? startSession(tool, dispatchParameters, key)
      : tool.kind === "proposal" ? propose(tool, parameters) : tool.invoke(parameters, context);
  }
  return { kind: "read" as const, call, key, cached: outcomes.get(key), invoke, validate, starts: tool.kind === "session",
    shownInReply: tool.kind === "proposal" || REPLY_TOOLS.has(tool.name) };
}

function readFailure(error: unknown) {
  if (error instanceof AssistantWorkflowSelectionError && error.ask) throw error;
  const code = toolRefusalCode(error);
  if (code === undefined) throw error;
  const text = error instanceof AssistantWorkflowSelectionError ? error.detail : ASSISTANT_FAILURES[code];
  return { code, output: canonicalJsonStringify({ error: code, text }) };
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

function requestInference(tools: Tools, historyFull: HistoryFull) {
  const { input, assertAuthority, authority, registry } = tools;
  const { options, calls, assertCurrent, selected } = tools.ctx;
  const { slug: model, effort } = selected.preference;
  assertAuthority();
  if (historyFull(input)) return;
  const slot = calls.length;
  calls.push(undefined);
  const body = { model, reasoning: { effort: ASSISTANT_PROVIDER_EFFORTS[effort] }, input, tools: [registry.namespace] };
  const infer = (signal: AbortSignal) => options.account.inferAssistant(body, signal, recordedQuota => {
    try {
      if (recordedQuota) assertCurrent();
      else assertAuthority();
    } catch (error) { if (closure(error)) throw error; throw new AssistantInferenceFenceError(error); }
  }, authority);
  return { infer, slot, model };
}

function nextAction(tools: Tools, request: { slot: number; model: string }, response: AssistantInferenceResult) {
  const turn = AssistantInferenceResultSchema.parse(response);
  tools.ctx.calls[request.slot] = turn.usage;
  tools.assertAuthority();
  const invalid = completed({ reason: "ASSISTANT_INVALID" });
  if (turn.model !== request.model) return invalid;
  tools.input.push(...turn.output);
  const calls = turn.output.filter(item => item.type === "function_call"), messages = turn.output.filter(item => item.type === "message");
  if (calls.length === 0) return modelReply(tools, messages);
  if (calls.length !== 1 || messages.length !== 0 || failurePatternReply(tools.context) !== undefined) return invalid;
  const call = calls[0], parsed = parseCall(tools, call);
  return parsed === undefined ? invalid : toolAction(tools, call, parsed);
}

function availableTools(ctx: ActiveTurn, ready: Ready, setup: { sessionParts: AssistantReplyPart[]; assemble: Assemble },
  { catalog, authority }: Awaited<ReturnType<AssistantM1ServiceOptions["account"]["listAssistantModels"]>>) {
  ctx.assertCurrent();
  if (!ctx.options.account.revalidateAuthority(authority)) throw new AssistantModelChangedError();
  if (!catalog.models.some(entry => entry.slug === ctx.selected.preference.slug)) return { code: "ASSISTANT_MODEL_UNAVAILABLE", tools: undefined } as const;
  return modelTools(ctx, ready, { ...setup, authority });
}

function modelError(ctx: ActiveTurn, error: unknown, sessionParts: AssistantReplyPart[], tools: Tools | undefined): Turn {
  const { signal, operatorStop, failure } = ctx;
  if (error instanceof AssistantWorkflowSelectionError && error.ask && tools !== undefined) return tools.clarification(error.detail);
  if (signal.reason === operatorStop && !closure(error) && (!ctx.effectful || sessionParts.length > 0)) return { reason: "ASSISTANT_CANCELLED" };
  if (error instanceof ChatGptDeliveryUncertainError) return { uncertain: true };
  return modelRefusal(failure(error, signal), error);
}

function chainReply(tools: Tools, progress: Awaited<ReturnType<NonNullable<AssistantM1ServiceOptions["chains"]>["propose"]>>): Turn {
  const { signal, operatorStop, assertRetained } = tools.ctx;
  return signal.reason === operatorStop ? { parts: progress.parts, modelText: progress.modelText, assertCurrent: assertRetained }
    : { ...progress, assertCurrent: tools.assertAuthority };
}

async function preparedTools(ctx: ActiveTurn, sessionParts: AssistantReplyPart[], assemble: Assemble) {
  const prepared = modelContext(ctx);
  if (prepared.early !== undefined) return completed(prepared.early);
  const result = availableTools(ctx, prepared.ready, { sessionParts, assemble }, await ctx.options.account.listAssistantModels(ctx.signal));
  return result.tools === undefined ? completed({ reason: result.code }) : { kind: "ready" as const, tools: result.tools };
}

function nextRequest(tools: Tools, step: number, rules: InputRules) {
  const joined = nextMessage(tools, step, rules);
  if (joined !== undefined) return { kind: "done" as const, done: joined };
  const request = requestInference(tools, rules.historyFull);
  return request === undefined ? completed({ reason: "ASSISTANT_LIMIT" }) : { kind: "request" as const, ...request, takesMessages: tools.crossCheck === undefined };
}

function recordOutcome(tools: Tools, action: ReturnType<typeof readAction>, outcome: ToolOutcome): Turn | undefined {
  if (action.cached === undefined) tools.outcomes.set(action.key, action.starts ? { ...outcome, starts: true } : outcome);
  if (action.shownInReply && outcome.code === undefined) tools.unshown.add(action.call.call_id);
  return recordOutput(tools, action.call, outcome);
}

const reportCurrent = ({ ctx: { signal, operatorStop, assertRetained }, assertAuthority }: Tools) =>
  signal.reason === operatorStop ? assertRetained : assertAuthority;

async function modelTurn(ctx: ActiveTurn, sessionParts: AssistantReplyPart[], rules: InputRules): Promise<Turn | Handover> {
  let tools: Tools | undefined;
  try {
    const prepared = await preparedTools(ctx, sessionParts, rules.assemble);
    if (prepared.kind === "done") return prepared.done;
    tools = prepared.tools;
    for (let step = 0; ctx.calls.length < MAX_MODEL_CALLS;) {
      const request = nextRequest(tools, step, rules);
      if (request.kind === "done") return request.done;
      const result = await interruptible(ctx, request);
      if (result.state === "interrupted") continue;
      step++;
      const action = nextAction(tools, request, result.response);
      if (action.kind === "done") return action.done;
      if (action.kind === "message") return boundReply(tools, action.modelText, await tools.reads.bindings(ctx.table, ctx.acceptance.acceptedTurn));
      if (action.kind === "report") return { ...await action.report, assertCurrent: reportCurrent(tools) };
      if (action.kind === "chain") return chainReply(tools, await action.progress);
      if (action.kind === "change") return { edit: await action.edit };
      let outcome: ToolOutcome;
      try { outcome = action.cached ?? action.validate(await action.invoke()); }
      catch (error) { outcome = readFailure(error); }
      const reply = recordOutcome(tools, action, outcome);
      if (reply !== undefined) return reply;
    }
    return { reason: "ASSISTANT_LIMIT" };
  } catch (error) { return modelError(ctx, error, sessionParts, tools); }
}

export async function runModelTurn(ctx: ActiveTurn, rules: InputRules): Promise<Turn | Handover> {
  const { signal, operatorStop, assertRetained, assertCurrent } = ctx;
  const sessionParts: AssistantReplyPart[] = [];
  const turn = await modelTurn(ctx, sessionParts, rules);
  if ("next" in turn) return turn;
  return keepStartedSessions(turn, sessionParts, signal.reason === operatorStop ? assertRetained : assertCurrent);
}
