import { z } from "zod";
import { applyDashboardDayPatch } from "../../src/dashboard/client/queries/day-state.js";
import type { DashboardDayWire } from "../../src/models/dashboard/projection.js";
import type { DashboardDayPatchSchema } from "../../src/models/dashboard/subscription.js";
import { readTimelineRecords } from "../../src/backend/storage/events/timeline-reader.js";
import { buildRunDetail, buildRunSection } from "../../src/backend/runs/queries/run-detail.js";
import { PERF_FIXTURE_PROFILE, type PerfFixture } from "./dashboard-fixture.js";
import { countSqliteStatements } from "./sqlite-statement-counter.js";
import { countDayWireParses, countSpanEventParses, round, selfCheckDayWireParseSpy, selfCheckSpanEventParseSpy, timeIt } from "./dashboard-sampling.js";

export const MeasurementSchema = z.strictObject({
  id: z.string(),
  label: z.string(),
  auditFinding: z.string(),
  timing: z.strictObject({
    iterations: z.number().int().positive(),
    medianMs: z.number(),
    p95Ms: z.number(),
  }).optional(),
  counters: z.record(z.string(), z.number()),
  note: z.string(),
});
type Measurement = z.infer<typeof MeasurementSchema>;

export function noteCorpus(fixture: PerfFixture): { files: number; lines: number; bytes: number } {
  const records = readTimelineRecords(fixture.runDetail.timeline).records.filter(record => record.payload.kind === "note");
  return { files: records.length === 0 ? 0 : 1, lines: records.length, bytes: records.reduce((sum, record) => sum + Buffer.byteLength(JSON.stringify(record)), 0) };
}
function noteScopeForMeasuredRun(fixture: PerfFixture, runId: string): { files: number; lines: number } {
  const records = readTimelineRecords(fixture.runDetail.timeline, 0, runId).records.filter(record => record.payload.kind === "note");
  return { files: records.length === 0 ? 0 : 1, lines: records.length };
}
function rejectedSpanScopeForMeasuredRun(fixture: PerfFixture, runId: string): { files: number; lines: number } {
  const records = readTimelineRecords(fixture.runDetail.timeline, 0, runId).records.filter(record => record.payload.kind === "span");
  return { files: records.length === 0 ? 0 : 1, lines: records.length };
}

type Patch = z.infer<typeof DashboardDayPatchSchema>;

function captureRowPatch(fixture: PerfFixture): Patch {
  let captured: Patch | undefined;
  const unsubscribe = fixture.projection.onChange((change) => {
    if (change.kind === "patch" && change.day === PERF_FIXTURE_PROFILE.day) captured = change.patch;
  });
  try {
    fixture.projection.refreshRun(fixture.runIds.measuredRun);
  } finally {
    unsubscribe();
  }
  if (captured === undefined) {
    throw new Error(
      `refreshing run ${fixture.runIds.measuredRun} emitted no single-row patch for `
      + `${PERF_FIXTURE_PROFILE.day}; the SSE fold cannot be measured against a patch nothing produced`,
    );
  }
  return captured;
}

function measureDay(fixture: PerfFixture, iterations: number) {
  const { day } = PERF_FIXTURE_PROFILE;
  const dayWireTiming = timeIt(iterations, () => {
    fixture.projection.buildDashboardDayWire(day);
  });
  const dayWireCount = countSqliteStatements(() => fixture.projection.buildDashboardDayWire(day));
  const wire: DashboardDayWire = dayWireCount.value;
  if (wire.queueSurfaces.length !== PERF_FIXTURE_PROFILE.dayRunCount) {
    throw new Error(
      `the day wire served ${String(wire.queueSurfaces.length)} surfaces, not the declared `
      + `${String(PERF_FIXTURE_PROFILE.dayRunCount)}; every number below would be about a different day`,
    );
  }

  if (dayWireCount.count.statements === 0) {
    throw new Error(
      "the SQLite statement counter observed 0 statements while building the day wire; a bypassed "
      + "`DatabaseSync.prototype.prepare` patch would print `sqliteStatements 0` as if every query had "
      + "vanished — refusing to report a fabricated zero",
    );
  }

  return { wire, dayWireTiming, dayWireCount };
}

function dayRow({ wire, dayWireTiming, dayWireCount }: ReturnType<typeof measureDay>): Measurement {
  return {
    id: "day-wire",
    label: "`buildDashboardDayWire` — the whole day snapshot",
    auditFinding: "P2 / P4",
    timing: dayWireTiming,
    counters: {
      rows: wire.queueSurfaces.length,
      sqliteStatements: dayWireCount.count.statements,
      sqliteStatementsPerRow: round(dayWireCount.count.statements / wire.queueSurfaces.length),
    },
    note: "one snapshot; the SSE hub builds the same payload again on every resnapshot",
  };
}

function measurePatch(fixture: PerfFixture, iterations: number, wire: DashboardDayWire): Measurement {
  const patch = captureRowPatch(fixture);
  const patchTiming = timeIt(iterations, () => {
    applyDashboardDayPatch(wire, patch);
  });
  selfCheckDayWireParseSpy(wire);
  const patchParses = countDayWireParses(() => applyDashboardDayPatch(wire, patch));

  return {
    id: "row-patch",
    label: "`applyDashboardDayPatch` — one SSE single-row patch",
    auditFinding: "P1",
    timing: patchTiming,
    counters: {

      rowsAvailable: wire.queueSurfaces.length,
      dayWireSchemaParses: patchParses.parses,
    },
    note: "one row changed; `dayWireSchemaParses` is how many times that ONE call re-validated the "
      + "whole day (`rowsAvailable` rows) — 1 before D4, 0 after it, with the spy's liveness proved "
      + "separately so a zero is a measurement and not a broken instrument",
  };
}

function measureLogs(fixture: PerfFixture, iterations: number): Measurement {
  const { measuredRun } = fixture.runIds;
  const logsTiming = timeIt(iterations, () => {
    buildRunSection(fixture.runDetail, measuredRun, "logs");
  });
  selfCheckSpanEventParseSpy(fixture);
  const logsParseCount = countSpanEventParses(() => buildRunSection(fixture.runDetail, measuredRun, "logs"));
  const logsSection = logsParseCount.value;
  if (logsSection.section !== "logs") {
    throw new Error(
      `the logs section of ${measuredRun} came back as ${logsSection.section}; there is nothing to time`,
    );
  }
  if (logsSection.payload.notes.length === 0) {
    throw new Error(
      `run ${measuredRun} served an empty logs page; the logs scan would be timed over a run with no `
      + "notes, which is not the read the finding is about",
    );
  }
  const corpus = noteCorpus(fixture);
  const corpusInScope = noteScopeForMeasuredRun(fixture, measuredRun);
  const rejectedSpanScope = rejectedSpanScopeForMeasuredRun(fixture, measuredRun);
  const indexedSpanRows = fixture.runDetail.projection.runLogSnapshot(measuredRun).entries.length;

  return {
    id: "logs-section",
    label: "`buildRunSection(run, \"logs\")` — one logs GET",
    auditFinding: "P3",
    timing: logsTiming,
    counters: {
      notesServed: logsSection.payload.notes.length,

      corpusLinesAvailable: corpus.lines,
      corpusBytesAvailable: corpus.bytes,
      corpusFilesAvailable: corpus.files,
      corpusLinesInScope: corpusInScope.lines,
      corpusFilesInScope: corpusInScope.files,
      rejectedSpanLinesInScope: rejectedSpanScope.lines,
      rejectedSpanFilesInScope: rejectedSpanScope.files,
      spanEventSchemaParses: logsParseCount.parses,
      indexedSpanRowsExamined: indexedSpanRows,
    },
    note: "`corpus…Available` is the whole corpus, unchanged by D5; `corpus…InScope` is what "
      + "`noteLinesForRun` may open for THIS run, taken through the production "
      + "`runNotePartitionScope`. `rejectedSpan…InScope` is the span corpus the rejected L3 query parsed; "
      + "the live-checked `spanEventSchemaParses` is the replacement query's measured parse count",
  };
}

function measureSnapshot(fixture: PerfFixture, iterations: number): Measurement {
  let sampleIndex = 0;
  const freezeTiming = timeIt(iterations * fixture.sampleRunIds.length, () => {
    buildRunDetail(fixture.runDetail, fixture.sampleRunIds[sampleIndex % fixture.sampleRunIds.length]);
    sampleIndex += 1;
  });
  const freezeCount = countSqliteStatements(() => buildRunDetail(fixture.runDetail, fixture.sampleRunIds[0]));

  return {
    id: "run-snapshot",
    label: "`buildRunDetail(run)` — the current native snapshot, per run",
    auditFinding: "P3",
    timing: freezeTiming,
    counters: {
      sqliteStatements: freezeCount.count.statements,
      projectedDayMs: round(freezeTiming.medianMs * PERF_FIXTURE_PROFILE.dayRunCount),
    },
    note: `per RUN; reading every current run over this day snapshots ${String(PERF_FIXTURE_PROFILE.dayRunCount)} of `
      + "them, and `projectedDayMs` is that multiplication, not a measured total",
  };
}

function measurePreview(fixture: PerfFixture): Measurement {
  const { operationRun, singleRun } = fixture.runIds;
  const groupRow = countSqliteStatements(() => fixture.projection.queueSurface(operationRun));
  const singleRow = countSqliteStatements(() => fixture.projection.queueSurface(singleRun));
  if (groupRow.value === undefined || singleRow.value === undefined) {
    throw new Error("the group or the control single row has no fold; the preview delta cannot be measured");
  }

  return {
    id: "member-preview",
    label: "`queueSurface` — a 108-member operation vs a single row",
    auditFinding: "P2",
    counters: {
      operationRowStatements: groupRow.count.statements,
      singleRowStatements: singleRow.count.statements,
      previewDeltaStatements: groupRow.count.statements - singleRow.count.statements,
      members: PERF_FIXTURE_PROFILE.operationMemberCount,
    },
    note: "the delta is `#memberPreview`'s authority joins, paid on every day wire and every SSE "
      + "snapshot. Before D5 it walked EVERY member (getRun + latestCheckpoint) and then "
      + "`.slice(0, 3)`; it now joins only the members it can name, so the delta no longer scales "
      + "with `members`",
  };
}

export function measure(fixture: PerfFixture, iterations: number): Measurement[] {
  const day = measureDay(fixture, iterations);
  return [
    dayRow(day),
    measurePatch(fixture, iterations, day.wire),
    measureLogs(fixture, iterations),
    measureSnapshot(fixture, iterations),
    measurePreview(fixture),
  ];
}
