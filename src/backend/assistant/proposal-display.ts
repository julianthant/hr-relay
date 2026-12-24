import { z } from "zod";
import type { AssistantInline, AssistantM1ConversationView, AssistantProposalMark, AssistantProposalRow, AssistantReplyPart } from "../../models/dashboard/assistant.js";
import type { RenderedAssistantProposal } from "../storage/sqlite/assistant-proposals.js";
import { descriptorRuntimeNodes, runtimeNodeLabel, workflowDryRunSupport, type AnyWorkflowDescriptor } from "../../workflow-kit/workflow.js";
import { PersonLookupCanonicalInput } from "../../models/workflows/person-lookup/input.js";
import { EmergencyContactInputSchema } from "../../models/workflows/emergency-contact/input.js";
import { SchemaBoundCanonicalValueSchema } from "../../models/validation/schema-bound-value.js";
import type { AssistantProposalDraft } from "./plugins/plugin.js";
import { assistantSkippedRunLink } from "./replies.js";
import { duplicateReason, guardsStart, type ProposalDuplicate } from "./proposal-guard.js";

function personDisplay(input: unknown): AssistantProposalRow["display"] {
  const parsed = PersonLookupCanonicalInput.safeParse(input);
  if (!parsed.success) return { kind: "request" };
  const value = parsed.data, name = value.mode === "match" ? `${value.lastName}, ${value.firstName}` : value.name;
  if (name === undefined && !("emplId" in value)) return { kind: "request" };
  return { kind: "person", ...(name === undefined ? {} : { name }), ...("emplId" in value && value.emplId !== undefined ? { employeeId: value.emplId } : {}) };
}

export function plannedRowDisplay(workflowId: string, input: unknown, fileName: () => string | undefined = () => undefined): AssistantProposalRow["display"] {
  const bound = SchemaBoundCanonicalValueSchema.safeParse(input);
  if (!bound.success) return { kind: "request" };
  if (PDF_START_WORKFLOWS.has(workflowId)) {
    const name = EmergencyContactInputSchema.safeParse(bound.data.value).success ? fileName() : undefined;
    return name === undefined ? { kind: "request" } : { kind: "file", fileName: name, formType: "emergency-contact" };
  }
  if (workflowId === "person-lookup") return personDisplay(bound.data.value);
  const document = z.object({ documentNumber: z.string().min(1).max(40) }).safeParse(bound.data.value);
  if (document.success) return { kind: "document", documentNumber: document.data.documentNumber };
  const person = z.object({ emplId: z.string().min(1) }).safeParse(bound.data.value);
  return person.success ? { kind: "person", employeeId: person.data.emplId } : { kind: "request" };
}
export function dryRunStopStep(descriptor: AnyWorkflowDescriptor): string | undefined {
  const support = workflowDryRunSupport(descriptor);
  if (support.state !== "supported") return undefined;
  const boundary = "firstTransactionNodeId" in support ? support.firstTransactionNodeId
    : "firstPublicationNodeId" in support ? support.firstPublicationNodeId : support.firstDelegationNodeId;
  const node = descriptorRuntimeNodes(descriptor).find(candidate => candidate.id === boundary);
  return node === undefined ? undefined : runtimeNodeLabel(node);
}
const READ_ONLY_EFFECT = "Reads data and saves nothing.";
export const startEffect = (descriptor: AnyWorkflowDescriptor, dryRun: boolean) => {
  if (!dryRun) return guardsStart(descriptor, false) ? "Runs for real and saves." : READ_ONLY_EFFECT;
  const step = dryRunStopStep(descriptor);
  return step === undefined ? "Stops before the commit." : `Stops before the commit: ${step}.`;
};

export function rowRuns(row: Pick<AssistantProposalRow, "title" | "subtitle" | "display">): AssistantInline[] {
  const { display } = row, value = (text: string): AssistantInline => ({ kind: "value", value: text });
  if (display.kind === "file") return [value(display.fileName), ...(row.subtitle === undefined ? [] : [{ kind: "plain" as const, text: ` · ${row.subtitle}` }])];
  if (display.kind === "person") {
    const name = display.name ?? row.title;
    return [value(name), ...(display.employeeId === undefined || display.employeeId === name ? [] : [{ kind: "plain" as const, text: " · EID " }, value(display.employeeId)])];
  }
  if (display.kind === "document") return [value(row.title), ...(display.documentNumber === row.title ? [] : [{ kind: "plain" as const, text: " · Document " }, value(display.documentNumber)])];
  return [value(row.title), ...(row.subtitle === undefined ? [] : [{ kind: "plain" as const, text: ` · ${row.subtitle}` }])];
}

export function skippedRuns(row: Parameters<typeof rowRuns>[0], match: ProposalDuplicate, lead = "Skipped"): AssistantInline[] {
  return [...rowRuns(row), { kind: "plain", text: ` · ${lead}: ` }, assistantSkippedRunLink(match.run, duplicateReason(match))];
}

const plain = (text: string): AssistantReplyPart => ({ kind: "text", runs: [{ kind: "plain", text }] });
export type TypedProposalDraft = AssistantProposalDraft & Readonly<{ pdfReview?: readonly string[] }>;

function confirmation(draft: TypedProposalDraft) {
  const count = draft.rows.length;
  if (draft.dryRun) return count === 1 ? "Reply yes to start this dry run, or tell me what to change."
    : `Reply yes to start all ${String(count)} dry runs, or tell me which to skip or change.`;
  if (draft.effect === READ_ONLY_EFFECT) return count === 1 ? "Reply yes to start, or tell me what to change."
    : `Reply yes to start all ${String(count)}, or tell me which to skip or change.`;
  if (draft.pdfReview !== undefined) return `Reply yes to start ${count === 1 ? "this run" : `all ${String(count)} runs`}.`;
  if (draft.options === null) return "Reply yes to make this change, or tell me what to change.";
  return count === 1 ? "Reply yes to file it, or tell me what to change." : `Reply yes to save all ${String(count)}, or tell me which to skip or change.`;
}

function proposalDetails(draft: TypedProposalDraft, ask: boolean): AssistantReplyPart[] {
  if (draft.failure !== undefined) return [draft.failure];
  if (draft.rows.length === 0) return [plain("Every row was skipped.")];
  const options = draft.options === null ? [] : [plain(`Runs in a ${draft.options.browserMode === "headed" ? "visible" : "hidden"} browser, screenshots ${draft.options.captureBrowserScreenshots ? "on" : "off"}.`)];
  return [...options, ...(draft.pdfReview?.map(plain) ?? []), plain(draft.effect),
    ...(ask ? [plain(confirmation(draft))] : [])];
}

export function assistantProposalParts(draft: TypedProposalDraft, ask = true): AssistantReplyPart[] {
  if (draft.reply !== undefined) return ask || draft.reply.length === 1 ? [...draft.reply] : draft.reply.slice(0, -1);
  if (draft.label === "" && draft.failure !== undefined) return [draft.failure];
  const bullets = [...(draft.preview ?? draft.rows.map(rowRuns)), ...(draft.skipped ?? [])];
  return [
    { kind: "text", runs: [...(draft.dryRun ? [{ kind: "plain" as const, text: "Dry run, saves nothing. " }] : []), { kind: "bold", text: draft.label }] },
    ...(bullets.length === 0 ? [] : [{ kind: "bullets" as const, items: bullets.map(item => [...item]) }]),
    ...proposalDetails(draft, ask),
  ];
}

function proposalStart(parts: readonly AssistantReplyPart[], { label, chain, saveDecision }: RenderedAssistantProposal): number {
  if (chain) return 0;
  if (saveDecision) return parts.findLastIndex(part => part.kind === "bullets");
  return parts.findLastIndex(part => part.kind === "text" && part.runs.some(run => run.kind === "bold" && run.text === label));
}

type ViewedMessage = AssistantM1ConversationView["messages"][number];
export function chainRequest(drafts: readonly Pick<AssistantProposalDraft, "reply">[]): AssistantReplyPart {
  return (drafts.length === 1 ? drafts[0].reply?.at(-1) : undefined) ?? plain("Reply yes to approve these steps.");
}

export function acceptedAnswer(message: ViewedMessage | undefined): { messageId: string; at: string } | undefined {
  const recording = message?.payload.recording;
  return recording?.kind === "accepted-turn" ? { messageId: recording.acceptedTurn.messageId, at: recording.acceptedTurn.acceptedAt } : undefined;
}

function markLifecycle(lifecycle: RenderedAssistantProposal["lifecycle"], messages: readonly ViewedMessage[]) {
  if (lifecycle.state !== "answered") return lifecycle;
  const answer = acceptedAnswer(messages.find(message => message.id === lifecycle.answerMessageId));
  if (answer === undefined) throw new Error(`assistant-proposal-answer-missing:${lifecycle.answerMessageId}`);
  return { state: lifecycle.state, answer };
}

export function assistantProposalMarks(rendered: readonly RenderedAssistantProposal[], messages: AssistantM1ConversationView["messages"]): AssistantProposalMark[] {
  return messages.flatMap(message => {
    const proposal = rendered.find(candidate => candidate.messageId === message.id);
    const from = proposal === undefined ? -1 : proposalStart(message.payload.parts, proposal);
    return proposal === undefined || from < 0 ? [] : [{ messageId: message.id, from, ...markLifecycle(proposal.lifecycle, messages) }];
  });
}
export const PDF_START_WORKFLOWS = new Set(["emergency-contact"]);
export const prompt = (text: string, dryRun: boolean): AssistantProposalDraft => ({
  label: "", dryRun, options: null, rows: [], effect: "", failure: plain(text),
});
export const rosterMissing = (dryRun: boolean) => prompt("Choose a current reference spreadsheet in Start run.", dryRun);
