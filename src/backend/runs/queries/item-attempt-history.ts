import { z } from "zod";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { searchPartitionDay } from "../../../models/dashboard/search-calendar.js";
import {
  ItemAttemptHistoryCursorSchema,
  ITEM_ATTEMPT_HISTORY_MAX_ENTRIES,
  ItemAttemptHistoryRequestSchema,
  ItemAttemptHistoryResponseSchema,
  type ItemAttemptHistoryCursor,
  type ItemAttemptHistoryRequest,
  type ItemAttemptHistoryResponse,
  type ItemAttemptHistoryRun,
} from "../../../models/dashboard/item-attempt-history.js";
import { DateOnlySchema, RunIdSchema, type WorkflowId } from "../../../rules/identity/ids.js";
import type { RunRecord } from "../../../models/run/record.js";
import type { DeletedRunRecord } from "../../../models/run/deleted-run.js";
import { RunRecordService } from "../lifecycle/run-record-service.js";
import { systemClock } from "../../../rules/time/clock.js";
import { systemIdFactory } from "../../../rules/identity/identifiers.js";
import type { AuthorityDatabase } from "../../storage/sqlite/authority-database.js";
import { serveRunProjection, type ServedRunProjection } from "../projections/served-run-projection.js";
import { storedWorkflowView } from "./stored-run-read.js";

const laneReaders = new WeakMap<AuthorityDatabase, RunRecordService>();

export function createRunReadLaneReader(database: AuthorityDatabase): RunRecordService {
  let reader = laneReaders.get(database);
  if (reader === undefined) {
    reader = new RunRecordService({ database, clock: systemClock, ids: systemIdFactory,
      publishQueued() { throw new Error("read-lane-write-refused"); } });
    laneReaders.set(database, reader);
  }
  return reader;
}

type HistoryRun = Extract<ItemAttemptHistoryRun, { disposition: "live" }>;

function cursorEncode(cursor: ItemAttemptHistoryCursor): string {
  return Buffer.from(JSON.stringify(cursor), "utf8").toString("base64url");
}

function cursorDecode(value: string): ItemAttemptHistoryCursor | undefined {
  try {
    const decoded = Buffer.from(value, "base64url");
    if (decoded.toString("base64url") !== value) return undefined;
    const json = decoded.toString("utf8");
    const parsedJson: unknown = JSON.parse(json);
    const cursor = ItemAttemptHistoryCursorSchema.safeParse(parsedJson);
    return cursor.success ? cursor.data : undefined;
  } catch {
    return undefined;
  }
}

function historyRunOf(run: RunRecord, disposition: "live"): HistoryRun {
  return {
    runId: run.envelope.runId,
    workflowId: run.envelope.workflow,
    itemId: run.envelope.itemId,
    attempt: run.envelope.attempt,
    disposition,
    rowRevision: run.version,
    partitionDay: DateOnlySchema.parse(searchPartitionDay(new Date(run.envelope.enqueuedAt))),
  };
}

function deletedRunOf(tombstone: DeletedRunRecord) {
  if (tombstone.itemId === null) return undefined;
  return {
    runId: tombstone.runId,
    workflowId: tombstone.workflow,
    itemId: tombstone.itemId,
    attempt: tombstone.attempt,
    disposition: "deleted" as const,
    deletedAt: tombstone.deletedAt,
  };
}

function byAttemptThenRunId(left: ItemAttemptHistoryRun, right: ItemAttemptHistoryRun): number {
  const leftAttempt = left.attempt;
  const rightAttempt = right.attempt;
  if (leftAttempt === null && rightAttempt !== null) return 1;
  if (leftAttempt !== null && rightAttempt === null) return -1;
  if (leftAttempt !== null && rightAttempt !== null && leftAttempt !== rightAttempt) {
    return leftAttempt - rightAttempt;
  }
  return left.runId.localeCompare(right.runId);
}

function selectedPresentOf(run: RunRecord, disposition: "live") {
  return {
    state: "present" as const,
    disposition,
    runId: run.envelope.runId,
    workflowId: run.envelope.workflow,
    itemId: run.envelope.itemId,
    attempt: run.envelope.attempt,
    rowRevision: run.version,
  };
}

function selectedDeletedOf(tombstone: DeletedRunRecord) {
  return {
    state: "deleted" as const,
    commandId: tombstone.commandId,
    disposition: "deleted" as const,
    runId: tombstone.runId,
    workflowId: tombstone.workflow,
    itemId: tombstone.itemId,
    attempt: tombstone.attempt,
    deletedAt: tombstone.deletedAt,
  };
}

function selectedAbsentOf(runId: string) {
  return { state: "absent" as const, disposition: "absent" as const, runId };
}

type HistoryInput = {
  readonly database: AuthorityDatabase;
  readonly reader: Pick<RunRecordService, "read">;
  readonly descriptors: { resolve(workflowId: string): unknown };
};

function historyContext(input: HistoryInput) {
  const { database, reader, descriptors } = input;
  const servedWorkflow = (workflowId: WorkflowId) => {
    const view = storedWorkflowView(id => descriptors.resolve(id), workflowId);
    return view.state === "registered" ? workflowId : view.workflowId;
  };
  const servedRun = <Entry extends { workflowId: WorkflowId }>(entry: Entry): Entry => ({ ...entry, workflowId: servedWorkflow(entry.workflowId) });

  const serve = (value: z.input<typeof ItemAttemptHistoryResponseSchema>, run?: RunRecord) =>
    serveRunProjection(ItemAttemptHistoryResponseSchema, value, run, id => database.authority.runs.get(id));

  return { database, reader, servedWorkflow, servedRun, serve };
}

type HistoryContext = ReturnType<typeof historyContext>;
type PageRequest = { runId: ReturnType<typeof RunIdSchema.parse>; limit: number; cursor: ItemAttemptHistoryCursor | undefined };

export function createItemAttemptHistoryQuery(input: HistoryInput) {
  const context = historyContext(input);
  const { database, serve } = context;
  function read(unparsedRunId: string, unparsedRequest: ItemAttemptHistoryRequest): ServedRunProjection<ItemAttemptHistoryResponse> {
    const runId = RunIdSchema.parse(unparsedRunId);
    const request = ItemAttemptHistoryRequestSchema.parse(unparsedRequest);
    const cursor = request.cursor === undefined ? undefined : cursorDecode(request.cursor);
    if (request.cursor !== undefined && cursor === undefined) {
      return serve({ schemaVersion: 1, state: "refused", selectedRunId: runId, reason: "malformed-cursor" });
    }
    if (cursor !== undefined && cursor.selectedRunId !== runId) {
      return serve({ schemaVersion: 1, state: "refused", selectedRunId: runId, reason: "cursor-run-mismatch" });
    }
    if (cursor !== undefined && cursor.limit !== request.limit) {
      return serve({ schemaVersion: 1, state: "refused", selectedRunId: runId, reason: "page-size-changed" });
    }

    return database.withAuthorityReadSnapshot(() => readSnapshot(context, { runId, cursor, limit: request.limit }));
  }
  return Object.freeze({ read });
}

function readSnapshot(context: HistoryContext, request: PageRequest) {
  const { database, reader, servedRun, serve } = context;
  const { runId, cursor } = request;
  const authorityGeneration = database.getMeta().authorityGeneration;
  if (cursor !== undefined && cursor.authorityGeneration !== authorityGeneration) {
    return serve({
      schemaVersion: 1, state: "stale", selectedRunId: runId,
      reason: "authority-changed",
    });
  }

  const existence = reader.read(runId);
  if (existence.state === "absent") {
    return serve({
      schemaVersion: 1, state: "unavailable", selected: selectedAbsentOf(runId), reason: "run-not-found",
    });
  }
  if (existence.state === "deleted" && existence.tombstone.itemId === null) {
    return serve({
      schemaVersion: 1, state: "unavailable", selected: servedRun(selectedDeletedOf(existence.tombstone)),
      reason: "item-identity-unknown",
    });
  }

  const workflowId = existence.state === "present" ? existence.run.envelope.workflow : existence.tombstone.workflow;
  const itemId = existence.state === "present" ? existence.run.envelope.itemId : existence.tombstone.itemId;
  if (itemId === null) {
    throw new Error(`attempt-history-item-identity-missing:${runId}`);
  }
  if (cursor !== undefined && cursor.itemId !== itemId) {
    return serve({ schemaVersion: 1, state: "refused", selectedRunId: runId, reason: "cursor-item-mismatch" });
  }

  return readPage(context, request, { authorityGeneration, existence, workflowId, itemId });
}

type Selection = {
  authorityGeneration: ItemAttemptHistoryCursor["authorityGeneration"];
  existence: Exclude<ReturnType<HistoryInput["reader"]["read"]>, { state: "absent" }>;
  workflowId: WorkflowId;
  itemId: ItemAttemptHistoryCursor["itemId"];
};

function candidatesOf(reader: HistoryInput["reader"], sources: ReturnType<AuthorityDatabase["dashboard"]["listItemAttemptHistorySources"]>,
  { workflowId, itemId }: Selection) {
  const candidates = new Map<string, ItemAttemptHistoryRun>();
  const sourceRunIds = new Set<string>();
  const claimSourceId = (candidateRunId: string) => {
    if (sourceRunIds.has(candidateRunId)) throw new Error(`attempt-history-authority-collision:${candidateRunId}`);
    sourceRunIds.add(candidateRunId);
  };
  const add = (entry: ItemAttemptHistoryRun) => {
    candidates.set(entry.runId, entry);
  };

  for (const run of sources.live) {
    claimSourceId(run.envelope.runId);
    const existence = reader.read(run.envelope.runId);
    if (existence.state !== "present"
      || existence.disposition !== "live"
      || existence.run.envelope.runId !== run.envelope.runId
      || existence.run.envelope.workflow !== workflowId
      || existence.run.envelope.itemId !== itemId
      || canonicalJsonStringify(existence.run) !== canonicalJsonStringify(run)) {
      throw new Error(`attempt-history-live-custody-mismatch:${run.envelope.runId}`);
    }
    add(historyRunOf(run, existence.disposition));
  }
  for (const tombstone of sources.deleted) {
    claimSourceId(tombstone.runId);
    if (tombstone.itemId === null) throw new Error(`attempt-history-null-tombstone-in-item-query:${tombstone.runId}`);
    const existence = reader.read(tombstone.runId);
    if (existence.state !== "deleted"
      || canonicalJsonStringify(existence.tombstone) !== canonicalJsonStringify(tombstone)) {
      throw new Error(`attempt-history-deleted-custody-mismatch:${tombstone.runId}`);
    }
    const entry = deletedRunOf(tombstone);
    if (entry !== undefined) add(entry);
  }
  return candidates;
}

function readPage(context: HistoryContext, request: PageRequest, selection: Selection) {
  const { database, reader, serve, servedRun, servedWorkflow } = context;
  const { runId, cursor } = request;
  const { workflowId, itemId, existence, authorityGeneration } = selection;
  const sources = database.dashboard.listItemAttemptHistorySources({
    workflow: workflowId,
    itemId,
    sourceLimit: ITEM_ATTEMPT_HISTORY_MAX_ENTRIES + 1,
  });
  if (sources.counts.live + sources.counts.deleted > ITEM_ATTEMPT_HISTORY_MAX_ENTRIES) {
    return serve({ schemaVersion: 1, state: "refused", selectedRunId: runId, reason: "item-history-bound-exceeded" });
  }

  const candidates = candidatesOf(reader, sources, selection);
  const selected = existence.state === "present"
    ? selectedPresentOf(existence.run, existence.disposition)
    : selectedDeletedOf(existence.tombstone);
  if (!candidates.has(runId)) throw new Error(`attempt-history-selected-run-missing-from-item-authority:${runId}`);

  const entries = [...candidates.values()].sort(byAttemptThenRunId);
  const offset = cursor?.offset ?? 0;
  if (offset >= entries.length || offset % request.limit !== 0) {
    return serve({ schemaVersion: 1, state: "refused", selectedRunId: runId, reason: "invalid-offset" });
  }
  const pageEntries = entries.slice(offset, offset + request.limit);
  const nextOffset = offset + pageEntries.length;
  const nextCursor = nextOffset < entries.length
    ? cursorEncode({
      schemaVersion: 1,
      selectedRunId: runId,
      itemId,
      authorityGeneration,
      offset: nextOffset,
      limit: request.limit,
    })
    : null;

  return serve({
    schemaVersion: 1,
    state: "available",
    selected: servedRun(selected),
    item: { workflowId: servedWorkflow(workflowId), itemId },
    page: { limit: request.limit, offset, totalEntries: entries.length, entries: pageEntries.map(servedRun), nextCursor },
  }, existence.state === "present" ? existence.run : undefined);
}
