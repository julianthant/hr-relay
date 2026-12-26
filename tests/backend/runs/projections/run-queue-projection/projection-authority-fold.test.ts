import { expect, it, vi } from "vitest";
import { QueueAuthorityFold } from "../../../../../src/backend/runs/projections/run-queue-projection/projection-authority-fold.js";
import { manualClock } from "../../../../../src/rules/time/clock.js";
import { runRecordOf } from "../../../../support/helpers/backend/dashboard-harness.js";

it("adopts the model baseline at its certified position and refuses a run change during transfer", () => {
  let runIds: readonly string[] = [];
  const rebaseline = vi.fn();
  const fold = new QueueAuthorityFold({
    clock: manualClock(new Date("2026-12-01T12:00:00Z")),
    reader: { withRunTreeSnapshot: (_ids, read) => read([]), list: vi.fn() },
    authority: { runStateFacts: { list: () => [], lastClaim: () => undefined, changes: () => ({ position: 8, runIds, evidenceRunIds: [] }) } },
  }, { rebaseline, changed: vi.fn(), clearDays: vi.fn(), reset: vi.fn(), clearForeground: vi.fn(), restamp: vi.fn(), emit: vi.fn() });
  const runs = [runRecordOf({ seed: 30 })];
  expect(fold.rebuild({ start: 7, runs })).toBe("rebuilt");
  expect(fold.position()).toBe(8);
  expect(rebaseline).toHaveBeenCalledExactlyOnceWith(runs);
  runIds = ["run-moved"];
  expect(fold.rebuild({ start: 7, runs })).toBe("stale");
  expect(rebaseline).toHaveBeenCalledTimes(1);
});
