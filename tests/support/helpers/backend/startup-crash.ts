import { reconcileStartupCrash } from "../../../../src/backend/runs/lifecycle/startup-crash-recovery.js";
import { RunRecordService } from "../../../../src/backend/runs/lifecycle/run-record-service.js";
import { sequentialIdFactory } from "../../fixtures/phase1f-run-fixtures.js";
import type { createParkedWriteRoundTripTestWorld } from "./parked-write-round-trip-world.js";

type RoundTrip = Awaited<ReturnType<ReturnType<typeof createParkedWriteRoundTripTestWorld>["roundTrip"]>>;

export function crashInput({ database, clock, profile }: Pick<RoundTrip, "database" | "clock" | "profile">) {
  const lifecycle = new RunRecordService({ database, clock, ids: sequentialIdFactory("f"), publishQueued: () => {} });
  return { machine: profile.machine, admission: profile.admission, database, clock, lifecycle, lock: profile.lifetime };
}

export function startAfterCrash(h: Pick<RoundTrip, "database" | "clock" | "profile">): void {
  reconcileStartupCrash(crashInput(h));
}
