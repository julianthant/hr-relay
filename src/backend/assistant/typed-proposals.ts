import { randomUUID } from "node:crypto";
import { z } from "zod";
import { ASSISTANT_START_ROWS_MAX, AssistantAcceptedTurnSchema, AssistantProposalSnapshotSchema, assistantProposalDigest, type AssistantAcceptedTurn, type AssistantInline, type AssistantM1ConversationView, type AssistantProposalRecord, type AssistantProposalRow, type AssistantProposalSnapshot, type AssistantReplyPart } from "../../models/dashboard/assistant.js";
import type { RerunValuesResponse } from "../../models/dashboard/rerun-values.js";
import { ERROR_CATALOG } from "../../models/failures/error-catalog.js";
import type { AssistantCommandAttributionSchema, CommandRequest, CommandResult } from "../../rules/commands/commands.js";
import { IsoInstantSchema } from "../../rules/identity/ids.js";
import type { Clock } from "../../rules/time/clock.js";
import type { AnyWorkflowDescriptor } from "../../workflow-kit/workflow.js";
import { EmergencyContactInputSchema } from "../../models/workflows/emergency-contact/input.js";
import type { OcrSourceService } from "../runs/commands/ocr-source-service.js";
import type { StartPlanService } from "../runs/commands/start-plan-service.js";
import type { RunRecordService } from "../runs/lifecycle/run-record-service.js";
import { requireTrustRun } from "../runs/trust/run-reader.js";
import type { AssistantM1Attempt, AssistantM1HistoryRepository } from "../storage/sqlite/assistant-history.js";
import type { AssistantProposalRepository } from "../storage/sqlite/assistant-proposals.js";
import type { AssistantChainRepository } from "../storage/sqlite/assistant-chains.js";
import { AssistantAuthorizationError } from "./authorization.js";
import type { AssistantProposalDraft } from "./plugins/plugin.js";
import type { AssistantPluginDeps } from "./plugins/registry.js";
import { assistantFailurePart, assistantSessionPart } from "./replies.js";
import { saveDecisionAnswerReply, type ReadSaveDecision } from "./run-action-proposals.js";
import { guardsStart, proposalDuplicates, proposalSubject, type AssistantProposalGuard } from "./proposal-guard.js";
import { acceptedAnswer, assistantProposalMarks, proposalStep, rowRuns, skippedRuns, PDF_START_WORKFLOWS, rosterMissing } from "./proposal-display.js";
import { refuse, same, type PdfRoster, unreviewedDuplicate, startable } from "./proposal-planning.js";
import { prepareStart } from "./proposal-draft.js";
import { proposalPlugin } from "./proposal-tools.js";
import { type SkippedStart, attribution, createRowCustody, runRow } from "./proposal-execution.js";

export { acceptedAnswer, assistantProposalMarks };
export const FILE_STOP = "Stopped because a newer message changes the files.";

const TYPED_YES = new Set(["yes", "yes file it", "approve", "go ahead", "do it"]);
const normalizedAnswer = (text: string) => text.normalize("NFKC").toLowerCase().replace(/[.,!]/gu, " ").replace(/\s+/gu, " ").trim();
export const isPlainYes = (text: string): boolean => normalizedAnswer(text) === "yes";
export function isTypedYes(text: string, proposal?: AssistantProposalSnapshot): boolean {
  return proposal?.rows.some(({ operation }) => operation.kind === "run-action" && operation.action === "recheck-write")
    ? isPlainYes(text) : TYPED_YES.has(normalizedAnswer(text));
}
export const isIncludeAnyway = (text: string): boolean => normalizedAnswer(text) === "include them anyway";

type ChatMessage = AssistantM1ConversationView["messages"][number];
export function changesFiles(message: ChatMessage | { attachments?: readonly string[] | undefined; attachmentsLeftOut?: true | undefined }): boolean {
  if (message.attachments?.length) return true;
  if (!("payload" in message)) return message.attachmentsLeftOut === true;
  const { recording } = message.payload;
  return recording.kind === "accepted-turn" && recording.acceptedTurn.attachmentsLeftOut === true;
}

const AssistantProposalToolOutputSchema = z.strictObject({ status: z.enum(["awaiting-yes", "blocked", "all-skipped"]), count: z.number().int().min(0).max(ASSISTANT_START_ROWS_MAX) });
export const canAnswerProposal = (draft: AssistantProposalDraft): boolean => draft.failure === undefined && draft.rows.length > 0;

export interface AssistantTypedProposalPorts {
  readonly store: Pick<AssistantProposalRepository, "issue" | "open" | "read" | "rendered" | "claimAnswer" | "supersede" | "claimRow" | "settleRow" | "hasRowCommand" | "needsYou">;
  readonly chainAnswerTurn?: AssistantProposalRepository["answerTurn"];
  readonly chainHistory: Pick<AssistantM1HistoryRepository, "conversation" | "queuedTurns">;
  readonly chainStore?: Pick<AssistantChainRepository, "byStep">;
  readonly descriptors: { resolve(workflowId: string): AnyWorkflowDescriptor | undefined };
  served(workflowId: string): boolean;
  readonly plans: Pick<StartPlanService, "prepare" | "plan">;
  plannedInputs(startPlanId: string): PlannedInputs | undefined;
  readonly runs: Pick<RunRecordService, "read">;
  readonly saveDecision?: ReadSaveDecision;
  readonly guard: AssistantProposalGuard;
  readonly rerunValues: (request: unknown) => RerunValuesResponse;
  readonly attachment: AssistantPluginDeps["attachment"];
  pdfBatch?(conversationId: string): ReturnType<typeof latestAssistantPdfBatch>;
  workflowChoices(): readonly Readonly<{ id: string; label: string }>[];
  pdfRoster?(descriptor: AnyWorkflowDescriptor): PdfRoster | undefined;
  ocrSources(): Pick<OcrSourceService, "upload">;
  readStart?(commandId: string): import("../../models/dashboard/start-command-result.js").StartCommandResultWire;
  submit(command: CommandRequest, attribution: z.infer<typeof AssistantCommandAttributionSchema>): Promise<CommandResult>;
  browserMode(): "headless" | "headed";
  current(): { readonly profileId: string; readonly epoch: number };
  readonly clock: Clock;
  readonly actorId: string;
}

export type PlannedInputs = Readonly<{ capturedAt: string; runs: readonly Readonly<{ input: unknown; rawInput: unknown; workbookReferences?: unknown }>[] }>;

export function latestAssistantPdfBatch(messages: AssistantM1ConversationView["messages"]) {
  const end = messages.at(-1);
  if (end?.role !== "operator" || end.kind !== "turn" || end.delivery !== "sending") return undefined;
  const start = messages.findLastIndex(message => message.role === "operator" && (changesFiles(message)
    || message.payload.recording.kind === "accepted-turn" && message.payload.recording.acceptedTurn.proposalAnswer !== null));
  const attached = messages[start]?.attachments;
  if (attached === undefined || !attached.some(file => /\.pdf$/iu.test(file.name))) return undefined;
  const operatorText = end.payload.parts.flatMap(part => part.kind === "text" ? part.runs.flatMap(run => run.kind === "plain" ? [run.text] : []) : []).join("\n");
  return { attachments: attached.map(file => file.id), operatorText };
}

export { assistantProposalParts, chainRequest, plannedRowDisplay, proposalStep, startEffect } from "./proposal-display.js";
type Custody = ReturnType<typeof createRowCustody>;
function answerReply(ports: AssistantTypedProposalPorts, turn: AssistantAcceptedTurn, record: AssistantProposalRecord, skipped: ReadonlyMap<string, SkippedStart>) {
  const { snapshot } = record, [first] = snapshot.rows;
  if (first === undefined) refuse();
  if (first.operation.kind === "run-action" && first.operation.action === "recheck-write") return saveDecisionAnswerReply(record.rows[0]?.result);
  const parts: AssistantReplyPart[] = [{ kind: "answered", attribution: attribution(ports, turn, snapshot, first), at: IsoInstantSchema.parse(ports.clock.now().toISOString()) }], lines: string[] = [];
  const text = (lead: string, row: AssistantProposalRow, tail: readonly AssistantInline[]) => { parts.push({ kind: "text", runs: [{ kind: "plain", text: lead }, ...rowRuns(row), ...tail] }); };
  const label = (workflowId: string) => ports.descriptors.resolve(workflowId)?.label ?? workflowId;
  snapshot.rows.forEach((row, index) => {
    const result = record.rows[index]?.result, n = `Row ${String(row.ordinal)}`;
    const duplicate = skipped.get(row.id);
    if (duplicate !== undefined) {
      lines.push(`${n}: skipped as a duplicate.`);
      parts.push({ kind: "text", runs: skippedRuns(row, duplicate.match) });
    } else if (result?.state === "applied" && row.operation.kind !== "run-action") {
      lines.push(`${n}: done.`);
      const workflowId = row.operation.kind === "workflow-start" ? row.operation.workflowId : requireTrustRun(ports.runs, row.operation.runId).envelope.workflow;
      for (const runId of result.runIds) parts.push(assistantSessionPart(requireTrustRun(ports.runs, runId), label(workflowId)));
    } else if (result?.state === "applied") { lines.push(`${n}: done.`); text("Done: ", row, []); }
    else if (result?.state === "refused") {
      lines.push(`${n}: not done (${result.code}).`);
      text("Not done: ", row, [{ kind: "plain", text: " — " }, { kind: "failure", code: result.code, text: "Failed" }, { kind: "plain", text: `: ${ERROR_CATALOG[result.code].text}` }]);
    } else if (result?.state === "not-started") { lines.push(`${n}: not done.`); text("Not done: ", row, []); }
    else {
      lines.push(`${n}: unknown.`);
      text("Could not finish this: ", row, [{ kind: "plain", text: ". Check it before trying again." }]);
    }
  });
  return { parts, modelText: `The operator replied yes to: ${snapshot.label}${snapshot.dryRun ? " (dry run)" : ""}. ${lines.join(" ")}` };
}
type Rendering = Readonly<{ conversationId: string; renderedMessageId: string; sourceMessageId: string; revision: number }>;
type ChainDraft = Readonly<{ stepId: string; draft: AssistantProposalDraft }>;
const proposalIdentity = (ports: AssistantTypedProposalPorts, at: Rendering) => ({ id: randomUUID(), profileId: ports.current().profileId, ...at, createdAt: ports.clock.now().toISOString() });
const recordReviewed = (ports: AssistantTypedProposalPorts, base: Parameters<typeof assistantProposalDigest>[0]) =>
  ports.store.issue(AssistantProposalSnapshotSchema.parse({ ...base, renderedDigest: assistantProposalDigest(base) }));
const stepRows = (snapshot: AssistantProposalSnapshot, stepId: string) => {
  const step = snapshot.chainSteps?.find(step => step.stepId === stepId);
  if (step === undefined) refuse();
  return { step, rows: snapshot.rows.filter(row => step.rowIds.includes(row.id)) };
};
const guardedWorkflow = (ports: AssistantTypedProposalPorts, operation: AssistantProposalRow["operation"] | undefined, dryRun: boolean) => {
  const source = operation?.kind === "rerun" ? ports.runs.read(operation.runId) : undefined;
  const workflowId = operation?.kind === "workflow-start" ? operation.workflowId : source?.state === "present" ? source.run.envelope.workflow : undefined;
  const descriptor = workflowId === undefined ? undefined : ports.descriptors.resolve(workflowId);
  return descriptor !== undefined && guardsStart(descriptor, dryRun) ? descriptor : undefined;
};
const preflight = async (ports: AssistantTypedProposalPorts, operation: AssistantProposalRow["operation"] | undefined, dryRun: boolean, signal: AbortSignal) => {
  const descriptor = guardedWorkflow(ports, operation, dryRun);
  return descriptor === undefined ? undefined : ports.guard.preflight(descriptor, signal);
};
const answerIsCurrent = (ports: AssistantTypedProposalPorts, turn: AssistantAcceptedTurn) => {
  const owner = ports.current();
  return owner.profileId === turn.profileId && owner.epoch === turn.epoch;
};
const currentChainAnswer = (ports: AssistantTypedProposalPorts, proposalId: string, stepId: string) => {
  const turn = ports.chainAnswerTurn?.(proposalId);
  if (turn === undefined || !answerIsCurrent(ports, turn)) return undefined;
  const chat = ports.chainHistory.conversation(turn.conversationId, ports.clock.now().toISOString());
  if (chat === undefined || chat.messages.some(message => message.ordinal >= turn.ordinal && changesFiles(message))) return undefined;
  const chain = ports.chainStore?.byStep(stepId);
  const step = chain?.steps.find(step => step.id === stepId);
  const approval = step?.events.findLast(event => event.phase === "approved" || event.phase === "proposal");
  return chain?.conversationId === turn.conversationId && approval?.phase === "approved" && approval.proposalId === proposalId ? turn : undefined;
};

function chainDuplicate(ports: AssistantTypedProposalPorts, row: AssistantProposalRow, dryRun: boolean) {
  const { operation } = row;
  if (operation.kind === "run-action") return undefined;
  const descriptor = guardedWorkflow(ports, operation, dryRun);
  if (descriptor === undefined) return undefined;
  const value = operation.kind === "workflow-start" ? operation.submission : requireTrustRun(ports.runs, operation.runId).input.parsed.value;
  const subject = proposalSubject(descriptor, value);
  const matches = proposalDuplicates(ports.guard, descriptor, new Set([subject])).get(subject) ?? [];
  return unreviewedDuplicate(matches, operation.admittedDuplicates ?? []);
}

type AnswerContext = { signal: AbortSignal; check: () => void };

async function answerChain(ports: AssistantTypedProposalPorts, attempt: AssistantM1Attempt, context: AnswerContext, approveStep: (stepId: string) => void) {
  const { signal, check } = context;
  const bound = attempt.acceptedTurn.proposalAnswer, record = bound === null ? undefined : ports.store.read(bound.proposalId);
  const groups = record?.snapshot.chainSteps;
  if (bound === null || record === undefined || groups === undefined) refuse();
  check();
  if (!answerIsCurrent(ports, attempt.acceptedTurn)) throw new AssistantAuthorizationError("assistant-proposal-owner-stale");
  if (!ports.store.claimAnswer({ ...bound, attempt, now: ports.clock.now().toISOString() })) refuse();
  for (const group of groups) {
    check();
    const { rows } = stepRows(record.snapshot, group.stepId);
    const failure = await preflight(ports, rows[0]?.operation, group.dryRun, signal);
    check();
    if (failure !== undefined) {
      for (const row of rows) ports.store.settleRow(record.snapshot.id, row.id, { state: "refused", code: failure.code, commandId: null });
      return { stepId: group.stepId, failure };
    }
    for (const row of rows) {
      const duplicate = chainDuplicate(ports, row, group.dryRun);
      if (duplicate === undefined) continue;
      ports.store.settleRow(record.snapshot.id, row.id, { state: "refused", code: "ASSISTANT_PROPOSAL_REFUSED", commandId: null });
      return { stepId: group.stepId, failure: { code: "ASSISTANT_PROPOSAL_REFUSED" as const, text: "The step has a newly skipped duplicate." },
        duplicateParts: [{ kind: "text" as const, runs: skippedRuns(row, duplicate) }] };
    }
    check();
    approveStep(group.stepId);
  }
  return undefined;
}

function rowResult(ports: AssistantTypedProposalPorts, proposalId: string, rowId: string) {
  return ports.store.read(proposalId)?.rows.find(entry => entry.rowId === rowId)?.result;
}

function answeredStep(ports: AssistantTypedProposalPorts, proposalId: string, stepId: string) {
  const record = ports.store.read(proposalId), turn = currentChainAnswer(ports, proposalId, stepId);
  if (record === undefined || turn === undefined || record.lifecycle.state !== "answered") refuse();
  const { step, rows } = stepRows(record.snapshot, stepId);
  return { record, turn, step, rows };
}

async function runChainStep(custody: Custody, proposalId: string, stepId: string,
  context: AnswerContext & { waitForRun: (runId: string) => Promise<void> }) {
  const { ports } = custody;
  const { signal, check: assertCurrent, waitForRun } = context;
  const { record, turn, step, rows } = answeredStep(ports, proposalId, stepId);
  const check = () => {
    assertCurrent();
    if (!answerIsCurrent(ports, turn)) throw new AssistantAuthorizationError("assistant-proposal-owner-stale");
  };
  check();
  const failure = await preflight(ports, rows[0]?.operation, step.dryRun, signal);
  check();
  if (failure !== undefined) return { failure, runIds: [] };
  const runIds: string[] = [];
  const duplicateParts: AssistantReplyPart[] = [];
  for (const row of rows) {
    const state = rowResult(ports, proposalId, row.id);
    if (state === undefined) refuse();
    if (state.state === "not-started") {
      const duplicate = await runRow(custody, { turn, snapshot: record.snapshot, row, check, signal, options: step });
      if (duplicate === "files-changed") return { stopped: true as const, runIds };
      if (duplicate !== undefined) duplicateParts.push({ kind: "text", runs: skippedRuns(row, duplicate.match) });
    }
    const result = rowResult(ports, proposalId, row.id);
    if (result?.state === "refused") {
      const failure = { code: result.code, text: ERROR_CATALOG[result.code].text };
      if (duplicateParts.length === 0) return { failure, runIds };
      return { failure, runIds, duplicateParts };
    }
    if (result?.state !== "applied") return { unknown: true as const, runIds };
    runIds.push(...result.runIds);
    if (row.operation.kind !== "run-action") for (const runId of result.runIds) await waitForRun(runId);
  }
  return { runIds, duplicateParts };
}

function includeSkipped(ports: AssistantTypedProposalPorts, snapshot: AssistantProposalSnapshot, workflowId: string, skipped: Map<string, SkippedStart>) {
  const candidates = [...skipped.values()], admitted = new Map(candidates.map(({ subject, matches }) => [subject, matches]));
  return (signal: AbortSignal, check: () => void) => {
    check();
    const descriptor = startable(ports, workflowId, snapshot.dryRun), entries = candidates.map(({ entry }) => entry);
    const request = { descriptor, dryRun: snapshot.dryRun, title: snapshot.label, sources: entries, signal, check, admitted };
    if (!PDF_START_WORKFLOWS.has(descriptor.id)) return prepareStart(ports, request);
    const onbaseFiling = EmergencyContactInputSchema.parse(entries[0]?.submission).onbaseFiling;
    const roster = ports.pdfRoster?.(descriptor);
    return roster === undefined ? Promise.resolve(rosterMissing(snapshot.dryRun))
      : prepareStart(ports, { ...request, pdf: { onbaseFiling, roster, excluded: [] } });
  };
}

function answerWorkflow(ports: AssistantTypedProposalPorts, snapshot: AssistantProposalSnapshot) {
  const operation = snapshot.rows[0]?.operation;
  const source = operation?.kind === "rerun" ? ports.runs.read(operation.runId) : undefined;
  return operation?.kind === "workflow-start" ? operation.workflowId : source?.state === "present" ? source.run.envelope.workflow : undefined;
}

function readAnswer(ports: AssistantTypedProposalPorts, attempt: AssistantM1Attempt) {
  const turn = AssistantAcceptedTurnSchema.parse(attempt.acceptedTurn), bound = turn.proposalAnswer, shown = bound === null ? undefined : ports.store.read(bound.proposalId);
  if (bound === null || shown === undefined || shown.snapshot.chainSteps !== undefined) refuse();
  return { turn, bound, shown };
}

async function answer(custody: Custody, attempt: AssistantM1Attempt, signal: AbortSignal, assertCurrent: () => void) {
  const { ports } = custody;
  const { turn, bound, shown } = readAnswer(ports, attempt);
  const check = () => {
    assertCurrent();
    if (!answerIsCurrent(ports, turn)) throw new AssistantAuthorizationError("assistant-proposal-owner-stale");
  };
  check();
  if (!ports.store.claimAnswer({ ...bound, attempt, now: ports.clock.now().toISOString() })) refuse();
  const { snapshot } = shown;
  const workflowId = answerWorkflow(ports, snapshot);
  const descriptor = workflowId === undefined ? undefined : ports.descriptors.resolve(workflowId);
  if (descriptor !== undefined && guardsStart(descriptor, snapshot.dryRun)) {
    const failure = await ports.guard.preflight(descriptor, signal);
    check();
    if (failure !== undefined) {
      for (const row of snapshot.rows) ports.store.settleRow(snapshot.id, row.id, { state: "refused", code: failure.code, commandId: null });
      return { parts: [assistantFailurePart(failure.code, failure.text)], modelText: "The proposal failed preflight. Nothing was started." };
    }
  }
  const skipped = new Map<string, SkippedStart>();
  const settledReply = () => answerReply(ports, turn, ports.store.read(snapshot.id) ?? refuse(), skipped);
  for (const row of snapshot.rows) {
    const duplicate = await runRow(custody, { turn, snapshot, row, check, signal });
    if (duplicate === "files-changed") {
      if (row.operation.kind === "run-action" && row.operation.action === "recheck-write") {
        const modelText = `${FILE_STOP} I left it unanswered.`;
        return { modelText, parts: [{ kind: "text" as const, runs: [{ kind: "plain" as const, text: modelText }] }] };
      }
      const reply = settledReply();
      return { modelText: reply.modelText + " " + FILE_STOP,
        parts: [...reply.parts, { kind: "text" as const, runs: [{ kind: "plain" as const, text: FILE_STOP }] }] };
    }
    if (duplicate !== undefined) skipped.set(row.id, duplicate);
  }
  const reply = settledReply();
  if (skipped.size === 0) return reply;
  if (workflowId === undefined) refuse("ASSISTANT_PROPOSAL_CHANGED");
  return { ...reply, include: includeSkipped(ports, snapshot, workflowId, skipped) };
}

function issueChain(ports: AssistantTypedProposalPorts, drafts: readonly ChainDraft[], at: Rendering) {
  const rows: z.input<typeof AssistantProposalSnapshotSchema>["rows"] = [];
  const chainSteps = drafts.map(({ stepId, draft }) => {
    if (!canAnswerProposal(draft)) refuse();
    const members = draft.rows.map((row, index) => ({ ...row, id: randomUUID(), ordinal: rows.length + index + 1 }));
    rows.push(...members);
    return { stepId, ...proposalStep(draft), options: draft.options, rowIds: members.map(row => row.id) };
  });
  return recordReviewed(ports, { ...proposalIdentity(ports, at), label: "Chain", dryRun: false, options: null, rows, chainSteps });
}

export function createAssistantTypedProposals(ports: AssistantTypedProposalPorts) {
  const hasQueuedFiles = (id: string) => ports.chainHistory.queuedTurns(id, ports.clock.now().toISOString()).some(({ request }) => changesFiles(request));
  const custody = createRowCustody(ports, hasQueuedFiles);
  const { active } = custody;
  return Object.freeze({
    plugin: proposalPlugin(ports, AssistantProposalToolOutputSchema),
    open: (conversationId: string) => ports.store.open(conversationId),
    marks: (messages: AssistantM1ConversationView["messages"]) => assistantProposalMarks(ports.store.rendered(messages.map(message => message.id)), messages),
    supersede: (conversationId: string) => { ports.store.supersede(conversationId); },
    issue(draft: AssistantProposalDraft, at: Rendering) {
      if (!canAnswerProposal(draft)) refuse();
      return recordReviewed(ports, { ...proposalIdentity(ports, at), ...proposalStep(draft), options: draft.options,
        rows: draft.rows.map((row, index) => ({ ...row, id: randomUUID(), ordinal: index + 1 })) });
    },
    issueChain: (drafts: readonly ChainDraft[], at: Rendering) => issueChain(ports, drafts, at),
    readChainProposal(id: string) {
      const record = ports.store.read(id);
      return record?.snapshot.chainSteps === undefined ? undefined : record;
    },
    hasQueuedFiles,
    hasCurrentChainAnswer: (proposalId: string, stepId: string) => currentChainAnswer(ports, proposalId, stepId) !== undefined,
    answerChain(attempt: AssistantM1Attempt, signal: AbortSignal, check: () => void, approveStep: (stepId: string) => void) {
      return answerChain(ports, attempt, { signal, check }, approveStep);
    },
    runChainStep(proposalId: string, stepId: string, signal: AbortSignal,
      { check, waitForRun }: { check: () => void, waitForRun: (runId: string) => Promise<void> }) {
      return runChainStep(custody, proposalId, stepId, { signal, check, waitForRun });
    },
    answer(attempt: AssistantM1Attempt, signal: AbortSignal, assertCurrent: () => void) {
      return answer(custody, attempt, signal, assertCurrent);
    },
    needsYou: (): number => ports.store.needsYou(ports.clock.now().toISOString()),
    assertEffect(commandId: string, command?: CommandRequest): void {
      const entry = active.get(commandId);
      if (entry === undefined) {
        if (ports.store.hasRowCommand(commandId)) throw new AssistantAuthorizationError("assistant-effect-custody-unproved", "ASSISTANT_UNKNOWN_NOT_REPLAYABLE");
        return;
      }
      if (command !== undefined && !same(entry.command, command)) throw new AssistantAuthorizationError("assistant-command-binding-mismatch", "ASSISTANT_PROPOSAL_MISMATCH");
      entry.check();
    },
  });
}
export type AssistantTypedProposals = ReturnType<typeof createAssistantTypedProposals>;
