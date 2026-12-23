import { z } from "zod";
import { ASSISTANT_FAILURES, type AssistantFailureCode, type AssistantReplyPart } from "../../models/dashboard/assistant.js";
import type { RunRecord } from "../../models/run/record.js";
import type { ErrorCatalogCode } from "../../models/failures/error-catalog.js";
import { FingerprintSchema } from "../../rules/identity/ids.js";
import { canonicalJsonStringify } from "../../rules/validation/canonical-json.js";
import { AssistantChainTextSchema, type AssistantChain, type AssistantChainEvent, type AssistantChainOperation } from "../storage/sqlite/assistant-chains.js";
import type { AssistantM1Attempt } from "../storage/sqlite/assistant-history.js";
import { AssistantAuthorizationError } from "./authorization.js";
import { AssistantToolRefusal, referenceSchema, type AssistantProposalDraft, type AssistantToolContext } from "./plugins/plugin.js";
import type { AssistantReferenceTable } from "./references.js";
import { assistantFailurePart } from "./replies.js";
import { assistantProposalParts } from "./typed-proposals.js";
import { plain, refused, notes, proposalId, stoppedForFiles, type Drafts, type Step, type ChainState } from "./chain-state.js";

const LookupOutput = z.object({ people: z.array(z.object({ person: referenceSchema("P") })).max(20), morePeople: z.boolean() });
const unknown = "ASSISTANT_UNKNOWN_NOT_REPLAYABLE";
type ChainText = z.infer<typeof AssistantChainTextSchema>;
const reference = (entry: Exclude<ChainText[number], string>, table: AssistantReferenceTable) =>
  table.issue(entry.kind, entry.target, entry.display, { expand: entry.expand, version: entry.version });
const expand = (source: ChainText, table: AssistantReferenceTable) => source.map(segment => typeof segment === "string" ? segment : reference(segment, table)).join("");
const depends = (operation: AssistantChainOperation | undefined) => operation?.kind === "start" && !Array.isArray(operation.entries)
  || operation?.kind === "action" && operation.action === "answer-save";
type Row = AssistantProposalDraft["rows"][number];
const rowKey = ({ operation }: Row) => canonicalJsonStringify(operation.kind === "workflow-start"
  ? [operation.kind, operation.workflowId, operation.attachmentId ?? operation.submission] : operation.kind === "rerun"
    ? [operation.kind, operation.runId, operation.expectedVersion, operation.selectedStepKeys] : [operation.kind, operation.runId, operation.action]);
export function remainingAssistantChainRows(rows: readonly Row[], applied: readonly Row[]): readonly Row[] {
  const saved = new Set(applied.map(rowKey));
  return rows.filter(row => !saved.has(rowKey(row)));
}
const FileSubmission = z.object({ document: z.object({ sha256: FingerprintSchema }) });
class StepFailure extends Error {
  constructor(readonly code: ErrorCatalogCode, readonly text: string) { super(code); }
}

async function waitForChainRun(runId: string, run: (id: string) => RunRecord,
  { signal, check, readOnly, observe }: Readonly<{ signal: AbortSignal; check(): void; readOnly: boolean; observe?: (runId: string, listener: () => void) => () => void }>) {
  for (;;) {
    check();
    const record = run(runId);
    if (record.lifecycle.state === "terminal") {
      if (record.lifecycle.outcome === "done") return;
      const safe = record.envelope.dryRun || readOnly;
      throw new StepFailure(safe ? "ASSISTANT_PROPOSAL_REFUSED" : unknown, `Run ${record.lifecycle.outcome}.`);
    }
    if (record.lifecycle.state === "parked-write" || record.lifecycle.state === "parked-gate")
      throw new StepFailure(unknown, "The run is waiting for review.");
    if (observe === undefined) throw new StepFailure(unknown, "Live run progress is unavailable.");
    let remove: (() => void) | undefined;
    let abort: (() => void) | undefined;
    try {
      await new Promise<void>(resolve => {
        abort = () => resolve();
        remove = observe(runId, resolve);
        signal.addEventListener("abort", abort, { once: true });
        if (signal.aborted) abort();
      });
    } finally {
      remove?.();
      if (abort !== undefined) signal.removeEventListener("abort", abort);
    }
  }
}

function chainFlow(state: ChainState, id: string, attempt: AssistantM1Attempt, { context, retry }: { context: AssistantToolContext; retry: boolean }) {
  const { live, get, run, render, ports, progress } = state;
  const controller = new AbortController(), signal = AbortSignal.any([context.signal, controller.signal]);
  if (live.has(id)) throw refused();
  live.set(id, controller);
  const check = () => { signal.throwIfAborted(); context.assertCurrent(); };
  const local = { ...context, signal, assertCurrent: check };
  let chain = get(id);
  let current: Step | undefined;
  const draftParts: AssistantReplyPart[] = [];
  const answer = (drafts: Drafts = [], notice = true) => ({
    chainId: id,
    modelText: chain.state === "waiting-for-yes" ? "Prepared chain steps for typed yes."
      : chain.state === "done" ? "Chain finished." : "Chain stopped.",
    parts: [...render(chain, notice), ...draftParts],
    ...(drafts.length === 0 ? {} : { drafts }),
  });
  const stepById = (stepId: string) => chain.steps.find(step => step.id === stepId) ?? (() => { throw refused(); })();
  const change = (state: AssistantChain["state"], step: Step, update: { next: Step["state"]; event?: AssistantChainEvent; failureReason?: string }) => {
    chain = progress(get(id), state, step, update);
    current = stepById(step.id);
  };
  const wait = (runId: string) => waitForChainRun(runId, run, { signal, check, readOnly: current?.operation?.kind === "session", observe: ports.onRunChange });
  return { ...state, id, attempt, retry, signal, check, local, draftParts, answer, stepById, change, wait,
    get chain() { return chain; }, set chain(value: AssistantChain) { chain = value; },
    get current() { return current; }, set current(value: Step | undefined) { current = value; } };
}

type Flow = ReturnType<typeof chainFlow>;

function reviewHistory(flow: Flow) {
  const { ports, retry, run } = flow;
  const reviewedOutcomes = (step: Step) => step.events.flatMap(event => {
    if (event.phase !== "proposal") return [];
    const record = ports.proposals.readChainProposal(event.proposalId);
    const group = record?.snapshot.chainSteps?.find(group => group.stepId === step.id);
    return record?.snapshot.rows.flatMap(row => {
      if (group?.rowIds.includes(row.id) !== true) return [];
      const result = record.rows.find(entry => entry.rowId === row.id)?.result;
      return result === undefined ? [] : [{ row, result }];
    }) ?? [];
  });
  const hasCurrentAnswer = (step: Step) => {
    const id = proposalId(step);
    return id !== undefined && ports.proposals.hasCurrentChainAnswer(id, step.id);
  };
  const mayRetryRun = (record: ReturnType<typeof run>) => record.envelope.dryRun && record.lifecycle.state === "terminal" && record.lifecycle.outcome !== "done";
  const filesChanged = flow.chain.steps.some(step => step.events.some(stoppedForFiles));
  const needsReview = (step: Step) => retry && (filesChanged || step.state === "failed" || step.state === "stopped"
    && reviewedOutcomes(step).some(({ row, result }) => result.state === "refused" || result.state === "applied"
      && row.operation.kind !== "run-action" && result.runIds.some(id => mayRetryRun(run(id)))));
  return { reviewedOutcomes, hasCurrentAnswer, needsReview, mayRetryRun };
}

function appliedRows(flow: Flow, step: Step) {
  const { run } = flow;
  const { reviewedOutcomes, mayRetryRun } = reviewHistory(flow);
  const prior = reviewedOutcomes(step);
  if (prior.some(({ result }) => result.state === "claimed" || result.state === "unknown"))
    throw new StepFailure(unknown, "The step outcome is unknown.");
  const applied = prior.filter(({ row, result }) => result.state === "applied" && (row.operation.kind === "run-action" || result.runIds.some(runId => {
    const record = run(runId);
    if (record.lifecycle.state === "parked-write" || record.lifecycle.state === "parked-gate")
      throw new StepFailure(unknown, "The earlier run is waiting for review.");
    if (record.lifecycle.state !== "terminal") throw new StepFailure("ASSISTANT_PROPOSAL_REFUSED", "The earlier run is still active.");
    if (record.lifecycle.outcome === "done") return true;
    if (mayRetryRun(record)) return false;
    throw new StepFailure(unknown, "The step outcome is unknown.");
  })));
  return applied.map(({ row }) => row);
}

function completedFiles(applied: readonly Row[]) {
  const completedAttachments = new Set<string>();
  const completedFileDigests = new Map<string, number>();
  for (const row of applied) {
    if (row.operation.kind !== "workflow-start") continue;
    if (row.operation.attachmentId !== undefined) completedAttachments.add(row.operation.attachmentId);
    else if (row.display.kind === "file") {
      const { sha256 } = FileSubmission.parse(row.operation.submission).document;
      completedFileDigests.set(sha256, (completedFileDigests.get(sha256) ?? 0) + 1);
    }
  }
  return { completedAttachments, completedFileDigests };
}

function remainingEntries(flow: Flow, operation: Extract<AssistantChainOperation, { kind: "start" }>, files: ReturnType<typeof completedFiles>) {
  const { chain, ports } = flow;
  const { completedAttachments, completedFileDigests } = files;
  const matchedAttachments = new Map<string, Set<string>>();
  const remaining = Array.isArray(operation.entries) ? operation.entries.filter(entry => !entry.some(segment => {
    if (typeof segment === "string" || segment.kind !== "A") return false;
    if (completedAttachments.has(segment.target)) return true;
    if (completedFileDigests.size === 0) return false;
    const attachment = ports.attachment(chain.conversationId, segment.target);
    if (attachment === undefined || !completedFileDigests.has(attachment.sha256)) return false;
    const matched = matchedAttachments.get(attachment.sha256) ?? new Set<string>();
    matched.add(segment.target);
    matchedAttachments.set(attachment.sha256, matched);
    return true;
  })) : undefined;
  if ([...completedFileDigests].some(([digest, count]) => matchedAttachments.get(digest)?.size !== count))
    throw new StepFailure("ASSISTANT_PROPOSAL_REFUSED", "Could not uniquely match the PDFs that already ran.");
  return remaining;
}

function startInput(flow: Flow, operation: Extract<AssistantChainOperation, { kind: "start" }>, files: ReturnType<typeof completedFiles>) {
  const { chain, local, draftParts } = flow;
  const source = Array.isArray(operation.entries) ? undefined : chain.steps[operation.entries.peopleFrom - 1];
  const completed = source === undefined ? undefined : notes(source, "done");
  const remaining = remainingEntries(flow, operation, files);
  const people = completed?.phase === "done" ? completed.people : undefined;
  const entries = remaining !== undefined ? remaining.map(entry => expand(entry, local.references))
    : people?.map(entry => reference(entry, local.references));
  if (entries?.length === 0 && (files.completedAttachments.size > 0 || files.completedFileDigests.size > 0)) return undefined;
  if (entries === undefined || entries.length === 0) throw new StepFailure("ASSISTANT_READ_UNAVAILABLE", "No people were found for this step.");
  if (people !== undefined) draftParts.push({
    kind: "bullets", items: people.map(person => [{ kind: "value", value: person.display }]),
  });
  return { workflow: operation.workflow, entries, dryRun: operation.dryRun };
}

function actionInput(flow: Flow, step: Step, operation: Extract<AssistantChainOperation, { kind: "action" | "rerun" }>) {
  const { local, chain, runIds, run } = flow;
  const target = reference(operation.run, local.references);
  if (operation.kind === "rerun") return { run: target, dryRun: operation.dryRun };
  const source = operation.action === "answer-save" ? chain.steps[operation.checkFrom - 1] : undefined;
  const checks = source?.state === "done" && source.ordinal < step.ordinal && source.operation?.kind === "session"
      && source.operation.workflow === "ucpath-check" ? runIds(source) : [];
  if (operation.action === "answer-save" && checks.length !== 1) throw new StepFailure("ASSISTANT_READ_UNAVAILABLE", "There’s no finished Check in UCPath run.");
  const checkRun = checks[0] === undefined ? undefined : run(checks[0]);
  const check = checkRun === undefined ? null : local.references.issue("R", checkRun.envelope.runId, "Check in UCPath", { expand: checkRun.envelope.runId, version: checkRun.version });
  return { run: target, action: operation.action, check };
}

async function prepare(flow: Flow, step: Step) {
  const { ports, local, check } = flow;
  const operation = step.operation;
  if (operation === undefined || operation.kind === "lookup" || operation.kind === "session") throw refused();
  const applied = appliedRows(flow, step);
  const name = operation.kind === "start" ? "propose_workflow_start" : operation.kind === "rerun" ? "propose_rerun" : "propose_run_action";
  const tool = ports.plugins().flatMap(plugin => plugin.tools).find(tool => tool.name === name);
  if (tool?.kind !== "proposal") throw refused();
  const input = operation.kind === "start" ? startInput(flow, operation, completedFiles(applied)) : actionInput(flow, step, operation);
  if (input === undefined) return undefined;
  const draft = await tool.prepare(input, local);
  check();
  return { ...draft, rows: remainingAssistantChainRows(draft.rows, applied) };
}

async function review(flow: Flow, steps: readonly Step[]) {
  const { draftParts, change, answer } = flow;
  const drafts: { stepId: string; draft: AssistantProposalDraft }[] = [];
  for (const step of steps) {
    flow.current = step;
    const draft = await prepare(flow, step);
    if (draft !== undefined) draftParts.push(...assistantProposalParts(draft, false));
    if (draft?.failure !== undefined) throw new StepFailure("ASSISTANT_PROPOSAL_REFUSED", "Preflight failed.");
    if (draft === undefined || draft.rows.length === 0) {
      if (step.ordinal === flow.chain.steps.find(candidate => candidate.state !== "done")?.ordinal) change("running", step, { next: "done", event: { phase: "done" } });
      else change("running", step, { next: "pending", event: { phase: "done" } });
    } else drafts.push({ stepId: step.id, draft });
  }
  if (drafts.length === 0) return undefined;
  const waiting = new Set(drafts.map(draft => draft.stepId));
  flow.chain = { ...flow.chain, state: "waiting-for-yes", steps: flow.chain.steps.map(step => waiting.has(step.id) ? { ...step, state: "waiting-for-yes" } : step) };
  draftParts.push(drafts.flatMap(({ draft }) => draft.reply?.slice(-1) ?? [])[0] ?? plain("Reply yes to approve these steps."));
  return answer(drafts);
}

function approve(flow: Flow, bound: NonNullable<AssistantM1Attempt["acceptedTurn"]["proposalAnswer"]>) {
  const { ports, stepById, progress, get, id, attempt, signal, check } = flow;
  const record = ports.proposals.readChainProposal(bound.proposalId);
  if (record?.snapshot.conversationId !== flow.chain.conversationId
    || record.snapshot.chainSteps?.every(group => proposalId(stepById(group.stepId)) === record.snapshot.id) !== true) throw refused();
  flow.current = flow.chain.steps.find(step => step.state !== "done");
  flow.chain = progress(get(id), "running");
  return ports.proposals.answerChain(attempt, signal, check, stepId => {
    const step = stepById(stepId);
    flow.chain = progress(get(id), "running", step, { next: step.state, event: { phase: "approved", proposalId: bound.proposalId } });
  });
}

function verifyApproval(flow: Flow, failure: Awaited<ReturnType<typeof approve>>) {
  if (failure !== undefined) {
    flow.current = flow.stepById(failure.stepId);
    flow.draftParts.push(...(failure.duplicateParts ?? []), assistantFailurePart(failure.failure.code, failure.failure.text));
    throw new StepFailure(failure.failure.code, failure.failure.text);
  }
}

function savingStep(flow: Flow, step: Step, index: number, operation: AssistantChainOperation) {
  const { ports, wait, signal, check, chain } = flow;
  const { hasCurrentAnswer, needsReview } = reviewHistory(flow);
  const approved = proposalId(step);
  if (approved !== undefined && ports.proposals.hasCurrentChainAnswer(approved, step.id) && !needsReview(step)) {
    flow.chain = flow.startSaving(chain, step);
    if (flow.chain.state === "stopped") return { kind: "reply" as const, reply: flow.answer() };
    return { kind: "execute" as const, execution: ports.proposals.runChainStep(approved, step.id, signal, { check, waitForRun: wait }) };
  }
  const candidates = depends(operation) ? [step] : chain.steps.slice(index).filter(candidate =>
    candidate.kind === "saving" && candidate.state !== "done" && !depends(candidate.operation) && notes(candidate, "done") === undefined
    && (!hasCurrentAnswer(candidate) || needsReview(candidate)));
  return { kind: "reply" as const, reply: review(flow, candidates) };
}

function finishSave(flow: Flow, step: Step, result: Awaited<ReturnType<Flow["ports"]["proposals"]["runChainStep"]>>) {
  if (result.stopped) {
    flow.chain = flow.stopForFiles(flow.chain, step);
    return flow.answer();
  }
  if (result.unknown === true) throw new StepFailure(unknown, "The step outcome is unknown.");
  if (result.failure !== undefined) {
    flow.draftParts.push(...(result.duplicateParts ?? []));
    throw new StepFailure(result.failure.code, result.failure.text);
  }
  flow.change("running", step, { next: "done", event: { phase: "done" } });
}

function lookupTool(flow: Flow, step: Step) {
  const { change, ports } = flow;
  change("running", step, { next: "running", event: { phase: "started" } });
  const tool = ports.plugins().flatMap(plugin => plugin.tools).find(tool => tool.name === "find_people");
  if (tool?.kind !== "read") throw refused();
  return tool;
}

function lookupPeople(flow: Flow, output: unknown) {
  const { local, draftParts } = flow;
  const result = LookupOutput.parse(output);
  flow.check();
  if (result.morePeople) throw new StepFailure("ASSISTANT_LIMIT", "The lookup found too many people.");
  const people = result.people.map(({ person }) => {
    const entry = local.references.resolve(person, ["P"]);
    return { ...entry, kind: "P" as const };
  });
  draftParts.push(plain(people.length === 0 ? "No people found." : `${String(people.length)} found.`));
  return people;
}

function sessionRuns(flow: Flow, step: Step, operation: Extract<AssistantChainOperation, { kind: "session" }>) {
  const { runIds, ports, run, change, attempt, local, signal, check } = flow;
  const prior = runIds(step);
  const session = notes(step, "session");
  const claimed = session?.phase === "session" ? ports.readClaim(session.sessionClaimId)?.outcome : undefined;
  if (claimed?.state === "claimed" || claimed?.state === "unknown" || session !== undefined && claimed === undefined)
    throw new StepFailure(unknown, "The step outcome is unknown.");
  const hasLiveOrDone = prior.some(id => { const { lifecycle } = run(id); return lifecycle.state !== "terminal" || lifecycle.outcome === "done"; });
  change("running", step, { next: "running", event: { phase: "started" } });
  if (hasLiveOrDone || prior.length > operation.entries.length) return { prior };
  return { start: ports.session.start(attempt.acceptedTurn, {
    workflowId: operation.workflow,
    entries: operation.entries.map(entry => local.references.expandArgument(expand(entry, local.references), ["P", "E", "X"])),
  }, { approvalMode: "ask", signal, assertCurrent: check, chainStep: { id: step.id, claim: (claim, admit) => ports.atomic(() => {
    if (!admit()) return false;
    change("running", step, { next: "running", event: { phase: "session", sessionClaimId: claim.actionId } });
    return true;
  }) } }) };
}

function failureReason(error: unknown, step: Step) {
  const code: AssistantFailureCode | undefined = error instanceof AssistantToolRefusal || error instanceof AssistantAuthorizationError ? error.code : undefined;
  const unproved = code === unknown || error instanceof StepFailure && error.code === unknown
    || (code === undefined && !(error instanceof StepFailure) && step.state === "running" && step.kind === "saving");
  const reason = error instanceof StepFailure ? error.text : code === undefined ? "Could not finish this step." : ASSISTANT_FAILURES[code];
  return { unproved, reason };
}

function chainFailure(flow: Flow, error: unknown) {
  const { get, id, signal, answer, stepById, change } = flow;
  if (flow.current === undefined) throw error;
  flow.chain = get(id);
  if (signal.aborted && flow.chain.state === "stopped") return answer();
  const step = stepById(flow.current.id);
  if (signal.aborted) {
    change("stopped", step, { next: "stopped", event: { phase: "stopped" } });
    return answer();
  }
  const { unproved, reason } = failureReason(error, step);
  change("failed", step, { next: "failed", event: { phase: unproved ? "unknown" : "failed" }, failureReason: reason });
  return answer();
}

function nextOperation(flow: Flow, index: number) {
  flow.check();
  const step = flow.chain.steps[index];
  if (step === undefined || step.state === "done") return;
  flow.current = step;
  const operation = step.operation;
  if (operation === undefined) throw refused();
  const phase = step.events.at(-1)?.phase;
  if (phase === "unknown") return { step, operation: { kind: "reply" as const, reply: {
    modelText: "The step outcome is unknown.", parts: [...flow.render(flow.chain), assistantFailurePart(unknown, "The step outcome is unknown.")],
  } } };
  if (phase !== "done") return { step, operation: step.kind === "saving" ? savingStep(flow, step, index, operation) : operation };
  flow.change("running", step, { next: "done" });
}

export async function advanceChain(state: ChainState, id: string, attempt: AssistantM1Attempt, input: { context: AssistantToolContext; retry: boolean }) {
  const flow = chainFlow(state, id, attempt, input);
  const { check, change, live, local } = flow;
  try {
    check();
    const bound = attempt.acceptedTurn.proposalAnswer;
    if (bound !== null) verifyApproval(flow, await approve(flow, bound));
    for (let index = 0; index < flow.chain.steps.length; index++) {
      const next = nextOperation(flow, index);
      if (next === undefined) continue;
      const { step, operation } = next;
      const pending = operation.kind === "reply" ? await operation.reply
        : operation.kind === "execute" ? finishSave(flow, step, await operation.execution) : undefined;
      if (pending !== undefined) return pending;
      if (operation.kind === "reply" || operation.kind === "execute") continue;
      if (operation.kind === "lookup") {
        const tool = lookupTool(flow, step);
        const people = lookupPeople(flow, tool.output.parse(await tool.invoke({ query: expand(operation.query, local.references) }, local)));
        change("running", step, { next: "done", event: { phase: "done", people } });
        continue;
      }
      if (operation.kind !== "session") throw refused();
      const session = sessionRuns(flow, step, operation);
      const runIds = session.start === undefined ? session.prior : (await session.start).map(record => record.envelope.runId);
      change("running", step, { next: "running", event: { phase: "runs", runIds } });
      for (const runId of runIds) await flow.wait(runId);
      change("running", step, { next: "done", event: { phase: "done" } });
    }
    flow.chain = flow.get(id);
    if (flow.chain.steps.some(step => step.state !== "done")) throw refused();
    flow.chain = flow.progress(flow.chain, "done");
    return flow.answer();
  } catch (error) {
    return chainFailure(flow, error);
  } finally { live.delete(id); }
}
