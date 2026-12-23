import { ASSISTANT_START_ROWS_MAX, type AssistantReplyPart } from "../../models/dashboard/assistant.js";
import type { Clock } from "../../rules/time/clock.js";
import { requireTrustRun } from "../runs/trust/run-reader.js";
import type { RunRecordService } from "../runs/lifecycle/run-record-service.js";
import type { AssistantChain, AssistantChainEvent, AssistantChainOperation, AssistantChainRepository } from "../storage/sqlite/assistant-chains.js";
import type { AssistantProposalRepository } from "../storage/sqlite/assistant-proposals.js";
import type { createAssistantSessionAuthorization } from "./authorization.js";
import { AssistantToolRefusal, type AssistantPlugin, type AssistantProposalDraft } from "./plugins/plugin.js";
import type { AssistantPluginDeps } from "./plugins/registry.js";
import { assistantSessionPart } from "./replies.js";
import { FILE_STOP, type AssistantTypedProposals } from "./typed-proposals.js";

export const plain = (text: string): AssistantReplyPart => ({ kind: "text", runs: [{ kind: "plain", text }] });
export const refused = () => new AssistantToolRefusal("ASSISTANT_PROPOSAL_REFUSED");
export type Step = AssistantChain["steps"][number];
export type Drafts = readonly Readonly<{ stepId: string; draft: AssistantProposalDraft }>[];
export type ProposalOwner = Pick<AssistantTypedProposals, "issueChain" | "answerChain" | "readChainProposal" | "hasCurrentChainAnswer" | "hasQueuedFiles" | "runChainStep">;
export type ChainPorts = Readonly<{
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
}>;
export const notes = (step: Step, phase: AssistantChainEvent["phase"]) => step.events.findLast(event => event.phase === phase);
export const proposalId = (step: Step) => {
  const event = notes(step, "proposal");
  return event?.phase === "proposal" ? event.proposalId : undefined;
};
function label(ports: ChainPorts, operation: AssistantChainOperation | undefined): string {
  if (operation === undefined) return "Step";
  if (operation.kind === "lookup") return "Look up people";
  if (operation.kind === "action") return operation.action === "answer-save" ? "Request save verification"
    : operation.action === "cancel" ? "Cancel run" : operation.action === "pause" ? "Pause run" : "Resume run";
  if (operation.kind === "rerun") return operation.dryRun ? "Dry rerun" : "Rerun";
  return `${operation.kind === "session" ? "Read" : operation.dryRun ? "Dry run" : "Start"} ${ports.label(operation.workflow)}`;
}
export const stoppedForFiles = (event: AssistantChainEvent | undefined) => event?.phase === "stopped" && event.reason === "files-changed";

function renderChain(ports: ChainPorts, runIds: (step: Step) => string[], chain: AssistantChain, includeNotice: boolean): AssistantReplyPart[] {
  const caption = (operation: AssistantChainOperation | undefined) => label(ports, operation);
  const halted = chain.state === "failed" || chain.state === "stopped";
  const failed = chain.steps.find(step => step.state === "failed" || step.state === "stopped");
  const steps: Extract<AssistantReplyPart, { kind: "plan" }>["steps"] = chain.steps.map(step => ({
    runs: [{ kind: "plain", text: caption(step.operation) }],
    state: step.state === "stopped" ? step.id === failed?.id ? "failed" : "skipped"
      : halted && (step.state === "pending" || step.state === "waiting-for-yes") ? "skipped" : step.state,
  }));
  const started: AssistantReplyPart[] = [];
  const fileStop = stoppedForFiles(failed?.events.at(-1));
  for (const step of chain.steps.filter(step => step.state === "running" || fileStop && (step.state === "done" || step.id === failed?.id))) {
    for (const id of runIds(step)) {
      const record = ports.runs.read(id);
      if (record.state === "present") started.push({ ...assistantSessionPart(record.run, caption(step.operation)),
        meta: `Step ${String(step.ordinal)} of ${String(steps.length)}` });
    }
  }
  const parts: AssistantReplyPart[] = [{ kind: "plan", steps }, ...started.slice(0, ASSISTANT_START_ROWS_MAX)];
  const more = started.length - ASSISTANT_START_ROWS_MAX;
  if (more > 0) parts.push(plain(more === 1 ? "1 more run is in Queue." : `${String(more)} more runs are in Queue.`));
  if (includeNotice && failed !== undefined) parts.push(plain(fileStop ? FILE_STOP : failed.failureReason ?? "Stopped."));
  return parts;
}

export function chainState(ports: ChainPorts) {
  const live = new Map<string, AbortController>();
  const now = () => ports.clock.now().toISOString();
  const get = (id: string) => ports.store.read(id) ?? (() => { throw refused(); })();
  const run = (id: string) => requireTrustRun(ports.runs, id);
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
  const progress = (chain: AssistantChain, state: AssistantChain["state"], step?: Step,
    update?: { next: Step["state"]; event?: AssistantChainEvent; failureReason?: string }) => {
    const { next = "pending", event, failureReason } = update ?? {};
    return ports.store.recordProgress({ id: chain.id, expectedRevision: chain.revision, state, at: now(),
      ...(step === undefined ? {} : { step: { id: step.id, state: next, ...(event === undefined ? {} : { event }),
        ...(failureReason === undefined ? {} : { failureReason }) } }) });
  };
  const stopForFiles = (chain: AssistantChain, step: Step) =>
    progress(chain, "stopped", step, { next: "stopped", event: { phase: "stopped", reason: "files-changed" } });
  const startSaving = (chain: AssistantChain, step: Step) => ports.atomic(() => {
    if (ports.proposals.hasQueuedFiles(chain.conversationId)) return stopForFiles(chain, step);
    return progress(chain, "running", step, { next: "running", event: { phase: "started" } });
  });
  const render = (chain: AssistantChain, includeNotice = true) => renderChain(ports, runIds, chain, includeNotice);
  return { ports, live, now, get, run, runIds, progress, startSaving, stopForFiles, render };
}

export type ChainState = ReturnType<typeof chainState>;
