import { TimelinePageRequestSchema, type TimelineEventRecord } from "../../../../models/events/timeline.js";
import type { openTimelineLogReader } from "../../../storage/sqlite/profile-local-databases.js";

type Timeline = ReturnType<typeof openTimelineLogReader>;
type Page = ReturnType<typeof TimelinePageRequestSchema.parse>;
type StepNote = Extract<TimelineEventRecord["payload"], { kind: "note" }>["note"];

function archivePage(events: readonly TimelineEventRecord[], request: Page): TimelineEventRecord[] {
  const rows: TimelineEventRecord[] = [];
  for (const row of events) {
    if (row.cursor <= request.after) continue;
    if (request.through !== undefined && row.cursor > request.through) break;
    if (request.runId !== undefined && (row.scope.kind !== "run" || row.scope.runId !== request.runId)) continue;
    if (request.workflow !== undefined && row.workflow !== request.workflow) continue;
    const spanType = row.payload.kind === "span" ? row.payload.event.t : undefined;
    if (request.spanTypes !== undefined && !request.spanTypes.some(type => type === spanType)) continue;
    rows.push(row);
    if (rows.length === request.limit) break;
  }
  return rows;
}

function readNativePage(native: Timeline, request: Page, offset: number,
  owns: (record: TimelineEventRecord) => boolean): TimelineEventRecord[] {
  const rows: TimelineEventRecord[] = [];
  const through = request.through === undefined ? undefined : request.through - offset;
  if (through !== undefined && through <= 0) return rows;
  let after = Math.max(0, request.after - offset);
  while (rows.length < request.limit) {
    const page = native.page({ ...request, after, through, limit: request.limit - rows.length });
    const last = page.at(-1);
    if (last === undefined) break;
    after = last.cursor;
    rows.push(...page.filter(owns).map(row => ({ ...row, cursor: row.cursor + offset })));
  }
  return rows;
}

/** Archive rows precede the native log. Mirror rows for archived runs belong to the archive view. */
export function mergePreviewTimeline(native: Timeline, events: readonly TimelineEventRecord[]): Timeline {
  if (events.length === 0) return native;
  const offset = events.at(-1)?.cursor ?? 0;
  const archived = new Set(events.flatMap(row => row.scope.kind === "run" ? [row.scope.runId] : []));
  const owns = (row: TimelineEventRecord) => row.scope.kind !== "run" || !archived.has(row.scope.runId);
  const archiveNotes = (runId?: string, matches: (note: StepNote) => boolean = () => true) => events.filter(row =>
    row.payload.kind === "note" && row.payload.note.level === "step" && matches(row.payload.note)
    && (runId === undefined || (row.scope.kind === "run" && row.scope.runId === runId)));
  return {
    ...native,
    highWaterMark: () => native.highWaterMark() + offset,
    page(input) {
      const request = TimelinePageRequestSchema.parse(input);
      const rows = archivePage(events, request);
      if (rows.length === request.limit || (request.runId !== undefined && archived.has(request.runId))) return rows;
      return [...rows, ...readNativePage(native, { ...request, limit: request.limit - rows.length }, offset, owns)];
    },
    stepNoteKeys: runId => archived.has(runId)
      ? archiveNotes(runId).map(row => ({ id: row.eventId, cursor: row.cursor }))
      : native.stepNoteKeys(runId).map(row => ({ ...row, cursor: row.cursor + offset })),
    searchStepNotes(query, runId) {
      const matches = native.searchStepNotes(query, runId).filter(owns).map(row => ({ ...row, cursor: row.cursor + offset }));
      const needle = query.trim().toLocaleLowerCase("en");
      return needle === "" ? [] : [...archiveNotes(runId, note => note.message.toLocaleLowerCase("en").includes(needle)), ...matches];
    },
  };
}
