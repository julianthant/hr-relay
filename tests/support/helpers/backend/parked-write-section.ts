import assert from "node:assert/strict";
import { createOperatorProjection } from "../../../../src/backend/app/composition/dashboard/queue.js";
import { createOperatorRunDetail } from "../../../../src/backend/app/composition/dashboard/run-detail.js";
import { buildGateParkSection } from "../../../../src/backend/runs/queries/run-detail/gate-park.js";
import { testRunService } from "../../fixtures/run-lifecycle-fixtures.js";
import { WRITE_FIXTURE_RUN_ID, WRITE_FIXTURE_WORKFLOW_ID } from "../../fixtures/write-sequencer-contracts.js";
import { writeFixtureDescriptor } from "../../fixtures/write-sequencer-descriptors.js";
import type { createParkedWriteRoundTripTestWorld } from "./parked-write-round-trip-world.js";

type RoundTrip = Awaited<ReturnType<ReturnType<typeof createParkedWriteRoundTripTestWorld>["roundTrip"]>>;

export function parkedSection({ database, clock, profile }: Pick<RoundTrip, "database" | "clock" | "profile">,
  descriptor: typeof writeFixtureDescriptor = writeFixtureDescriptor) {
  const reader = testRunService(database, clock);
  const descriptors = { resolve: (id: string) => id === WRITE_FIXTURE_WORKFLOW_ID ? descriptor : undefined };
  const projection = createOperatorProjection({ database, reader, descriptors, clock, stateRoot: profile.stateRoot,
    appVersion: "0.1.0", descriptorSetHash: descriptor.contractFingerprint,
    ledger: { foldActivityRange: () => { throw new Error("unrequested activity"); } } });
  const deps = createOperatorRunDetail({ database, projection, runReader: reader, stateRoot: profile.stateRoot,
    canonical: { database, reader, descriptors } });
  const section = buildGateParkSection(deps, WRITE_FIXTURE_RUN_ID, "parked-write");
  assert.ok(section.section === "parked-write");
  return section.payload;
}
