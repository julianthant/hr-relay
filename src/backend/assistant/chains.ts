import { randomUUID } from "node:crypto";
import { z } from "zod";
import { LOCAL_OPERATOR_ACTOR_ID } from "../../rules/identity/ids.js";
import {
  AssistantChainOperationSchema, AssistantChainTextSchema, assistantChainStepKind, type AssistantChain,
  type AssistantChainOperation,
} from "../storage/sqlite/assistant-chains.js";
import type { AssistantM1Attempt } from "../storage/sqlite/assistant-history.js";
import { AssistantToolRefusal, referenceSchema, type AssistantPlugin, type AssistantToolContext } from "./plugins/plugin.js";
import type { AssistantReferenceTable } from "./references.js";
import { AssistantRunActionSchema } from "../../models/run/lifecycle-command.js";
import { plain, refused, proposalId, type Drafts, type ChainPorts, type ChainState, type ProposalOwner, chainState } from "./chain-state.js";
import { advanceChain } from "./chain-execution.js";

const text = z.string().min(1).max(400);
const workflow = z.string().min(1).max(80);
const staticEntries = z.array(text).min(1).max(20);
const Parameters = z.strictObject({ steps: z.array(z.union([
  z.strictObject({ kind: z.literal("lookup"), query: text }),
  z.strictObject({ kind: z.literal("session"), workflow, entry: text }),
  z.strictObject({ kind: z.literal("start"), workflow, entries: z.union([staticEntries, z.strictObject({ peopleFrom: z.number().int().min(1).max(5) })]), dryRun: z.boolean() }),
  z.strictObject({ kind: z.literal("rerun"), run: referenceSchema("R"), dryRun: z.boolean() }),
  z.strictObject({ kind: z.literal("action"), run: referenceSchema("R"), action: AssistantRunActionSchema }),
  z.strictObject({ kind: z.literal("action"), run: referenceSchema("R"), action: z.literal("answer-save"), checkFrom: z.number().int().min(1).max(5) }),
])).min(1) });
const output = z.strictObject({ status: z.literal("proposed") });
export const ASSISTANT_CHAIN_TOOL = "propose_chain";
export function assistantChainPlugin(): AssistantPlugin {
  return { domain: "chains", tools: [{ kind: "proposal", tier: "leaves-machine", name: ASSISTANT_CHAIN_TOOL, parameters: Parameters,
    description: "Plan up to five steps: lookup people, session for one read, or start/rerun/action after yes. Reference earlier steps by 1-based peopleFrom for start or checkFrom for answer-save after a Check in UCPath session.",
    output, privacy: [], prepare: () => { throw new AssistantToolRefusal("ASSISTANT_PROPOSAL_REFUSED"); } }] };
}
export const isChainRetry = (message: string): boolean => /^retry[.!]?$/iu.test(message.trim());

function capture(source: string, table: AssistantReferenceTable) {
  return AssistantChainTextSchema.parse(table.segments(source).map(segment => segment.kind === "text" ? segment.text : segment.entry));
}
export { remainingAssistantChainRows } from "./chain-execution.js";

function persistedOperation(step: z.infer<typeof Parameters>["steps"][number], table: AssistantReferenceTable): AssistantChainOperation {
  if (step.kind === "lookup") return AssistantChainOperationSchema.parse({ ...step, query: capture(step.query, table) });
  if (step.kind === "session") return AssistantChainOperationSchema.parse({ kind: step.kind, workflow: step.workflow, entries: [capture(step.entry, table)] });
  if (step.kind === "start") return AssistantChainOperationSchema.parse({ ...step, entries: Array.isArray(step.entries)
    ? step.entries.map(entry => capture(entry, table)) : step.entries });
  return AssistantChainOperationSchema.parse({ ...step, run: table.resolve(step.run, ["R"]) });
}
function chainProposal(state: ChainState) {
  const { ports, now } = state;
  return async (input: unknown, attempt: AssistantM1Attempt, context: AssistantToolContext, selectWorkflow: (value: string, kind: "session" | "start") => string) => {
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
    return advanceChain(state, chain.id, attempt, { context, retry: false });
  };
}

function chainControls(state: ChainState) {
  const { ports, get, progress, runIds, live } = state;
  return {
    originalProposalSource(conversationId: string, retryId: string) {
      const chain = ports.store.latest(conversationId);
      for (const step of chain?.steps ?? []) {
        const proposals = step.events.flatMap(event => event.phase === "proposal" ? [event.proposalId] : []);
        const first = proposals[0];
        if (first !== undefined && proposals.some(id => ports.proposals.readChainProposal(id)?.snapshot.sourceMessageId === retryId))
          return ports.proposals.readChainProposal(first)?.snapshot.sourceMessageId;
      }
      return undefined;
    },
    refusePreview(id: string, stepId: string, reason: string) {
      const chain = get(id), step = chain.steps.find(step => step.id === stepId);
      if (step?.kind !== "saving") throw refused();
      progress(chain, "failed", step, { next: "failed", event: { phase: "failed" }, failureReason: reason });
    },
    stopWaitingForAnswer(conversationId: string, expiredProposalId: string) {
      let chain = ports.store.latest(conversationId);
      if (chain?.state !== "waiting-for-yes") return;
      for (const step of chain.steps) {
        if (step.state === "waiting-for-yes" && proposalId(step) === expiredProposalId)
          chain = progress(chain, "stopped", step, { next: "stopped", event: { phase: "stopped" } });
      }
    },
    issue(chainId: string, drafts: Drafts, at: Parameters<ProposalOwner["issueChain"]>[1]) {
      const proposal = ports.proposals.issueChain(drafts, at);
      for (const draft of drafts) {
        const chain = get(chainId), step = chain.steps.find(step => step.id === draft.stepId);
        if (step === undefined || chain.conversationId !== at.conversationId) throw refused();
        progress(chain, "waiting-for-yes", step, { next: "waiting-for-yes", event: { phase: "proposal", proposalId: proposal.snapshot.id } });
      }
    },
    stopRun(runId: string) {
      for (const id of live.keys()) {
        const chain = get(id), step = chain.steps.find(step => step.state === "running" && runIds(step).some(active => active === runId));
        if (step === undefined) continue;
        progress(chain, "stopped", step, { next: "stopped", event: { phase: "stopped" } });
        live.get(id)?.abort();
      }
    },
    settleInterrupted() {
      for (const chain of ports.store.interrupted()) {
        const step = chain.steps.find(step => step.state === "running");
        progress(chain, "stopped", step, { next: "stopped", event: step === undefined ? undefined : { phase: "stopped" } });
      }
    },
  };
}

export function createAssistantChains(ports: ChainPorts) {
  const state = chainState(ports);
  return Object.freeze({
    latest: ports.store.latest,
    render: state.render,
    propose: chainProposal(state),
    answer: (chain: AssistantChain, attempt: AssistantM1Attempt, context: AssistantToolContext) => advanceChain(state, chain.id, attempt, { context, retry: false }),
    retry: (chain: AssistantChain, attempt: AssistantM1Attempt, context: AssistantToolContext) => advanceChain(state, chain.id, attempt, { context, retry: true }),
    ...chainControls(state),
  });
}
export type AssistantChains = ReturnType<typeof createAssistantChains>;
