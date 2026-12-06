import assert from "node:assert/strict";
import { it, vi } from "vitest";
import { BackfillGapObservationSchema } from "../../../../../src/backend/runs/notifications/backfill-gap.js";
import { createDashboardStreamHub } from "../../../../../src/backend/transports/http/subscriptions/dashboard-stream.js";
import { RunIdSchema } from "../../../../../src/rules/identity/ids.js";
import { createProfileFixtureSet } from "../../../../support/helpers/admission-fixture.js";
import { DAY, makeWorld, queuedEventOf } from "../../../../support/helpers/backend/dashboard-harness.js";
import { failureStatus } from "../../../../../src/backend/transports/http/routes/failure-status.js";

it("refuses new and suspended reconnects after the hub closes", async () => {
  const fixtures = createProfileFixtureSet();
  try {
    const world = await makeWorld({ profileFixture: fixtures.create });
    try {
      const recording = Promise.withResolvers<void>();
      const detected = vi.fn(async (input: unknown) => {
        await recording.promise;
        return { published: false as const, gap: BackfillGapObservationSchema.parse(input) };
      });
      const read = vi.fn(() => assert.fail("a closed hub must not read a run panel"));
      const hub = createDashboardStreamHub({ projection: world.projection, backfillGaps: { detected }, runPanels: { read, describeRefusal: failureStatus } });
      try {
        const { runId } = queuedEventOf(world, { seed: 1 });
        const cursor = world.projection.cursor();
        queuedEventOf(world, { seed: 2 });
        const input = { day: DAY, run: RunIdSchema.parse(runId), lastEventId: cursor, lastProjectionGeneration: world.projection.generation() };
        const resumed = assert.rejects(hub.connect(input), /dashboard stream hub is closed/u);
        assert.equal(detected.mock.calls.length, 1);
        hub.close();
        recording.resolve();

        await resumed;
        await assert.rejects(hub.connect(input), /dashboard stream hub is closed/u);
        assert.equal(detected.mock.calls.length, 1);
        assert.equal(hub.subscriberCount(), 0);
        assert.equal(read.mock.calls.length, 0);
      } finally { hub.close(); recording.resolve(); }
    } finally { await world.dispose(); }
  } finally { await fixtures.close(); }
});
