import { DAILY_RECORDS_MAX_ROWS, type DailyRecord } from "../../../models/dashboard/daily-records.js";
import { searchPartitionDay } from "../../../models/dashboard/search-calendar.js";
import { WorkflowIdSchema } from "../../../rules/identity/ids.js";
import type { RunRecord } from "../../../models/run/record.js";
import type { WorkflowRecords } from "../../../workflow-kit/records-declaration.js";
import type { AuthorityDatabase } from "../../storage/sqlite/authority-database.js";
import { DailyRecordsRunUnreadableError, DashboardSnapshotOvertakenError, SectionUnavailableError } from "../commands/refusals.js";
import { activityWorkflowPages, readRunActivityEvidence } from "./activity-summaries.js";
import { dailyRecordIdentityRestricted, dailyRecordSubject } from "./daily-records-subject.js";
import { createTrustRunReader } from "../trust/canonical-reader.js";
import { readQueueRecordPresentation } from "./ocr-record-members.js";
import { dailyOcrRows, olderOcrFormat } from "./daily-records-ocr.js";
import { dailyRecordRows, type DailyRecordKey } from "./daily-records-evidence.js";

const pageSize = 25;
type DateRange = { from: string; to: string; workflow?: DailyRecord["workflowId"] };
export const dailyRecordsRangeLimit = "Select a shorter daily records range.";
type Database = AuthorityDatabase;

type PopulationContext = { keyOf: DailyRecordKey; records: WorkflowRecords };
type ReviewPresentation = ReturnType<typeof readQueueRecordPresentation>;
type PresentReview = (owner: RunRecord, children?: readonly RunRecord[]) => ReviewPresentation;
type SelectedContext = PopulationContext & { selectedWorkflow: DateRange["workflow"]; present: PresentReview };

function reviewPresentations(database: Database, records: WorkflowRecords): PresentReview {
  const presentations = new Map<string, { state: "read"; value: ReviewPresentation } | { state: "older-format"; error: unknown }>();
  return (owner, children) => {
    const { runId } = owner.envelope;
    let entry = presentations.get(runId);
    if (entry === undefined) {
      try {
        entry = { state: "read", value: readQueueRecordPresentation({ repositories: database.authority, reader: createTrustRunReader(database) },
          owner, children ?? database.authority.runs.listChildren(runId), records) };
      } catch (error) {
        if (!olderOcrFormat(error, owner, records.resolve)) throw new DailyRecordsRunUnreadableError(owner.envelope, error);
        entry = { state: "older-format", error };
      }
      presentations.set(runId, entry);
    }
    if (entry.state === "older-format") throw entry.error;
    return entry.value;
  };
}

function batchEdge(edges: WorkflowRecords["edges"], owner: string, run: RunRecord) {
  const { workflow, parent } = run.envelope;
  return edges.find(candidate => candidate.owner === owner && candidate.member === workflow && candidate.edge === parent?.edgeId);
}

export function isDailyRecordsBatchMember(run: RunRecord, parent: RunRecord, edges: WorkflowRecords["edges"]): boolean {
  const { workflow, shape, parent: binding } = run.envelope;
  const owner = parent.envelope.workflow;
  if (binding?.runId !== parent.envelope.runId || binding.tracePrefix !== parent.envelope.traceId) return false;
  return (owner === workflow && shape === "operation-member" && parent.envelope.shape === "operation")
    || batchEdge(edges, owner, run) !== undefined;
}

function readRelatedRun(database: Database, runId: string) {
  try { return database.authority.runs.get(runId); }
  catch (error) { throw new DailyRecordsRunUnreadableError({ runId }, error); }
}

function batchWorkflow(database: Database, run: RunRecord, edges: WorkflowRecords["edges"]): DailyRecord["workflowId"] | undefined {
  const { workflow, parent } = run.envelope;
  if (parent === undefined) return workflow;
  const owner = readRelatedRun(database, parent.runId);
  if (owner === undefined || !isDailyRecordsBatchMember(run, owner, edges)) return undefined;
  const edge = batchEdge(edges, owner.envelope.workflow, run);
  return edge === undefined ? owner.envelope.workflow : WorkflowIdSchema.parse(edge.group);
}

function relatedReviewPresentation(parent: RunRecord, { present, records }: SelectedContext) {
  try {
    return { state: "read" as const, value: present(parent) };
  } catch (error) {
    if (olderOcrFormat(error, parent, records.resolve)) return { state: "older-format" as const };
    throw error;
  }
}

function matchingReviewMember(presentation: NonNullable<ReviewPresentation>,
  { runId, recordId }: { runId: string; recordId: string }, childRunId: RunRecord["envelope"]["runId"], eid: string): boolean {
  const facts = presentation.facts.get(runId);
  const fact = facts?.records.get(recordId);
  return facts?.protectedSubject === false && fact?.lookupEid === eid && fact.assertedEid === eid
    && presentation.presentation.members.some(member => member.kind === "record" && member.record.runId === runId
      && member.record.recordId === recordId && member.childRunIds.includes(childRunId));
}

function verifiedReviewIdentity(database: Database, run: RunRecord, context: SelectedContext, eid: string): boolean {
  const { records } = context;
  const reference = records.of(run.envelope.workflow)?.representedRecord?.(run.input.parsed.value);
  const parentId = run.envelope.parent?.runId;
  if (reference === undefined || parentId === undefined) return false;
  const parent = readRelatedRun(database, parentId);
  if (parent === undefined || dailyRecordIdentityRestricted(parent) || !isDailyRecordsBatchMember(run, parent, records.edges)) return false;
  const presentation = relatedReviewPresentation(parent, context);
  return presentation.state === "read" && presentation.value !== undefined && matchingReviewMember(presentation.value, reference, run.envelope.runId, eid);
}

function verifiedRelatedIdentity(database: Database, run: RunRecord, context: SelectedContext, eid: string): boolean {
  const { records } = context;
  if (records.of(run.envelope.workflow)?.representedRecord !== undefined) return verifiedReviewIdentity(database, run, context, eid);
  const parentId = run.envelope.parent?.runId;
  const parent = parentId === undefined ? undefined : readRelatedRun(database, parentId);
  if (parent === undefined || !isDailyRecordsBatchMember(run, parent, records.edges)
    || records.of(parent.envelope.workflow)?.representedRecord === undefined) return false;
  try {
    return dailyRecordSubject(parent, undefined, database.authority.runCheckpoints, { records,
      verifiedIdentity: candidate => verifiedReviewIdentity(database, parent, context, candidate) }).eid === eid;
  } catch (error) {
    if (error instanceof DailyRecordsRunUnreadableError) throw error;
    throw new DailyRecordsRunUnreadableError(parent.envelope, error);
  }
}

function rowsForRun(database: Database, run: RunRecord, day: string, context: SelectedContext) {
  const { keyOf, records, selectedWorkflow, present } = context;
  const workflow = batchWorkflow(database, run, records.edges);
  if (workflow === undefined || selectedWorkflow !== undefined && workflow !== selectedWorkflow) return [];
  const { runId, shape } = run.envelope;
  const headsBatch = records.edges.some(({ owner, group }) => owner === workflow && group === workflow);
  if (shape === "operation" || headsBatch && run.envelope.parent === undefined) {
    const children = database.authority.runs.listChildren(runId);
    const unresolved = dailyOcrRows(database, run, children, { day, keyOf, records, present });
    if (unresolved.length > 0 || children.some(child => isDailyRecordsBatchMember(child, run, records.edges))) return unresolved;
  }
  const unresolvedSave = run.lifecycle.state === "terminal" && run.lifecycle.outcome === "cancelled"
    && database.authority.writeIntents.listByRun(runId).some(intent => intent.status === "parked" || intent.status === "attempting");
  return dailyRecordRows(run, { workflow, day, keyOf, records, ...readRunActivityEvidence(database, run),
    checkpoints: database.authority.runCheckpoints, verifiedIdentity: eid => verifiedRelatedIdentity(database, run, context, eid),
    unresolvedSave,
  });
}

function appendPage(database: Database, page: readonly { run: RunRecord; localDay: string }[],
  rows: DailyRecord[], context: SelectedContext): void {
  for (const { run, localDay } of page) {
    try {
      if (searchPartitionDay(new Date(run.envelope.enqueuedAt)) !== localDay) throw new Error("daily-records-day-mismatch");
      rows.push(...rowsForRun(database, run, localDay, context));
    } catch (error) {
      if (error instanceof SectionUnavailableError || error instanceof DashboardSnapshotOvertakenError
        || error instanceof DailyRecordsRunUnreadableError) throw error;
      throw new DailyRecordsRunUnreadableError({ runId: run.envelope.runId, workflow: run.envelope.workflow }, error);
    }
    if (rows.length > DAILY_RECORDS_MAX_ROWS) throw new SectionUnavailableError(dailyRecordsRangeLimit);
  }
}

function candidateWorkflows(workflow: DailyRecord["workflowId"], edges: WorkflowRecords["edges"]) {
  return new Set<string>([workflow, ...edges.filter(edge => edge.group === workflow).map(edge => edge.member)]);
}

export function* readDailyRecordRows(database: Database, { from, to, workflow: selectedWorkflow }: DateRange, { keyOf, records }: PopulationContext,
  chunked: boolean): Generator<void, DailyRecord[], void> {
  let count = 0;
  const rows: DailyRecord[] = [];
  const candidates = selectedWorkflow === undefined ? undefined : candidateWorkflows(selectedWorkflow, records.edges);
  const dailyGroup = { workflow: selectedWorkflow ?? null, edges: JSON.stringify(records.edges) };
  const context = { keyOf, records, selectedWorkflow, present: reviewPresentations(database, records) };
  const workflows = database.dashboard.activityRunWorkflows().filter(workflow => candidates === undefined || candidates.has(workflow));
  for (const page of activityWorkflowPages(database, { from, to }, { workflows, limit: pageSize, dailyGroup })) {
    count += page.length;
    if (count > DAILY_RECORDS_MAX_ROWS) throw new SectionUnavailableError(dailyRecordsRangeLimit);
    appendPage(database, page, rows, context);
    if (chunked) yield;
  }
  return rows;
}
