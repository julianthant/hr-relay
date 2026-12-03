import { randomUUID } from "node:crypto";
import { z } from "zod";
import { ASSISTANT_FAILURES, type AssistantFailureCode, type AssistantReplyPart } from "../../models/dashboard/assistant.js";
import type { RunRecord } from "../../models/run/record.js";
import { type ErrorCatalogCode } from "../../models/failures/error-catalog.js";
import type { Clock } from "../../rules/time/clock.js";
import { FingerprintSchema, LOCAL_OPERATOR_ACTOR_ID } from "../../rules/identity/ids.js";
import { canonicalJsonStringify } from "../../rules/validation/canonical-json.js";
import { requireTrustRun } from "../runs/trust/run-reader.js";
import type { RunRecordService } from "../runs/lifecycle/run-record-service.js";
import { AssistantChainOperationSchema, AssistantChainTextSchema, assistantChainStepKind, type AssistantChain, type AssistantChainEvent,
  type AssistantChainOperation, type AssistantChainRepository } from "../storage/sqlite/assistant-chains.js";
import type { AssistantM1Attempt } from "../storage/sqlite/assistant-history.js";
import type { AssistantProposalRepository } from "../storage/sqlite/assistant-proposals.js";
import { AssistantAuthorizationError, type createAssistantSessionAuthorization } from "./authorization.js";
import { AssistantToolRefusal, referenceSchema, type AssistantPlugin, type AssistantProposalDraft, type AssistantToolContext } from "./plugins/plugin.js";
import type { AssistantPluginDeps } from "./plugins/registry.js";
import type { AssistantReferenceTable } from "./references.js";
import { assistantFailurePart, assistantSessionPart } from "./replies.js";
import { assistantProposalParts, type AssistantTypedProposals } from "./typed-proposals.js";

const text = z.string().min(1).max(400);
const workflow = z.string().min(1).max(80);
const staticEntries = z.array(text).min(1).max(20);
const Parameters = z.strictObject({ steps: z.array(z.union([
  z.strictObject({ kind: z.literal("lookup"), query: text }),
  z.strictObject({ kind: z.literal("session"), workflow, entry: text }),
  z.strictObject({ kind: z.literal("start"), workflow, entries: z.union([staticEntries, z.strictObject({ peopleFrom: z.number().int().min(1).max(5) })]), dryRun: z.boolean() }),
  z.strictObject({ kind: z.literal("rerun"), run: referenceSchema("R"), dryRun: z.boolean() }),
  z.strictObject({ kind: z.literal("action"), run: referenceSchema("R"), action: z.enum(["pause", "resume", "cancel"]) }),
  z.strictObject({ kind: z.literal("action"), run: referenceSchema("R"), action: z.literal("answer-save"), checkFrom: z.number().int().min(1).max(5) }),
])).min(1) });
const output = z.strictObject({ status: z.literal("proposed") });
export const ASSISTANT_CHAIN_TOOL = "propose_chain";
export function assistantChainPlugin(): AssistantPlugin {
  return { domain: "chains", tools: [{ kind: "proposal", tier: "leaves-machine", name: ASSISTANT_CHAIN_TOOL, parameters: Parameters,
    description: "Propose an ordered plan of at most five steps. Use lookup for people, session for one read-only entry, and start, rerun or action for steps requiring yes. A start can use entries={peopleFrom: earlier step number}. For answer-save set checkFrom to the earlier Check in UCPath session step number. Step numbers start at one. Relay confirms each proposal.",
    output, privacy: [], prepare: () => { throw new AssistantToolRefusal("ASSISTANT_PROPOSAL_REFUSED"); } }] };
}
const LookupOutput = z.object({ people: z.array(z.object({ person: referenceSchema("P") })).max(20), morePeople: z.boolean() });
const plain = (text: string): AssistantReplyPart => ({ kind: "text", runs: [{ kind: "plain", text }] });
const refused = () => new AssistantToolRefusal("ASSISTANT_PROPOSAL_REFUSED");
const unknown = "ASSISTANT_UNKNOWN_NOT_REPLAYABLE";
export const isChainRetry = (message: string): boolean => /^retry[.!]?$/iu.test(message.trim());

function capture(source: string, table: AssistantReferenceTable) {
  return AssistantChainTextSchema.parse(table.segments(source).map(segment => segment.kind === "text" ? segment.text : segment.entry));
}
type ChainText = z.infer<typeof AssistantChainTextSchema>;
const reference = (entry: Exclude<ChainText[number], string>, table: AssistantReferenceTable) =>
  table.issue(entry.kind, entry.target, entry.display, entry.expand, entry.version);
const expand = (source: ChainText, table: AssistantReferenceTable) => source.map(segment => typeof segment === "string" ? segment : reference(segment, table)).join("");
const depends = (operation: AssistantChainOperation | undefined) => operation?.kind === "start" && !Array.isArray(operation.entries)
  || operation?.kind === "action" && operation.action === "answer-save";
type Step = AssistantChain["steps"][number];
type Row = AssistantProposalDraft["rows"][number];
const rowKey = ({ operation }: Row) => canonicalJsonStringify(operation.kind === "workflow-start"
  ? [operation.kind, operation.workflowId, operation.attachmentId ?? operation.submission] : operation.kind === "rerun"
    ? [operation.kind, operation.runId, operation.expectedVersion, operation.selectedStepKeys] : [operation.kind, operation.runId, operation.action]);
export function remainingAssistantChainRows(rows: readonly Row[], applied: readonly Row[]): readonly Row[] {
  const saved = new Set(applied.map(rowKey));
  return rows.filter(row => !saved.has(rowKey(row)));
}
const FileSubmission = z.object({ document: z.object({ sha256: FingerprintSchema }) });
type Drafts = readonly Readonly<{ stepId: string; draft: AssistantProposalDraft }>[];
type ProposalOwner = Pick<AssistantTypedProposals, "issueChain" | "answerChain" | "readChainProposal" | "hasCurrentChainAnswer" | "runChainStep">;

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

export function createAssistantChains(ports: Readonly<{
  store: AssistantChainRepository;
  proposals: ProposalOwner;
  session: Pick<ReturnType<typeof createAssistantSessionAuthorization>, "start">;
  readClaim: AssistantProposalRepository["sessions"]["byAction"];
  attachment: AssistantPluginDeps["attachment"];
  runs: Pick<RunRecordService, "read">;
  onRunChange?: (runId: string, listener: () => void) => () => void;
  plugins(): readonly AssistantPlugin[];
  label(workflow: string): string;
  clock: Clock;
  atomic<T>(work: () => T): T;
}>) {
  const live = new Map<string, AbortController>();
  const now = () => ports.clock.now().toISOString();
  const get = (id: string) => ports.store.read(id) ?? (() => { throw refused(); })();
  const run = (id: string) => requireTrustRun(ports.runs, id);
  const notes = (step: Step, phase: AssistantChainEvent["phase"]) => step.events.findLast(event => event.phase === phase);
  const proposalId = (step: Step) => {
    const event = notes(step, "proposal");
    return event?.phase === "proposal" ? event.proposalId : undefined;
  };
  const runIds = (step: Step) => {
    const event = notes(step, "runs"), session = notes(step, "session"), proposal = proposalId(step);
    const claim = session?.phase === "session" ? ports.readClaim(session.sessionClaimId)?.outcome : undefined;
    const record = proposal === undefined ? undefined : ports.proposals.readChainProposal(proposal);
    const group = record?.snapshot.chainSteps?.find(candidate => candidate.stepId === step.id);
    return [...new Set([
      ...(event?.phase === "runs" ? event.runIds : []),
      ...(claim?.state === "started" ? claim.runIds : []),
      ...(record?.rows.flatMap(({ rowId, result }) => group?.rowIds.includes(rowId) === true && result.state === "applied"
        && record.snapshot.rows.find(row => row.id === rowId)?.operation.kind !== "run-action" ? result.runIds : []) ?? []),
    ])];
  };
  const progress = (chain: AssistantChain, state: AssistantChain["state"], step?: Step, next: Step["state"] = "pending",
    event?: AssistantChainEvent, failureReason?: string) => ports.store.recordProgress({ id: chain.id, expectedRevision: chain.revision, state, at: now(),
    ...(step === undefined ? {} : { step: { id: step.id, state: next, ...(event === undefined ? {} : { event }),
      ...(failureReason === undefined ? {} : { failureReason }) } }) });
  const label = (operation: AssistantChainOperation | undefined): string => {
    if (operation === undefined) return "Step";
    if (operation.kind === "lookup") return "Look up people";
    if (operation.kind === "action") return operation.action === "answer-save" ? "Request save verification"
      : operation.action === "cancel" ? "Cancel run" : operation.action === "pause" ? "Pause run" : "Resume run";
    if (operation.kind === "rerun") return operation.dryRun ? "Dry rerun" : "Rerun";
    return `${operation.kind === "session" ? "Read" : operation.dryRun ? "Dry run" : "Start"} ${ports.label(operation.workflow)}`;
  };
  function render(chain: AssistantChain, includeNotice = true): AssistantReplyPart[] {
    const halted = chain.state === "failed" || chain.state === "stopped";
    const failed = chain.steps.find(step => step.state === "failed" || step.state === "stopped");
    const steps: Extract<AssistantReplyPart, { kind: "plan" }>["steps"] = chain.steps.map(step => ({
      runs: [{ kind: "plain", text: label(step.operation) }],
      state: step.state === "stopped" ? step.id === failed?.id ? "failed" : "skipped"
        : halted && (step.state === "pending" || step.state === "waiting-for-yes") ? "skipped" : step.state,
    }));
    const parts: AssistantReplyPart[] = [{ kind: "plan", steps }];
    for (const step of chain.steps.filter(step => step.state === "running")) {
      for (const id of runIds(step)) {
        const record = ports.runs.read(id);
        if (record.state === "present") parts.push({ ...assistantSessionPart(record.run, label(step.operation)),
          meta: `Step ${String(step.ordinal)} of ${String(steps.length)} · ${label(step.operation)}` });
      }
    }
    if (includeNotice && failed !== undefined) {
      const reason = failed.failureReason ?? "Stopped.";
      parts.push(plain(`Step ${String(failed.ordinal)} ${label(failed.operation)}: ${reason}`));
    }
    return parts;
  }
  function persistedOperation(step: z.infer<typeof Parameters>["steps"][number], table: AssistantReferenceTable): AssistantChainOperation {
    if (step.kind === "lookup") return AssistantChainOperationSchema.parse({ ...step, query: capture(step.query, table) });
    if (step.kind === "session") return AssistantChainOperationSchema.parse({ kind: step.kind, workflow: step.workflow, entries: [capture(step.entry, table)] });
    if (step.kind === "start") return AssistantChainOperationSchema.parse({ ...step, entries: Array.isArray(step.entries)
      ? step.entries.map(entry => capture(entry, table)) : step.entries });
    return AssistantChainOperationSchema.parse({ ...step, run: table.resolve(step.run, ["R"]) });
  }

  async function advance(id: string, attempt: AssistantM1Attempt, context: AssistantToolContext, retry: boolean) {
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
    const mayRetryRun = (record: ReturnType<typeof run>) => record.envelope.dryRun
      && record.lifecycle.state === "terminal" && record.lifecycle.outcome !== "done";
    const needsReview = (step: Step) => retry && (step.state === "failed" || step.state === "stopped"
      && reviewedOutcomes(step).some(({ row, result }) => result.state === "refused" || result.state === "applied"
        && row.operation.kind !== "run-action" && result.runIds.some(id => mayRetryRun(run(id)))));
    const change = (state: AssistantChain["state"], step: Step, next: Step["state"], event?: AssistantChainEvent, reason?: string) => {
      chain = progress(get(id), state, step, next, event, reason);
      current = stepById(step.id);
    };
    const prepare = async (step: Step) => {
      const operation = step.operation;
      if (operation === undefined || operation.kind === "lookup" || operation.kind === "session") throw refused();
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
      const completedAttachments = new Set<string>();
      const completedFileDigests = new Map<string, number>();
      for (const { row } of applied) {
        if (row.operation.kind !== "workflow-start") continue;
        if (row.operation.attachmentId !== undefined) completedAttachments.add(row.operation.attachmentId);
        else if (row.display.kind === "file") {
          const { sha256 } = FileSubmission.parse(row.operation.submission).document;
          completedFileDigests.set(sha256, (completedFileDigests.get(sha256) ?? 0) + 1);
        }
      }
      const name = operation.kind === "start" ? "propose_workflow_start" : operation.kind === "rerun" ? "propose_rerun" : "propose_run_action";
      const tool = ports.plugins().flatMap(plugin => plugin.tools).find(tool => tool.name === name);
      if (tool?.kind !== "proposal") throw refused();
      let input: unknown;
      if (operation.kind === "start") {
        const source = Array.isArray(operation.entries) ? undefined : chain.steps[operation.entries.peopleFrom - 1];
        const completed = source === undefined ? undefined : notes(source, "done");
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
          throw new StepFailure("ASSISTANT_PROPOSAL_REFUSED", "Couldn’t uniquely match the PDFs that already ran.");
        const entries = remaining !== undefined ? remaining.map(entry => expand(entry, local.references))
          : completed?.phase === "done" ? completed.people?.map(entry => reference(entry, local.references)) : undefined;
        if (entries?.length === 0 && (completedAttachments.size > 0 || completedFileDigests.size > 0)) return undefined;
        if (entries === undefined || entries.length === 0) throw new StepFailure("ASSISTANT_READ_UNAVAILABLE", "No people were found for this step.");
        if (completed?.phase === "done" && completed.people !== undefined) draftParts.push({
          kind: "bullets", items: completed.people.map(person => [{ kind: "value", value: person.display }]),
        });
        input = { workflow: operation.workflow, entries, dryRun: operation.dryRun };
      } else {
        const target = reference(operation.run, local.references);
        if (operation.kind === "rerun") input = { run: target, dryRun: operation.dryRun };
        else {
          const source = operation.action === "answer-save" ? chain.steps[operation.checkFrom - 1] : undefined;
          const checks = source?.state === "done" && source.ordinal < step.ordinal && source.operation?.kind === "session"
            && source.operation.workflow === "ucpath-check" ? runIds(source) : [];
          if (operation.action === "answer-save" && checks.length !== 1) throw new StepFailure("ASSISTANT_READ_UNAVAILABLE", "There’s no finished Check in UCPath run.");
          const checkRun = checks[0] === undefined ? undefined : run(checks[0]);
          const check = checkRun === undefined ? null : local.references.issue("R", checkRun.envelope.runId, "Check in UCPath", checkRun.envelope.runId, checkRun.version);
          input = { run: target, action: operation.action, check };
        }
      }
      const draft = await tool.prepare(input, local);
      check();
      return { ...draft, rows: remainingAssistantChainRows(draft.rows, applied.map(({ row }) => row)) };
    };
    const review = async (steps: readonly Step[]) => {
      const drafts: { stepId: string; draft: AssistantProposalDraft }[] = [];
      for (const step of steps) {
        current = step;
        const draft = await prepare(step);
        if (draft !== undefined) draftParts.push(...assistantProposalParts(draft, false));
        if (draft?.failure !== undefined) throw new StepFailure("ASSISTANT_PROPOSAL_REFUSED", "Preflight failed.");
        if (draft === undefined || draft.rows.length === 0) {
          if (step.ordinal === chain.steps.find(candidate => candidate.state !== "done")?.ordinal) change("running", step, "done", { phase: "done" });
          else change("running", step, "pending", { phase: "done" });
        } else drafts.push({ stepId: step.id, draft });
      }
      if (drafts.length === 0) return undefined;
      const waiting = new Set(drafts.map(draft => draft.stepId));
      chain = { ...chain, state: "waiting-for-yes", steps: chain.steps.map(step => waiting.has(step.id) ? { ...step, state: "waiting-for-yes" } : step) };
      if (!drafts.some(({ draft }) => draft.reply !== undefined)) draftParts.push(plain("Reply yes to approve these steps."));
      return answer(drafts);
    };
    const wait = (runId: string) => waitForChainRun(runId, run, { signal, check, readOnly: current?.operation?.kind === "session", observe: ports.onRunChange });
    try {
      check();
      const bound = attempt.acceptedTurn.proposalAnswer;
      if (bound !== null) {
        const record = ports.proposals.readChainProposal(bound.proposalId);
        if (record?.snapshot.conversationId !== chain.conversationId
          || record.snapshot.chainSteps?.every(group => proposalId(stepById(group.stepId)) === record.snapshot.id) !== true) throw refused();
        current = chain.steps.find(step => step.state !== "done");
        chain = progress(get(id), "running");
        const failure = await ports.proposals.answerChain(attempt, signal, check, stepId => {
          const step = stepById(stepId);
          chain = progress(get(id), "running", step, step.state, { phase: "approved", proposalId: bound.proposalId });
        });
        if (failure !== undefined) {
          current = stepById(failure.stepId);
          draftParts.push(...(failure.duplicateParts ?? []), assistantFailurePart(failure.failure.code, failure.failure.text));
          throw new StepFailure(failure.failure.code, failure.failure.text);
        }
      }
      for (let index = 0; index < chain.steps.length; index++) {
        check();
        const step = chain.steps[index];
        if (step === undefined || step.state === "done") continue;
        current = step;
        const operation = step.operation;
        if (operation === undefined) throw refused();
        const last = step.events.at(-1);
        if (last?.phase === "unknown") return { modelText: "The step outcome is unknown.", parts: [...render(chain),
          assistantFailurePart(unknown, "The step outcome is unknown.") ] };
        if (last?.phase === "done") { change("running", step, "done"); continue; }
        if (step.kind === "saving") {
          const approved = proposalId(step);
          if (approved !== undefined && ports.proposals.hasCurrentChainAnswer(approved, step.id) && !needsReview(step)) {
            change("running", step, "running", { phase: "started" });
            const result = await ports.proposals.runChainStep(approved, step.id, signal, check, wait);
            if (result.unknown === true) throw new StepFailure(unknown, "The step outcome is unknown.");
            if (result.failure !== undefined) {
              draftParts.push(...(result.duplicateParts ?? []));
              throw new StepFailure(result.failure.code, result.failure.text);
            }
            change("running", step, "done", { phase: "done" });
            continue;
          }
          const candidates = depends(operation) ? [step] : chain.steps.slice(index).filter(candidate =>
            candidate.kind === "saving" && candidate.state !== "done" && !depends(candidate.operation) && notes(candidate, "done") === undefined
            && (!hasCurrentAnswer(candidate) || needsReview(candidate)));
          const pending = await review(candidates);
          if (pending !== undefined) return pending;
          continue;
        }
        if (operation.kind === "lookup") {
          change("running", step, "running", { phase: "started" });
          const tool = ports.plugins().flatMap(plugin => plugin.tools).find(tool => tool.name === "find_people");
          if (tool?.kind !== "read") throw refused();
          const result = LookupOutput.parse(tool.output.parse(await tool.invoke({ query: expand(operation.query, local.references) }, local)));
          check();
          if (result.morePeople) throw new StepFailure("ASSISTANT_LIMIT", "The lookup found too many people.");
          const people = result.people.map(({ person }) => {
            const entry = local.references.resolve(person, ["P"]);
            return { ...entry, kind: "P" as const };
          });
          draftParts.push(plain(people.length === 0 ? "No people found." : `${String(people.length)} found.`));
          change("running", step, "done", { phase: "done", people });
        } else if (operation.kind === "session") {
          const prior = runIds(step);
          const session = notes(step, "session");
          const claimed = session?.phase === "session" ? ports.readClaim(session.sessionClaimId)?.outcome : undefined;
          if (claimed?.state === "claimed" || claimed?.state === "unknown" || session !== undefined && claimed === undefined)
            throw new StepFailure(unknown, "The step outcome is unknown.");
          const observed = prior.filter(id => { const { lifecycle } = run(id); return lifecycle.state !== "terminal" || lifecycle.outcome === "done"; });
          change("running", step, "running", { phase: "started" });
          const started = observed.length > 0 ? observed : (await ports.session.start(attempt.acceptedTurn, {
            workflowId: operation.workflow,
            entries: operation.entries.map(entry => local.references.expandArgument(expand(entry, local.references), ["P", "E", "X"])),
          }, "ask", signal, check, { id: step.id, claim: (claim, admit) => ports.atomic(() => {
            if (!admit()) return false;
            change("running", step, "running", { phase: "session", sessionClaimId: claim.actionId });
            return true;
          }) })).map(record => record.envelope.runId);
          change("running", step, "running", { phase: "runs", runIds: started });
          for (const runId of started) await wait(runId);
          change("running", step, "done", { phase: "done" });
        }
      }
      chain = get(id);
      if (chain.steps.some(step => step.state !== "done")) throw refused();
      chain = progress(chain, "done");
      return answer();
    } catch (error) {
      if (current === undefined) throw error;
      chain = get(id);
      if (signal.aborted && chain.state === "stopped") return answer();
      const step = stepById(current.id);
      if (signal.aborted) {
        change("stopped", step, "stopped", { phase: "stopped" });
        return answer();
      }
      const code: AssistantFailureCode | undefined = error instanceof AssistantToolRefusal || error instanceof AssistantAuthorizationError ? error.code : undefined;
      const unproved = code === unknown || error instanceof StepFailure && error.code === unknown
        || (code === undefined && !(error instanceof StepFailure) && step.state === "running" && step.kind === "saving");
      const reason = error instanceof StepFailure ? error.text : code === undefined ? "Couldn’t finish this step." : ASSISTANT_FAILURES[code];
      change("failed", step, "failed", { phase: unproved ? "unknown" : "failed" }, reason);
      return answer();
    } finally { live.delete(id); }
  }

  return Object.freeze({
    latest: ports.store.latest,
    render,
    async propose(input: unknown, attempt: AssistantM1Attempt, context: AssistantToolContext, selectWorkflow: (value: string, kind: "session" | "start") => string) {
      const plan = Parameters.parse(input);
      if (plan.steps.length > 5) return { modelText: "A chain can have at most five steps.", parts: [plain("A chain can have at most five steps.")] };
      const steps = plan.steps.map(value => {
        const selected = value.kind === "session" || value.kind === "start" ? { ...value, workflow: selectWorkflow(value.workflow, value.kind) } : value;
        const operation = persistedOperation(selected, context.references);
        return { id: randomUUID(), kind: assistantChainStepKind(operation), operation };
      });
      if (steps.some(({ operation }, index) => {
        if (operation.kind !== "action" || operation.action !== "answer-save") return false;
        const source = steps[operation.checkFrom - 1]?.operation;
        return operation.checkFrom > index || source?.kind !== "session" || source.workflow !== "ucpath-check";
      })) throw refused();
      context.assertCurrent();
      const chain = ports.store.create({ id: randomUUID(), conversationId: context.conversationId, operatorId: LOCAL_OPERATOR_ACTOR_ID, steps, at: now() });
      return advance(chain.id, attempt, context, false);
    },
    answer: (chain: AssistantChain, attempt: AssistantM1Attempt, context: AssistantToolContext) => advance(chain.id, attempt, context, false),
    retry: (chain: AssistantChain, attempt: AssistantM1Attempt, context: AssistantToolContext) => advance(chain.id, attempt, context, true),
    refusePreview(id: string, stepId: string, reason: string) {
      const chain = get(id), step = chain.steps.find(step => step.id === stepId);
      if (step?.kind !== "saving") throw refused();
      progress(chain, "failed", step, "failed", { phase: "failed" }, reason);
    },
    stopWaitingForAnswer(conversationId: string, expiredProposalId: string) {
      let chain = ports.store.latest(conversationId);
      if (chain?.state !== "waiting-for-yes") return;
      for (const step of chain.steps) {
        if (step.state === "waiting-for-yes" && proposalId(step) === expiredProposalId)
          chain = progress(chain, "stopped", step, "stopped", { phase: "stopped" });
      }
    },
    issue(chainId: string, drafts: Drafts, at: Parameters<ProposalOwner["issueChain"]>[1]) {
      const proposal = ports.proposals.issueChain(drafts, at);
      for (const draft of drafts) {
        const chain = get(chainId), step = chain.steps.find(step => step.id === draft.stepId);
        if (step === undefined || chain.conversationId !== at.conversationId) throw refused();
        progress(chain, "waiting-for-yes", step, "waiting-for-yes", { phase: "proposal", proposalId: proposal.snapshot.id });
      }
    },
    stopRun(runId: string) {
      for (const id of live.keys()) {
        const chain = get(id), step = chain.steps.find(step => step.state === "running" && runIds(step).some(active => active === runId));
        if (step === undefined) continue;
        progress(chain, "stopped", step, "stopped", { phase: "stopped" });
        live.get(id)?.abort();
      }
    },
    settleInterrupted() {
      for (const chain of ports.store.interrupted()) {
        const step = chain.steps.find(step => step.state === "running");
        progress(chain, "stopped", step, "stopped", step === undefined ? undefined : { phase: "stopped" });
      }
    },
  });
}
export type AssistantChains = ReturnType<typeof createAssistantChains>;
