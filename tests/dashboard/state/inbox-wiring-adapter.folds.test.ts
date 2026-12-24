// @vitest-environment jsdom
import assert from "node:assert/strict";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { DashboardDayWire } from "../../../src/models/dashboard/projection.js";
import { RunIdSchema } from "../../../src/rules/identity/ids.js";
import * as inboxRows from "../../../src/dashboard/state/inbox-rows.js";
import { FIXTURE_DAY_WIRE } from "../../support/fixtures/dashboard/fixture-queue.js";
import { failureId, harness, row, unmountInboxHarness } from "../../support/helpers/dashboard/inbox-wiring-harness.js";

vi.mock("../../../src/dashboard/state/inbox-rows.js", async original => {
  const actual = await original<typeof inboxRows>();
  return { ...actual, foldRows: vi.fn(actual.foldRows) };
});

type Harness = Awaited<ReturnType<typeof harness>>;
type Surface = DashboardDayWire["queueSurfaces"][number];

const LIVE = RunIdSchema.parse("00000000-0000-4000-8000-000000000551"), DRY = RunIdSchema.parse("00000000-0000-4000-8000-000000000552");
const folds = vi.mocked(inboxRows.foldRows);

const failed = (notificationId: string, runId: string) => row("run-failed", { notificationId, title: "Run failed", summary: "UCPath could not be reached.",
  link: { kind: "failure", runId, failureId } });
const surface = (runId: Surface["runId"], dryRun: boolean): Surface => ({ ...FIXTURE_DAY_WIRE.queueSurfaces[0], runId, dryRun });

function dayBinding({ binding }: Harness, queueSurfaces: readonly Surface[]): Harness["binding"] {
  const { authority } = binding;
  const day = { state: "loaded" as const, value: { ...FIXTURE_DAY_WIRE, queueSurfaces: [...queueSurfaces] } };
  return { ...binding, authority: { ...authority, dayState: { ...authority.dayState, day } } };
}

const shown = ({ value }: Harness) => {
  assert(value.state.state === "ready");
  return value.state.items.map(item => [item.mode, item.count]);
};

async function twoRuns(): Promise<Harness> {
  const h = await harness();
  h.setRows([failed("00000000-0000-4000-8000-0000000000e1", LIVE), failed("00000000-0000-4000-8000-0000000000e2", DRY)]);
  await h.render(true, dayBinding(h, [surface(LIVE, false), surface(DRY, true)]));
  return h;
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});
afterEach(async () => {
  await unmountInboxHarness();
  vi.unstubAllGlobals();
});

it("hands on the same inbox and does not group the notices again when only the status of a run changes", async () => {
  const h = await twoRuns();
  expect(shown(h)).toEqual([["live", undefined], ["dry-run", undefined]]);
  const { value } = h;
  folds.mockClear();
  await h.render(true, dayBinding(h, [surface(LIVE, false), surface(DRY, true)]));
  expect(h.value).toBe(value);
  expect(folds).not.toHaveBeenCalled();
  expect(shown(h)).toEqual([["live", undefined], ["dry-run", undefined]]);
});

it("keeps the run modes of an earlier day and takes a changed mode", async () => {
  const h = await twoRuns();
  await h.render(true, dayBinding(h, []));
  expect(shown(h)).toEqual([["live", undefined], ["dry-run", undefined]]);
  await h.render(true, dayBinding(h, [surface(DRY, false)]));
  expect(shown(h)).toEqual([["live", 2]]);
});
