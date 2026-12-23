import { buildVersion } from "../../storage/maintenance/startup-person-stores.js";
import type { DebugEvent } from "../../../models/events/timeline.js";
import { hasUnprovedSourceClosure, retainAuthoritySourceClosure } from "../../storage/source-closure.js";
import type { RuntimeLifetimeLock } from "../../storage/admission/lifetime-lock.js";
import { randomUUID } from "node:crypto";
import { createDebugEventWriter } from "../../logs/debug-events.js";
import { withEmergencyTimelineWriter } from "../../logs/emergency-faults.js";
import { systemClock, type Clock } from "../../../rules/time/clock.js";
import { createNativeBrowserProbe } from "../../runtime/browser/native-browser.js";
import { withOperationProof } from "../../storage/configuration/credential-safe-file.js";
import { RuntimeAdmission as StorageAdmission, type RuntimeAdmission, type StartupPredecessorRepair } from "../../storage/admission/admission.js";
import type { AuthorityDatabase } from "../../storage/sqlite/authority-database.js";
import type { SlowOperationHook } from "../../storage/sqlite/authority-repositories.js";

export async function withStoppedMachineStorage<Result>(workspace: string, lifetime: RuntimeLifetimeLock,
  work: (machine: RuntimeAdmission, owned: RuntimeAdmission[]) => Promise<Result>, repairAtStartup?: StartupPredecessorRepair): Promise<Result> {
  const machine = await StorageAdmission.issue.convertStoppedMachineControl(workspace, lifetime, { convertPredecessor: true, repairAtStartup });
  const owned: RuntimeAdmission[] = [];
  let outcome: { value: Result } | undefined, primary: { error: unknown } | undefined;
  try {
    outcome = { value: await withOperationProof(async () => {
      await machine.stopped.upgradeBrowserRoots(createNativeBrowserProbe, systemClock);
      return work(machine, owned);
    }) };
  }
  catch (error) { primary = { error }; }
  if (primary !== undefined && hasUnprovedSourceClosure(primary.error)) {
    machine.retainSourceClosure(primary.error);
    throw retainAuthoritySourceClosure([primary.error], { admission: { machine, owned } });
  }
  const failures: unknown[] = [];
  for (const child of owned) try { child.release(); } catch (error) { failures.push(error); }
  if (failures.length === 0) try { machine.release(); } catch (error) { failures.push(error); }
  if (failures.length !== 0) {
    const failure = retainAuthoritySourceClosure(primary === undefined ? failures : [primary.error, ...failures], { admission: { machine, owned } });
    lifetime.retainSourceClosure(failure); throw failure;
  }
  if (primary !== undefined) throw primary.error;
  if (outcome === undefined) throw new Error("storage-startup-result-missing");
  return outcome.value;
}

const SLOW_READ_REPORT_INTERVAL_MS = 60_000;

export function createSlowOperationEvents(category: "boot" | "http" | "worker", clock: Clock) {
  type Sample = Parameters<SlowOperationHook>[0] & Readonly<{ omitted?: number }>;
  const pending: Sample[] = [];
  let lastReadReport = -Infinity, omittedReads = 0, worstReadMs = 0;
  type TimingEvent = Omit<DebugEvent, "build" | "pid" | "pinned">;
  let emit: ((input: TimingEvent) => unknown) | undefined;
  const deliver = (operation: Sample): void => {
    try {
      emit?.({ category, phase: operation.phase ?? "settled", area: "storage", reason: "slow-operation", code: operation.name,
        durationMs: operation.durationMs, ...(operation.omitted === undefined ? {} : { omitted: operation.omitted }), correlationId: randomUUID() });
    } catch { return; }
  };
  return Object.freeze({
    hook(operation: Parameters<SlowOperationHook>[0]) {
      let sample: Sample = operation;
      if (operation.name === "read-snapshot") {
        const now = clock.monotonicMs();
        worstReadMs = Math.max(worstReadMs, operation.durationMs);
        if (now - lastReadReport < SLOW_READ_REPORT_INTERVAL_MS) { omittedReads++; return; }
        sample = { ...operation, durationMs: worstReadMs, omitted: omittedReads || undefined };
        lastReadReport = now;
        worstReadMs = 0;
        omittedReads = 0;
      }
      if (emit === undefined) pending.push(sample);
      else deliver(sample);
    },
    attach(debugEvents: { emit(input: TimingEvent): unknown }) {
      emit = input => debugEvents.emit(input);
      for (const operation of pending.splice(0)) deliver(operation);
    },
  });
}

export function attachStorageSlowOperations(slow: ReturnType<typeof createSlowOperationEvents>, database: AuthorityDatabase, clock: Clock, stateRoot: string): void {
  const build = buildVersion();
  slow.attach(createDebugEventWriter({ repository: withEmergencyTimelineWriter(database.authority.timelineEvents, { stateRoot, clock, build }), clock, build }));
}
