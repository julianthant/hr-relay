import { randomUUID } from "node:crypto";
import { z } from "zod";
import { ASSISTANT_ATTACHMENTS_PER_SEND, ASSISTANT_START_ROWS_MAX, type AssistantInline } from "../../models/dashboard/assistant.js";
import { PDF_PAGE_LIMIT } from "../../models/processing/extraction/extract-pdf-pages.js";
import { parseInputRunText, toRawSubmission } from "../../models/workflow/ingress.js";
import { canonicalJsonStringify, JsonValueSchema } from "../../rules/validation/canonical-json.js";
import type { AnyWorkflowDescriptor } from "../../workflow-kit/workflow.js";
import { hasProtectedSubject } from "../runs/start/protected-input.js";
import { requireTrustRun } from "../runs/trust/run-reader.js";
import { AssistantAttachmentRefusal, attachmentPdfPageCount } from "./attachments.js";
import { AssistantToolRefusal, referenceSchema, type AssistantPlugin, type AssistantProposalDraft, type AssistantToolContext, type AssistantProposalTool } from "./plugins/plugin.js";
import { workflowWords } from "./workflow-selection.js";
import { assistantFailurePart } from "./replies.js";
import { prepareRunAction, runActionParameters } from "./run-action-proposals.js";
import type { AssistantTypedProposalPorts } from "./typed-proposals.js";
import { plannedRowDisplay, startEffect, type TypedProposalDraft, PDF_START_WORKFLOWS, prompt, rosterMissing } from "./proposal-display.js";
import { refuse, type StartEntry, startable, rerunSource } from "./proposal-planning.js";
import { type OnbaseFiling, prepareStart } from "./proposal-draft.js";

const pageLabel = (pages: number) => `${String(pages)} ${pages === 1 ? "page" : "pages"}`;
const workflowQuestion = "Which workflow should I use for these PDFs?";
const onbaseQuestion = "Should I file to OnBase or skip OnBase?";
const workflowRequest = /^(?:(?<decline>do not |don't ))?(?:file (?:these(?: (?:pdfs|forms|documents))? |this |them )?as|use|start|run) (?:the )?/u;
const onbaseRequest = /^(?:(?<skip>skip|(?:do not|don't) file(?: to)?|(?:no|without)(?=\s+on\s*base$))(?:\s+(?<skippedTarget>on\s*base|it))?|file(?: to)?\s+(?<filedTarget>on\s*base|it))$/u;
const filingMention = /\b(?:file|filing|on\s*base|skip|don't|not)\b/u;
const correctionPrefix = /^(?:(?:actually|instead|correction)(?:[,:]?\s+|(?=[.!;]*$))|no(?:[,:]\s*|(?=[.!;]*$)))/u;


type Choices = { workflowId: string | undefined; onbaseFiling: OnbaseFiling | "unresolved" | undefined };
type Workflows = ReturnType<AssistantTypedProposalPorts["workflowChoices"]>;

function applyClause(choices: Choices, workflows: Workflows, clause: string) {
  const trimmed = clause.trim();
  if (/^[.!;]*$/u.test(trimmed)) return;
  const correction = correctionPrefix.exec(trimmed);
  const directive = trimmed.slice(correction?.[0].length ?? 0).replace(/^please\s+/u, "")
    .replace(/[.!;]+$/u, "").replace(/\s+(?:instead|please)$/u, "");
  const filing = onbaseRequest.exec(directive)?.groups;
  if (filing !== undefined) {
    const target = filing.filedTarget ?? filing.skippedTarget;
    if (choices.onbaseFiling !== undefined) choices.onbaseFiling = "unresolved";
    else if (target?.startsWith("on")) choices.onbaseFiling = filing.skip === undefined ? "file" : "skip";
    return;
  }
  applyWorkflow(choices, workflows, { directive, trimmed, correction });
}

function requestedName(directive: string, request: RegExpExecArray | null, declined: RegExpExecArray | null) {
  return workflowWords(directive.slice(request?.[0].length ?? declined?.[0].length ?? 0)).replace(/ workflow$/u, "");
}

function applyWorkflow(choices: Choices, workflows: Workflows, clause: { directive: string; trimmed: string; correction: RegExpExecArray | null }) {
  const { directive, trimmed, correction } = clause;
  const request = workflowRequest.exec(directive);
  const declined = /^(?:no|not)\s+/u.exec(directive);
  const name = requestedName(directive, request, declined);
  const picked = workflows.find(({ id, label }) => name === workflowWords(id) || name === workflowWords(label));
  if (choices.onbaseFiling !== undefined && (picked === undefined || filingMention.test(trimmed))) choices.onbaseFiling = "unresolved";
  if (picked !== undefined) {
    if (request?.groups?.decline === undefined && declined === null) choices.workflowId = picked.id;
    else if (choices.workflowId === picked.id) choices.workflowId = undefined;
  } else if (correction !== null || request !== null) choices.workflowId = undefined;
}
function pdfStartChoices(text: string, workflows: Workflows) {
  const choices: Choices = { workflowId: undefined, onbaseFiling: undefined };
  for (const statement of text.normalize("NFKC").replaceAll("’", "'").toLowerCase().split(/(?<=[.!?;])|\n/u)) {
    if (statement.trimEnd().endsWith("?")) {
      if (choices.onbaseFiling !== undefined) choices.onbaseFiling = "unresolved";
      continue;
    }
    const clauses = statement.split(/(?:,?\s+but\s+|,\s*)(?=(?:actually|instead|correction|no)\b)|\s+and\s+(?=(?:please\s+)?(?:file|skip|do not|don't|use|start|run|without)\b)/u);
    for (const clause of clauses) applyClause(choices, workflows, clause);
  }
  return choices;
}

function reusableRun(ports: AssistantTypedProposalPorts, runId: string, workflowId: string) {
  const run = requireTrustRun(ports.runs, runId), descriptor = ports.descriptors.resolve(run.envelope.workflow);
  if (run.envelope.workflow !== workflowId || !ports.served(workflowId) || hasProtectedSubject(run.input.parsed.protectedBindings) || descriptor === undefined
    || descriptor.version !== run.envelope.descriptorVersion || descriptor.contractFingerprint !== run.envelope.contractFingerprint) refuse();
  return run;
}
async function pdfEntry(ports: AssistantTypedProposalPorts, attachmentId: string, context: AssistantToolContext) {
  const record = ports.attachment(context.conversationId, attachmentId);
  if (record === undefined) throw new AssistantToolRefusal("ASSISTANT_ATTACHMENT_UNAVAILABLE");
  if (record.mediaType !== "application/pdf") throw new AssistantToolRefusal("ASSISTANT_ATTACHMENT_UNSUPPORTED");
  context.assertCurrent();
  const source = await ports.ocrSources().upload({ actorId: ports.actorId, fileName: record.name, mediaType: record.mediaType, bytes: record.bytes });
  context.assertCurrent();
  return { submission: JsonValueSchema.parse({ document: source.artifact, fileName: record.name, readingId: randomUUID(), roster: null, reading: { kind: "subscription" } }),
    fileName: record.name, attachmentId };
}
async function entrySubmissions(ports: AssistantTypedProposalPorts, descriptor: AnyWorkflowDescriptor, entries: readonly string[], context: AssistantToolContext): Promise<readonly StartEntry[]> {
  if (PDF_START_WORKFLOWS.has(descriptor.id)) {
    const attachmentIds = entries.map(entry => context.references.resolve(entry, ["A"]).target);
    if (new Set(attachmentIds).size !== attachmentIds.length) refuse();
    const files: Awaited<ReturnType<typeof pdfEntry>>[] = [];
    for (const id of attachmentIds) files.push(await pdfEntry(ports, id, context));
    return files;
  }
  const parser = descriptor.surfaces.inputRun?.parser;
  return entries.map(entry => {
    if (/^\s*\[\[R/u.test(entry)) {
      const reference = context.references.resolve(entry, ["R"]), run = reusableRun(ports, reference.target, descriptor.id);
      if (reference.version !== undefined && reference.version !== run.version) throw new AssistantToolRefusal("ASSISTANT_READ_STALE");
      return { submission: JsonValueSchema.parse(run.input.raw) };
    }
    const [parsed, ...rest] = parser === undefined ? [] : parseInputRunText(parser, context.references.expandArgument(entry, ["E", "P", "X"]));
    if (parsed === undefined || rest.length > 0) refuse();
    return { submission: JsonValueSchema.parse(toRawSubmission(parsed)) };
  });
}
function referencedRun(ports: AssistantTypedProposalPorts, value: string, context: AssistantToolContext) {
  const reference = context.references.resolve(value, ["R"]), run = requireTrustRun(ports.runs, reference.target);
  if (reference.version !== undefined && reference.version !== run.version) throw new AssistantToolRefusal("ASSISTANT_READ_STALE");
  return run;
}
const workbookBlocked = (descriptor: AnyWorkflowDescriptor, dryRun: boolean, title: string): AssistantProposalDraft | undefined =>
  descriptor.workbookReference === undefined ? undefined : { label: title, dryRun, options: null, rows: [], effect: startEffect(descriptor, dryRun),
    failure: assistantFailurePart("ASSISTANT_PROPOSAL_REFUSED", "Choose the reference spreadsheet in Run.") };

type PdfStart = {
  descriptor: AnyWorkflowDescriptor; title: string; entries: readonly string[]; dryRun: boolean;
  attachments: readonly string[]; onbaseFiling: OnbaseFiling | undefined;
};

function batchFiles(ports: AssistantTypedProposalPorts, input: PdfStart, context: AssistantToolContext) {
  const { attachments, entries } = input;
  const ids = new Set(entries.map(entry => context.references.resolve(entry, ["A"]).target));
  if (entries.length !== attachments.length || ids.size !== attachments.length || attachments.length > ASSISTANT_ATTACHMENTS_PER_SEND || attachments.some(id => !ids.has(id))) refuse();
  return attachments.map(id => {
    const file = ports.attachment(context.conversationId, id);
    if (file === undefined) throw new AssistantToolRefusal("ASSISTANT_ATTACHMENT_UNAVAILABLE");
    return file;
  });
}

async function preparePdfStart(ports: AssistantTypedProposalPorts, input: PdfStart, context: AssistantToolContext): Promise<TypedProposalDraft> {
  const { descriptor, title, dryRun, onbaseFiling } = input;
  const files = batchFiles(ports, input, context);
  if (files.some(file => file.mediaType !== "application/pdf")) return prompt("Emergency Contact accepts PDF attachments only.", dryRun);
  if (onbaseFiling === undefined) return prompt(onbaseQuestion, dryRun);
  const roster = ports.pdfRoster?.(descriptor);
  if (roster === undefined) return rosterMissing(dryRun);

  const excluded: AssistantInline[][] = [], sources: StartEntry[] = [];
  const admitted: { file: (typeof files)[number]; count: number }[] = [];
  for (const file of files) {
    context.assertCurrent();
    let count: number;
    try { count = await attachmentPdfPageCount(file.bytes); }
    catch (error) {
      if (!(error instanceof AssistantAttachmentRefusal)) throw error;
      return prompt(`${file.name} could not be read as a PDF.`, dryRun);
    }
    context.assertCurrent();
    if (count > PDF_PAGE_LIMIT) excluded.push([{ kind: "value", value: file.name },
      { kind: "plain", text: ` · ${pageLabel(count)} · Skipped: Over the ${String(PDF_PAGE_LIMIT)}-page limit. Split it and send again.` }]);
    else admitted.push({ file, count });
  }
  for (const { file, count } of admitted) {
    context.assertCurrent();
    const source = await ports.ocrSources().upload({ actorId: ports.actorId, fileName: file.name, mediaType: file.mediaType, bytes: file.bytes });
    context.assertCurrent();
    sources.push({ submission: JsonValueSchema.parse({ document: source.artifact, fileName: file.name, readingId: randomUUID(),
      roster: null, reading: { kind: "subscription" }, onbaseFiling }), fileName: file.name, attachmentId: file.id, subtitle: pageLabel(count) });
  }
  return prepareStart(ports, { descriptor, dryRun, title, sources, signal: context.signal, check: () => context.assertCurrent(), pdf: { roster, onbaseFiling, excluded } });
}
const startParameters = z.strictObject({ workflow: z.string().min(1).max(80), entries: z.array(z.string().min(1).max(400)).min(1).max(ASSISTANT_START_ROWS_MAX), dryRun: z.boolean() });
const rerunParameters = z.strictObject({ run: referenceSchema("R"), dryRun: z.boolean() });
const ask = " Describe the proposal and wait for typed yes.";

function selectedWorkflow(ports: AssistantTypedProposalPorts, context: AssistantToolContext, workflow: string, dryRun: boolean) {
  const batch = ports.pdfBatch?.(context.conversationId);
  const source = batch === undefined || context.pdfChoiceSource === undefined ? undefined
    : ports.chainHistory.conversation(context.conversationId, ports.clock.now().toISOString())?.messages.find(row => row.id === context.pdfChoiceSource);
  const text = source?.payload.parts.flatMap(part => part.kind === "text" ? part.runs.flatMap(run => run.kind === "plain" ? [run.text] : []) : []).join("\n");
  const choices = batch === undefined ? undefined : pdfStartChoices(text ?? batch.operatorText, ports.workflowChoices());
  const onbaseFiling = choices?.onbaseFiling;
  if (onbaseFiling === "unresolved") return { question: onbaseQuestion } as const;
  const selected = batch === undefined ? context.selectWorkflow?.(workflow) ?? workflow : workflow;
  const descriptor = startable(ports, selected, dryRun), title = `Start ${descriptor.label}`;
  if (choices !== undefined && choices.workflowId !== descriptor.id) return { question: workflowQuestion } as const;
  return { descriptor, title, batch, onbaseFiling };
}

function prepareWorkflow(ports: AssistantTypedProposalPorts): AssistantProposalTool["prepare"] {
  return async (value, context) => {
    const { workflow, entries, dryRun } = startParameters.parse(value);
    const selection = selectedWorkflow(ports, context, workflow, dryRun);
    if (selection.question !== undefined) return prompt(selection.question, dryRun);
    const { descriptor, title, batch, onbaseFiling } = selection;
    if (PDF_START_WORKFLOWS.has(descriptor.id) && ports.pdfBatch !== undefined) {
      if (batch === undefined) return prompt("Attach the PDFs to start Emergency Contact.", dryRun);
      return preparePdfStart(ports, { descriptor, title, entries, dryRun, attachments: batch.attachments, onbaseFiling }, context);
    }
    const blocked = workbookBlocked(descriptor, dryRun, title);
    if (blocked !== undefined) return blocked;
    const sources = await entrySubmissions(ports, descriptor, entries, context);
    if (new Set(sources.map(entry => canonicalJsonStringify(entry.submission))).size !== sources.length) refuse();
    return prepareStart(ports, { descriptor, dryRun, title, sources, signal: context.signal, check: () => context.assertCurrent() });
  };
}

export function proposalPlugin(ports: AssistantTypedProposalPorts, output: z.ZodType): AssistantPlugin {
  const tool = (name: string, tier: AssistantProposalTool["tier"], description: string, spec: Pick<AssistantProposalTool, "parameters" | "prepare">): AssistantProposalTool =>
    ({ kind: "proposal", tier, name, description, parameters: spec.parameters, output, privacy: [], prepare: spec.prepare });
  return { domain: "proposals", tools: [
    tool("propose_workflow_start", "leaves-machine", "Propose 1–20 entries for one workflow: input lines from describe_workflow, run references to reuse, or all exact Emergency Contact PDF references. Ask for missing workflow and OnBase choices. dryRun only if requested." + ask,
      { parameters: startParameters, prepare: prepareWorkflow(ports) }),
    tool("propose_rerun", "leaves-machine", "Propose rerun with original input and all steps. Edit values in Rerun. dryRun only if requested." + ask,
      { parameters: rerunParameters, prepare: async (value, context) => {
        const { run: reference, dryRun } = rerunParameters.parse(value), run = referencedRun(ports, reference, context), source = rerunSource(ports, run), descriptor = startable(ports, source.workflowId, dryRun);
        const title = `Rerun ${descriptor.label}`;
        return workbookBlocked(descriptor, dryRun, title) ?? prepareStart(ports, { descriptor, dryRun, title, sources: [{ ...source, sourceRun: run }], signal: context.signal, check: () => context.assertCurrent() });
      } }),
    tool("propose_run_action", "write-local", "Pause, resume, cancel: check=null. answer-save proposes a waiting UCPath save decision using a finished Check in UCPath reference, or null if unavailable." + ask,
      { parameters: runActionParameters, prepare: async (value, context) => {
        const input = runActionParameters.parse(value), run = referencedRun(ports, input.run, context);
        const workflow = ports.descriptors.resolve(run.envelope.workflow)?.label ?? run.envelope.workflow;
        return prepareRunAction(input, run, context, { workflow, display: () => plannedRowDisplay(run.envelope.workflow, run.input.parsed), read: ports.saveDecision });
      } }),
  ] };
}
