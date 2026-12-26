import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type {
  AssistantInline, AssistantM1ConversationView, AssistantProposalFact, AssistantProposalMark, AssistantProposalOptions, AssistantProposalPlan, AssistantProposalRow,
  AssistantProposalStep, AssistantReplyPart,
} from "../../models/dashboard/assistant.js";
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
function dryRunStopStep(descriptor: AnyWorkflowDescriptor): string | undefined {
  const support = workflowDryRunSupport(descriptor);
  if (support.state !== "supported") return undefined;
  const boundary = "firstTransactionNodeId" in support ? support.firstTransactionNodeId
    : "firstPublicationNodeId" in support ? support.firstPublicationNodeId : support.firstDelegationNodeId;
  const node = descriptorRuntimeNodes(descriptor).find(candidate => candidate.id === boundary);
  return node === undefined ? undefined : runtimeNodeLabel(node);
}
const SAVES_NOTHING = { label: "Saves", value: "Nothing" } as const;
const READ_ONLY_EFFECT: AssistantProposalFact = { ...SAVES_NOTHING, line: "Reads data and saves nothing." };
const REAL_EFFECT: AssistantProposalFact = { label: "Saves", value: "Yes", line: "Runs for real and saves.", saves: true };
export function startEffect(descriptor: AnyWorkflowDescriptor, dryRun: boolean): AssistantProposalFact {
  if (!dryRun) return guardsStart(descriptor, false) ? REAL_EFFECT : READ_ONLY_EFFECT;
  const step = dryRunStopStep(descriptor);
  return { ...SAVES_NOTHING, line: step === undefined ? "Stops before the commit." : `Stops before the commit: ${step}.` };
}

const BROWSER_LABEL = "Browser";
function optionFacts(options: AssistantProposalOptions | null): AssistantProposalFact[] {
  if (options === null) return [];
  const visible = options.browserMode === "headed", screenshots = options.captureBrowserScreenshots;
  const line = `Runs in a ${visible ? "visible" : "hidden"} browser, screenshots ${screenshots ? "on" : "off"}.`;
  return [{ label: BROWSER_LABEL, value: visible ? "Visible" : "Hidden", line }, { label: "Screenshots", value: screenshots ? "On" : "Off", line }];
}

type PdfReview = NonNullable<AssistantProposalDraft["pdfReview"]>;
const PDF_LABELS = { filing: "OnBase filing", roster: "Roster" } as const;

function filingFact(filesToOnbase: boolean, dryRun: boolean): AssistantProposalFact {
  const label = PDF_LABELS.filing;
  if (!filesToOnbase) return { label, value: "Off", line: "Skip OnBase filing." };
  return dryRun ? { label, value: "Not in a dry run", line: "OnBase filing selected. This dry run will not file to OnBase." } : { label, value: "On", line: "File to OnBase." };
}

function pdfFacts(review: PdfReview | undefined, dryRun: boolean): AssistantProposalFact[] {
  if (review === undefined) return [];
  const value = review.roster.join(", ");
  return [filingFact(review.filesToOnbase, dryRun), { label: PDF_LABELS.roster, value, line: `Roster · ${value}` }];
}

export function proposalStep(draft: AssistantProposalDraft): AssistantProposalStep {
  const facts = [...(draft.effect === null ? [] : [draft.effect]), ...optionFacts(draft.options), ...pdfFacts(draft.pdfReview, draft.dryRun)];
  return { label: draft.label, dryRun: draft.dryRun, ...(facts.length === 0 ? {} : { facts }) };
}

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

function confirmation({ dryRun, facts = [] }: Pick<AssistantProposalStep, "dryRun" | "facts">, count: number): string {
  const names = (label: string) => facts.some(fact => fact.label === label);
  if (dryRun) return count === 1 ? "Reply yes to start this dry run, or tell me what to change."
    : `Reply yes to start all ${String(count)} dry runs, or tell me which to skip or change.`;
  if (facts.some(({ line }) => line === READ_ONLY_EFFECT.line)) return count === 1 ? "Reply yes to start, or tell me what to change."
    : `Reply yes to start all ${String(count)}, or tell me which to skip or change.`;
  if (names(PDF_LABELS.filing)) return `Reply yes to start ${count === 1 ? "this run" : `all ${String(count)} runs`}.`;
  if (!names(BROWSER_LABEL)) return "Reply yes to make this change, or tell me what to change.";
  return count === 1 ? "Reply yes to file it, or tell me what to change." : `Reply yes to save all ${String(count)}, or tell me which to skip or change.`;
}

function proposalDetails(draft: AssistantProposalDraft, ask: boolean): AssistantReplyPart[] {
  if (draft.failure !== undefined) return [draft.failure];
  if (draft.rows.length === 0) return [plain("Every row was skipped.")];
  const lines = new Set([...optionFacts(draft.options), ...pdfFacts(draft.pdfReview, draft.dryRun), ...(draft.effect === null ? [] : [draft.effect])].map(({ line }) => line));
  return [...[...lines].map(plain),
    ...(ask ? [plain(confirmation(proposalStep(draft), draft.rows.length))] : [])];
}

function proposalTitle({ label, dryRun }: Pick<AssistantProposalStep, "label" | "dryRun">): AssistantReplyPart {
  return { kind: "text", runs: [...(dryRun ? [{ kind: "plain" as const, text: "Dry run, saves nothing. " }] : []), { kind: "bold", text: label }] };
}

export function assistantProposalParts(draft: AssistantProposalDraft, ask = true): AssistantReplyPart[] {
  if (draft.reply !== undefined) return ask || draft.reply.length === 1 ? [...draft.reply] : draft.reply.slice(0, -1);
  if (draft.label === "" && draft.failure !== undefined) return [draft.failure];
  const bullets = [...(draft.preview ?? draft.rows.map(rowRuns)), ...(draft.skipped ?? [])];
  return [
    proposalTitle(draft),
    ...(bullets.length === 0 ? [] : [{ kind: "bullets" as const, items: bullets.map(item => [...item]) }]),
    ...proposalDetails(draft, ask),
  ];
}

function proposalStart(parts: readonly AssistantReplyPart[], { steps: [step], chain, saveDecision }: RenderedAssistantProposal): number {
  if (chain) return 0;
  if (saveDecision) return parts.findLastIndex(part => part.kind === "bullets");
  return parts.findLastIndex(part => part.kind === "text" && part.runs.some(run => run.kind === "bold" && run.text === step?.label));
}

const isTitle = (part: AssistantReplyPart) => part.kind === "text" && part.runs.at(-1)?.kind === "bold";

function saysEveryFact(parts: readonly AssistantReplyPart[], at: number, facts: readonly AssistantProposalFact[]): boolean {
  const end = parts.findIndex((part, index) => index > at && isTitle(part)), own = parts.slice(at + 1, end === -1 ? undefined : end);
  return facts.every(({ line }) => own.some(part => isDeepStrictEqual(part, plain(line))));
}

const savesAny = (steps: readonly AssistantProposalStep[]) => steps.some(({ facts = [] }) => facts.some(fact => fact.saves));
const stepsRequest = (saves: boolean) => `Reply yes to approve these steps${saves ? " and save" : ""}.`;

function endsWithOwnRequest(parts: readonly AssistantReplyPart[], { steps, chain, rowCount }: RenderedAssistantProposal): boolean {
  const last = parts.findLast(part => part.kind === "text" || part.kind === "bullets");
  return isDeepStrictEqual(last, plain(chain ? stepsRequest(savesAny(steps)) : confirmation(steps[0], rowCount)));
}

function planAsk({ steps, chain }: RenderedAssistantProposal): string {
  if (savesAny(steps)) return chain ? stepsRequest(true) : "Reply yes to start and save.";
  const facts = steps.flatMap(step => step.facts ?? []);
  return steps.length > 1 || facts.some(fact => fact.label === SAVES_NOTHING.label) ? "Reply yes to start." : "Reply yes to make this change.";
}

function proposalPlan(parts: readonly AssistantReplyPart[], from: number, proposal: RenderedAssistantProposal): { plan?: AssistantProposalPlan } {
  const { steps } = proposal;
  const placed: AssistantProposalPlan["steps"] = [];
  for (const step of steps) {
    const after = placed.at(-1)?.at ?? from - 1, title = proposalTitle(step);
    const at = parts.findIndex((part, index) => index > after && isDeepStrictEqual(part, title) && saysEveryFact(parts, index, step.facts ?? []));
    if (at !== -1) placed.push({ ...step, at });
  }
  if (placed.length === 0) return {};
  const whole = placed.length === steps.length && steps.every(step => step.facts !== undefined);
  return { plan: { steps: placed, ...(whole && endsWithOwnRequest(parts, proposal) ? { ask: planAsk(proposal) } : {}) } };
}

type ViewedMessage = AssistantM1ConversationView["messages"][number];
export function chainRequest(drafts: readonly Partial<Pick<AssistantProposalDraft, "reply" | "effect">>[]): AssistantReplyPart {
  return (drafts.length === 1 ? drafts[0].reply?.at(-1) : undefined) ?? plain(stepsRequest(drafts.some(({ effect }) => effect?.saves === true)));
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
    return proposal === undefined || from < 0 ? [] : [{ messageId: message.id, from, ...proposalPlan(message.payload.parts, from, proposal), ...markLifecycle(proposal.lifecycle, messages) }];
  });
}
export const PDF_START_WORKFLOWS = new Set(["emergency-contact"]);
export const prompt = (text: string, dryRun: boolean): AssistantProposalDraft => ({
  label: "", dryRun, options: null, rows: [], effect: null, failure: plain(text),
});
export const rosterMissing = (dryRun: boolean) => prompt("Choose a current reference spreadsheet in Start run.", dryRun);
