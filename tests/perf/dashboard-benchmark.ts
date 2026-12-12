import "./fake-keychain-entry.js";
import { execFileSync } from "node:child_process";
import { realpathSync, writeFileSync } from "node:fs";
import { cpus, totalmem } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { PERF_FIXTURE_PROFILE, seedDashboardPerfFixture, type PerfFixture } from "./dashboard-fixture.js";
import { assertStatementCounterObserves } from "./sqlite-statement-counter.js";
import { MeasurementSchema, measure, noteCorpus } from "./dashboard-measurements.js";
import { round } from "./dashboard-sampling.js";

const ReportSchema = z.strictObject({
  measuredAt: z.string(),
  commit: z.string(),
  trackedTreeClean: z.boolean(),
  machine: z.strictObject({
    node: z.string(),
    platform: z.string(),
    cpu: z.string(),
    cores: z.number().int().positive(),
    memoryGb: z.number(),
  }),
  fixture: z.strictObject({
    day: z.string(),
    dayRunCount: z.number().int(),
    neighbouringRunCount: z.number().int(),
    operationMemberCount: z.number().int(),
    noteLines: z.number().int(),
    noteFiles: z.number().int(),
    noteBytes: z.number().int(),
    receiptCount: z.number().int(),
    seedMs: z.number(),
  }),
  measurements: z.array(MeasurementSchema),
});
type Report = z.infer<typeof ReportSchema>;

export interface DashboardPerformanceStructuralCounters {
  readonly dayWireStatements: number;
  readonly rowPatchDayWireParses: number;
  readonly logsSpanEventParses: number;
  readonly logsFilesInScope: number;
  readonly runSnapshotStatements: number;
  readonly memberPreviewDeltaStatements: number;
}

export const DASHBOARD_PERFORMANCE_STRUCTURAL_BOUNDS = {
  dayWireStatements: 5_569,
  rowPatchDayWireParses: 0,
  logsSpanEventParses: 0,
  logsFilesInScope: 2,
  runSnapshotStatements: 13,
  memberPreviewDeltaStatements: 6,
} as const;

export function assertDashboardPerformanceStructuralBounds(
  actual: DashboardPerformanceStructuralCounters,
): void {
  const bounds = DASHBOARD_PERFORMANCE_STRUCTURAL_BOUNDS;
  const exact: readonly (keyof DashboardPerformanceStructuralCounters)[] = [
    "rowPatchDayWireParses",
    "logsSpanEventParses",
  ];
  for (const key of exact) {
    if (actual[key] !== bounds[key]) {
      throw new Error(`dashboard performance ${key} must equal ${String(bounds[key])}; measured ${String(actual[key])}`);
    }
  }
  const maximum: readonly (keyof DashboardPerformanceStructuralCounters)[] = [
    "dayWireStatements",
    "logsFilesInScope",
    "runSnapshotStatements",
    "memberPreviewDeltaStatements",
  ];
  for (const key of maximum) {
    if (actual[key] > bounds[key]) {
      throw new Error(`dashboard performance ${key} must be at most ${String(bounds[key])}; measured ${String(actual[key])}`);
    }
  }
}

function structuralCounters(measurements: Report["measurements"]): DashboardPerformanceStructuralCounters {
  const counter = (id: string, name: string): number => {
    const measurement = measurements.find((candidate) => candidate.id === id);
    if (measurement === undefined) throw new Error(`dashboard performance report is missing measurement ${id}`);
    const value = measurement.counters[name];
    if (value === undefined) throw new Error(`dashboard performance measurement ${id} is missing counter ${name}`);
    return value;
  };
  return {
    dayWireStatements: counter("day-wire", "sqliteStatements"),
    rowPatchDayWireParses: counter("row-patch", "dayWireSchemaParses"),
    logsSpanEventParses: counter("logs-section", "spanEventSchemaParses"),
    logsFilesInScope: counter("logs-section", "corpusFilesInScope"),
    runSnapshotStatements: counter("run-snapshot", "sqliteStatements"),
    memberPreviewDeltaStatements: counter("member-preview", "previewDeltaStatements"),
  };
}

function gitFacts(): { commit: string; trackedTreeClean: boolean } {
  const commit = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const status = execFileSync(
    "git",
    ["status", "--porcelain", "--untracked-files=no"],
    { encoding: "utf8" },
  ).trim();
  return { commit, trackedTreeClean: status === "" };
}

function selfCheckStatementCounter(fixture: PerfFixture): void {
  assertStatementCounterObserves({
    prepareProbe: () => {
      fixture.database.getMeta();
    },
  });
}

function markdownTable(report: Report): string {
  const lines = [
    "| # | Path | Audit | median ms | p95 ms | Counters |",
    "|---|---|---|---|---|---|",
  ];
  for (const [index, measurement] of report.measurements.entries()) {
    const counters = Object.entries(measurement.counters)
      .map(([key, value]) => `${key} ${value.toLocaleString("en-US")}`)
      .join(" · ");
    const timing = measurement.timing === undefined
      ? ["—", "—"]
      : [measurement.timing.medianMs.toFixed(2), measurement.timing.p95Ms.toFixed(2)];
    lines.push(
      `| ${String(index + 1)} | ${measurement.label} | ${measurement.auditFinding} `
      + `| ${timing[0]} | ${timing[1]} | ${counters} |`,
    );
  }
  return lines.join("\n");
}

export async function runDashboardBenchmark(): Promise<void> {
  const argv = process.argv.slice(2);
  const iterationsFlag = argv.indexOf("--iterations");
  const iterations = iterationsFlag === -1
    ? 7
    : z.coerce.number().int().min(5).parse(argv[iterationsFlag + 1]);
  const jsonFlag = argv.indexOf("--json");
  const jsonPath = jsonFlag === -1 ? undefined : z.string().min(1).parse(argv[jsonFlag + 1]);

  const seedStarted = performance.now();
  const fixture = await seedDashboardPerfFixture();
  const seedMs = round(performance.now() - seedStarted);
  try {
    selfCheckStatementCounter(fixture);
    const corpus = noteCorpus(fixture);
    const git = gitFacts();
    const cpu = cpus();
    const report = ReportSchema.parse({
      measuredAt: new Date().toISOString(),
      commit: git.commit,
      trackedTreeClean: git.trackedTreeClean,
      machine: {
        node: process.version,
        platform: `${process.platform}-${process.arch}`,
        cpu: cpu[0]?.model ?? "unknown",
        cores: cpu.length,
        memoryGb: round(totalmem() / 1024 ** 3),
      },
      fixture: {
        day: PERF_FIXTURE_PROFILE.day,
        dayRunCount: fixture.seeded.dayRunCount,
        neighbouringRunCount: fixture.seeded.neighbouringRunCount,
        operationMemberCount: fixture.seeded.operationMemberCount,
        noteLines: fixture.seeded.noteLines,
        noteFiles: corpus.files,
        noteBytes: corpus.bytes,
        receiptCount: fixture.seeded.receiptCount,
        seedMs,
      },
      measurements: measure(fixture, iterations),
    });
    writeReport(report, iterations, jsonPath);
    assertDashboardPerformanceStructuralBounds(structuralCounters(report.measurements));
  } finally {
    await fixture.close();
  }
}

function writeReport(report: Report, iterations: number, jsonPath: string | undefined) {
  const summary = [
    "",
    `## Dashboard §7.4 baseline — ${report.commit.slice(0, 8)}${report.trackedTreeClean ? "" : " + UNCOMMITTED CHANGES"}`,
    "",
    `Fixture: ${report.fixture.dayRunCount.toLocaleString("en-US")} rows on ${report.fixture.day} `
    + `(one ${String(report.fixture.operationMemberCount)}-member operation), `
    + `${report.fixture.neighbouringRunCount.toLocaleString("en-US")} rows on three neighbouring days, `
    + `${report.fixture.noteLines.toLocaleString("en-US")} note lines in `
    + `${String(report.fixture.noteFiles)} files (${(report.fixture.noteBytes / 1024 / 1024).toFixed(2)} MB), `
    + `${String(report.fixture.receiptCount)} derived receipts. Seeded in ${String(report.fixture.seedMs)} ms.`,
    "",
    `Machine: ${report.machine.cpu} · ${String(report.machine.cores)} cores · `
    + `${String(report.machine.memoryGb)} GB · node ${report.machine.node} · ${report.machine.platform}.`,
    `Iterations: ${String(iterations)} measured after one discarded warm-up; a row with no duration `
    + "is a count-only finding.",
    "",
    markdownTable(report),
    "",
  ].join("\n");
  process.stdout.write(summary);

  if (jsonPath !== undefined) {
    writeFileSync(jsonPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
    process.stdout.write(`\nwrote ${jsonPath}\n`);
  } else {
    process.stdout.write(`\n${JSON.stringify(report, null, 2)}\n`);
  }
}

const entryPath = process.argv[1];
if (entryPath !== undefined
  && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(resolve(entryPath))) {
  await runDashboardBenchmark();
}
