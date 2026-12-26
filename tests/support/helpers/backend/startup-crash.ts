import type { WriteIntentRecord, WriteAttemptRecord } from "../../../../src/rules/write-safety/write-safety.js";
import { deriveWriteAuthorityReason } from "../../../../src/rules/write-safety/write-authority-reason.js";
import { ERROR_CATALOG } from "../../../../src/models/failures/error-catalog.js";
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

const message = `RUN_CRASH_WRITE_UNRESOLVED: ${ERROR_CATALOG.RUN_CRASH_WRITE_UNRESOLVED.text}`;
const crashReason = () => deriveWriteAuthorityReason("interrupted-write", "authority-row", "worker-exited-before-receipt");

export function interruptedIntent(intent: WriteIntentRecord, now: string) {
  return intent.status === "attempting" ? { ...intent, status: "parked", version: intent.version + 1, updatedAt: now,
    parkedCode: "unknown", message, authorityReason: crashReason() } : intent;
}

export function interruptedAttempt(attempt: WriteAttemptRecord, now: string) {
  return attempt.outcome.state === "attempting" ? { ...attempt, recordedAt: now, outcome: { state: "parked", code: "unknown", message, authorityReason: crashReason() } } : attempt;
}
