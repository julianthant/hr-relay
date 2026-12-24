import type { z } from "zod";
import type { AssistantInline, AssistantProposalFact, AssistantProposalOptions, AssistantProposalRow } from "../../models/dashboard/assistant.js";
import type { AnyWorkflowDescriptor } from "../../workflow-kit/workflow.js";
import type { EmergencyContactInputSchema } from "../../models/workflows/emergency-contact/input.js";
import type { AssistantProposalDraft } from "./plugins/plugin.js";
import { assistantFailurePart } from "./replies.js";
import { activeProposalConflict, guardsStart, proposalDuplicates, proposalSubject, type ProposalDuplicate } from "./proposal-guard.js";
import type { AssistantTypedProposalPorts } from "./typed-proposals.js";
import { plannedRowDisplay, startEffect, rowRuns, skippedRuns, rosterMissing } from "./proposal-display.js";
import { refuse, same, type PdfRoster, type StartEntry, duplicateReview, unreviewedDuplicate, startBinding, ActiveStartRefusal, planOne } from "./proposal-planning.js";

export type OnbaseFiling = z.infer<typeof EmergencyContactInputSchema.shape.onbaseFiling>;
type PdfReview = Readonly<{ onbaseFiling: OnbaseFiling; excluded: readonly (readonly AssistantInline[])[] }>;
function entryDisplay(descriptor: AnyWorkflowDescriptor, entry: StartEntry, subject: string): Pick<AssistantProposalRow, "title" | "display" | "subtitle"> {
  const canonical = entry.sourceRun?.input.parsed;
  if (canonical !== undefined) return { title: entry.sourceRun?.displayName ?? subject, display: plannedRowDisplay(descriptor.id, canonical) };
  if (entry.fileName !== undefined) return { title: entry.fileName, ...(entry.subtitle === undefined ? {} : { subtitle: entry.subtitle }),
    display: { kind: "file", fileName: entry.fileName, formType: "emergency-contact" } };
  return { title: subject, display: descriptor.inputSubject === "eid" ? { kind: "person", employeeId: subject }
    : descriptor.inputSubject === "document" ? { kind: "document", documentNumber: subject } : { kind: "request" } };
}

type StartRequest = Readonly<{
  descriptor: AnyWorkflowDescriptor;
  dryRun: boolean;
  title: string;
  sources: readonly StartEntry[];
  signal: AbortSignal;
  check: () => void;
  admitted?: ReadonlyMap<string, readonly ProposalDuplicate[]>;
  pdf?: PdfReview & Readonly<{ roster: PdfRoster }>;
}>;
type Candidate = { entry: StartEntry; subject: string | undefined };
type PlannedEntry = Candidate & { plan: Awaited<ReturnType<typeof planOne>> };

function reviewEntries(ports: AssistantTypedProposalPorts, request: StartRequest) {
  const { descriptor, dryRun, sources, admitted = new Map<string, readonly ProposalDuplicate[]>() } = request;
  const guarded = guardsStart(descriptor, dryRun);
  const entries = sources.map(entry => ({ entry, subject: guarded ? proposalSubject(descriptor, entry.sourceRun?.input.parsed.value ?? entry.submission) : undefined }));
  const subjects = new Set(entries.flatMap(({ subject }) => subject === undefined ? [] : [subject]));
  const readDuplicates = () => guarded ? proposalDuplicates(ports.guard, descriptor, subjects) : new Map<string, ProposalDuplicate[]>();
  const duplicates = readDuplicates();
  const skipped: AssistantInline[][] = [], skippedMatches = new Map<string, readonly ProposalDuplicate[]>();
  const pending: typeof entries = [], preview: AssistantInline[][] = [];
  const unadmittedMatch = (subject: string, matches: readonly ProposalDuplicate[]) =>
    unreviewedDuplicate(matches, admitted.get(subject)?.map(duplicateReview) ?? []);
  const skip = (entry: StartEntry, subject: string, earlier: ProposalDuplicate, matches: readonly ProposalDuplicate[]) => {
    skipped.push(skippedRuns(entryDisplay(descriptor, entry, subject), earlier));
    skippedMatches.set(subject, matches);
  };
  for (const { entry, subject } of entries) {
    if (subject === undefined) {
      pending.push({ entry, subject });
      continue;
    }
    const matches = duplicates.get(subject) ?? [];
    const fresh = unadmittedMatch(subject, matches);
    if (fresh === undefined) {
      pending.push({ entry, subject });
      preview.push(rowRuns(entryDisplay(descriptor, entry, subject)));
    } else skip(entry, subject, fresh, matches);
  }
  return { ports, guarded, readDuplicates, duplicates, skipped, skippedMatches, pending, preview, unadmittedMatch, skip };
}
type Review = ReturnType<typeof reviewEntries>;

function rosterFact({ names }: PdfRoster): AssistantProposalFact {
  const value = names.join(", ");
  return { label: "Roster", value, line: `Roster · ${value}` };
}

function filingFact({ onbaseFiling }: PdfReview, dryRun: boolean): AssistantProposalFact {
  const label = "OnBase filing";
  if (onbaseFiling !== "file") return { label, value: "Off", line: "Skip OnBase filing." };
  return dryRun ? { label, value: "Not in a dry run", line: "OnBase filing selected. This dry run will not file to OnBase." } : { label, value: "On", line: "File to OnBase." };
}

function draftDetails(request: StartRequest, review: Review) {
  const { ports } = review;
  const { descriptor, title, dryRun, pdf, admitted = [] } = request;
  const { skipped, skippedMatches } = review;
  const excluded = [...skipped, ...(pdf?.excluded ?? [])];
  return { label: title, dryRun, effect: startEffect(descriptor, dryRun),
    ...(pdf === undefined ? {} : { pdfReview: [filingFact(pdf, dryRun), rosterFact(pdf.roster)] }),
    ...(excluded.length === 0 ? {} : { skipped: excluded }),
    ...(skipped.length === 0 ? {} : { include: async (nextSignal: AbortSignal, nextCheck: () => void) => {
      nextCheck();
      const next = pdf === undefined ? undefined : ports.pdfRoster?.(descriptor);
      if (pdf !== undefined && next === undefined) return rosterMissing(dryRun);
      return prepareStart(ports, { ...request, signal: nextSignal, check: nextCheck, admitted: new Map([...admitted, ...skippedMatches]),
        pdf: pdf === undefined || next === undefined ? undefined : { ...pdf, roster: next } });
    } }) };
}

function reviewedRows(descriptor: AnyWorkflowDescriptor, review: Review, plannedEntries: PlannedEntry[]) {
  const { readDuplicates, unadmittedMatch, skip } = review;
  const currentDuplicates = readDuplicates();
  const rows: AssistantProposalDraft["rows"][number][] = [], priorities = new Set<AssistantProposalOptions["priority"]>();
  for (const { entry, subject, plan: { planned, row, input, reviewed } } of plannedEntries) {
    const matches = subject === undefined ? [] : currentDuplicates.get(subject) ?? [];
    if (subject !== undefined) {
      const earlier = unadmittedMatch(subject, matches);
      if (earlier !== undefined) {
        skip(entry, subject, earlier, matches);
        continue;
      }
    }
    const admittedDuplicates = matches.map(duplicateReview);
    const binding = startBinding(reviewed, admittedDuplicates);
    const reviewFields = subject === undefined ? {} : { admittedDuplicates };
    priorities.add(planned.priority);
    const subtitle = entry.subtitle ?? row.subtitle;
    rows.push({ title: entry.sourceRun?.displayName ?? row.title, ...(subtitle === undefined ? {} : { subtitle }),
      display: plannedRowDisplay(descriptor.id, input, () => entry.fileName),
      operation: entry.sourceRun === undefined || entry.rerun === undefined ? { kind: "workflow-start", workflowId: descriptor.id, submission: entry.submission, reviewed: binding,
        ...(entry.attachmentId === undefined ? {} : { attachmentId: entry.attachmentId }), ...reviewFields }
        : { kind: "rerun", runId: entry.sourceRun.envelope.runId, expectedVersion: entry.sourceRun.version, selectedStepKeys: [...entry.rerun.steps], reviewed: binding, ...reviewFields } });
  }
  return { rows, priorities };
}

export async function prepareStart(ports: AssistantTypedProposalPorts, request: StartRequest): Promise<AssistantProposalDraft> {
  const { check, descriptor, signal, pdf, dryRun } = request;
  check();
  const review = reviewEntries(ports, request);
  const { guarded, pending, preview } = review;
  const rosterChanged = () => pdf !== undefined && !same(pdf.roster, ports.pdfRoster?.(descriptor) ?? null);
  const draft = () => draftDetails(request, review);
  if (pending.length === 0) return { ...draft(), options: null, rows: [] };
  const failure = guarded ? await ports.guard.preflight(descriptor, signal) : undefined;
  check();
  if (rosterChanged()) return rosterMissing(dryRun);
  if (failure !== undefined) return { ...draft(), options: null, rows: [], preview, failure: assistantFailurePart(failure.code, failure.text) };
  const options = { browserMode: ports.browserMode(), captureBrowserScreenshots: true };
  const { duplicates, skip } = review;
  const plannedEntries: PlannedEntry[] = [];
  for (const { entry, subject } of pending) {
    check();
    try {
      const plan = await planOne(ports, { descriptor, entry, dryRun, options, signal, roster: pdf?.roster });
      plannedEntries.push({ entry, subject, plan });
    } catch (error) {
      if (!(error instanceof ActiveStartRefusal) || subject === undefined) throw error;
      check();
      const earlier = activeProposalConflict(ports.guard, descriptor, subject, error.conflict);
      if (earlier === undefined) throw error;
      skip(entry, subject, earlier, [...(duplicates.get(subject) ?? []), earlier]);
    }
  }
  check();
  if (rosterChanged()) return rosterMissing(dryRun);
  return finishDraft(request, review, options, plannedEntries);
}

function finishDraft(request: StartRequest, review: Review, options: Omit<AssistantProposalOptions, "priority">, plannedEntries: PlannedEntry[]): AssistantProposalDraft {
  const { descriptor } = request;
  const draft = () => draftDetails(request, review);
  if (plannedEntries.length === 0) return { ...draft(), options: null, rows: [] };
  const { rows, priorities } = reviewedRows(descriptor, review, plannedEntries);
  if (rows.length === 0) return { ...draft(), options: null, rows };
  const [priority] = priorities;
  if (priority === undefined || priorities.size !== 1) refuse();
  return { ...draft(), options: { ...options, priority }, rows };
}
