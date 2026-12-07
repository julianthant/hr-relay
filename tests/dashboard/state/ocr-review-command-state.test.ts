import assert from "node:assert/strict";
import { it } from "vitest";
import type { DashboardCommandBinding } from "../../../src/dashboard/app/dashboard-app-model.js";
import type { DashboardClient } from "../../../src/dashboard/client/index.js";
import { bindReviewOwner, reviewMemory, type ReviewMemory } from "../../../src/dashboard/state/ocr-review-command-state.js";
import type { DashboardDayState } from "../../../src/dashboard/state/use-dashboard-day.js";
import { FIXTURE_DAY_WIRE } from "../../support/fixtures/dashboard/fixture-queue.js";
import { SOURCE_RUN_ID } from "../../support/fixtures/ocr/source-pages.js";

it("resumes a closed draft on the row its new binding has already served", () => {
  const owner = { client: {} as DashboardClient, epoch: {}, actor: "operator", day: FIXTURE_DAY_WIRE.day };
  const memory = reviewMemory({ ...owner, runId: SOURCE_RUN_ID });
  const stop = memory.subscribe(() => undefined);
  memory.draft = { revision: 1, fields: {}, includes: { "record-1": false } };
  let watching = 0;
  const dayState = { queueRowRevision: () => 3, subscribeQueueRows: () => { watching++; return () => { watching--; }; } } as unknown as DashboardDayState;
  const resumed: ReviewMemory[] = [];
  bindReviewOwner(owner, { authority: { dayState } } as unknown as DashboardCommandBinding, owned => resumed.push(owned));
  assert.deepEqual(resumed, [memory]);
  assert.equal(watching, 1);
  memory.watch?.stop();
  stop();
});
