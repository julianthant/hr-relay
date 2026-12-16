import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import { assertSeededCounts, checkpointTargets } from "../../../scripts/bench/dashboard-checkpoint-targets.js";

type Row = { id: string; day: string; at: string; workflow: string; state?: string; outcome?: string | null; parent?: string | null; pause?: string | null };
const opened: DatabaseSync[] = [];
const SIZE = { runs: 3, pausedRuns: 1, timelineEntries: 2, notifications: 0, mix: "development" } as const;
const uuid = (digit: string) => `${digit.repeat(8)}-${digit.repeat(4)}-4${digit.repeat(3)}-8${digit.repeat(3)}-${digit.repeat(12)}`;

function store(rows: readonly Row[]): DatabaseSync {
  const database = new DatabaseSync(":memory:");
  opened.push(database);
  database.exec("CREATE TABLE runs (id TEXT, local_day TEXT, enqueued_at TEXT, workflow TEXT, state TEXT, outcome TEXT, parent_id TEXT, pause_state TEXT)");
  const insert = database.prepare("INSERT INTO runs VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
  for (const row of rows) insert.run(row.id, row.day, row.at, row.workflow, row.state ?? "terminal", row.outcome ?? "done", row.parent ?? null, row.pause ?? null);
  return database;
}

afterEach(() => { for (const database of opened.splice(0)) database.close(); });

it("opens the latest finished root run and the latest finished OCR run across the local store and the history archive", () => {
  const local = store([
    { id: uuid("1"), day: "2026-12-09", at: "2026-12-09T10:00:00.000Z", workflow: "separations" },
    { id: uuid("2"), day: "2026-12-10", at: "2026-12-10T09:00:00.000Z", workflow: "separations", outcome: "failed" },
    { id: uuid("3"), day: "2026-12-10", at: "2026-12-10T09:30:00.000Z", workflow: "i9-check", parent: uuid("1") },
  ]);
  const archive = store([
    { id: uuid("4"), day: "2026-12-09", at: "2026-12-09T11:00:00.000Z", workflow: "onboarding" },
    { id: uuid("5"), day: "2026-12-01", at: "2026-12-01T08:00:00.000Z", workflow: "ocr" },
  ]);
  expect(checkpointTargets([local, archive], "copy")).toEqual({ data: "copy", logs: { runId: uuid("4"), day: "2026-12-09" }, review: { runId: uuid("5"), day: "2026-12-01" } });
});

it("opens a seeded store's logs from the history archive, because finished native runs hold no log rows", () => {
  const native = store([
    { id: uuid("1"), day: "2026-12-10", at: "2026-12-10T10:00:00.000Z", workflow: "separations" },
    { id: uuid("2"), day: "2026-12-10", at: "2026-12-10T09:00:00.000Z", workflow: "ocr" },
  ]);
  const archive = store([{ id: uuid("4"), day: "2026-12-09", at: "2026-12-09T11:00:00.000Z", workflow: "onboarding" }]);
  expect(checkpointTargets([native, archive], "seeded")).toEqual({ data: "seeded",
    logs: { runId: uuid("4"), day: "2026-12-09" }, review: { runId: uuid("2"), day: "2026-12-10" } });
});

it("requires a finished native OCR run even when the archive has a review target", () => {
  const seeded = store([{ id: uuid("4"), day: "2026-12-09", at: "2026-12-09T11:00:00.000Z", workflow: "onboarding" }]);
  const archive = store([
    { id: uuid("5"), day: "2026-12-01", at: "2026-12-01T08:00:00.000Z", workflow: "ocr" },
    { id: uuid("6"), day: "2026-12-02", at: "2026-12-02T08:00:00.000Z", workflow: "onboarding" },
  ]);
  expect(() => checkpointTargets([seeded, archive], "seeded")).toThrow("checkpoint-review-run-missing");
  expect(() => checkpointTargets([store([])], "seeded")).toThrow("checkpoint-logs-run-missing");
});

it.each([
  [[{ id: uuid("5"), day: "2026-12-01", at: "2026-12-01T08:00:00.000Z", workflow: "ocr" }], "checkpoint-logs-run-missing"],
  [[{ id: uuid("4"), day: "2026-12-09", at: "2026-12-09T11:00:00.000Z", workflow: "onboarding" }], "checkpoint-review-run-missing"],
  [[{ id: uuid("4"), day: "2026-12-09", at: "2026-12-09T11:00:00.000Z", workflow: "onboarding" },
    { id: uuid("5"), day: "2026-12-01", at: "2026-12-01T08:00:00.000Z", workflow: "ocr", state: "running", outcome: null }], "checkpoint-review-run-missing"],
])("refuses a store without a screen's run before timing (%#)", (rows, reason) => {
  expect(() => checkpointTargets([store(rows)], "copy")).toThrow(reason);
});

const seededRows = (paused: number, runs = 3) => Array.from({ length: runs }, (_, index): Row => ({
  id: uuid(String(index + 1)), day: "2026-12-09", at: "2026-12-09T10:00:00.000Z", workflow: "separations", pause: index < paused ? "paused" : null,
}));

const nativeRows = (paused: number, runs = 3): Row[] => [...seededRows(paused, runs),
  { id: uuid("5"), day: "2026-12-10", at: "2026-12-10T09:00:00.000Z", workflow: "ocr" },
  { id: uuid("6"), day: "2026-12-10", at: "2026-12-10T09:00:01.000Z", workflow: "ocr-page", parent: uuid("5") },
];

it("counts the additional native review and page separately from the requested background size", () => {
  expect(() => assertSeededCounts({ state: store(nativeRows(1)), archive: store(seededRows(1)) }, SIZE)).not.toThrow();
});

it.each([
  [nativeRows(1, 2), seededRows(1), "checkpoint-seeded-runs-mismatch"],
  [nativeRows(1), seededRows(1, 4), "checkpoint-seeded-runs-mismatch"],
  [nativeRows(0), seededRows(1), "checkpoint-seeded-paused-mismatch"],
  [nativeRows(1), seededRows(2), "checkpoint-seeded-paused-mismatch"],
])("refuses a seeded store whose counts differ from the requested size (%#)", (state, archive, reason) => {
  expect(() => assertSeededCounts({ state: store(state), archive: store(archive) }, SIZE)).toThrow(reason);
});
