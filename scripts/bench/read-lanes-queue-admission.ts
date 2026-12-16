import { admitG4Queue, type fetchG4Days, type G4DayRead } from "./read-lanes-queue-rows.js";
import type { WorkflowSourcePolicy } from "../../src/models/config/dashboard-workflow-sources.js";

const REQUEST_TIMEOUT_MS = 30_000;

export class G4ClosureUnprovedError extends Error {
  override readonly name = "G4ClosureUnprovedError";
}

export type G4Backend = Readonly<{ origin: string; session: string; stop: () => Promise<boolean> }>;
export type G4WorkloadDeps = Readonly<{
  withCopy: <T>(use: (workspace: string, retainClone: () => void) => Promise<T>) => Promise<T>;
  admit: (workspace: string) => Promise<string>;
  startBackend: (workspace: string, profileId: string) => Promise<G4Backend>;
  fetchDays: typeof fetchG4Days;
}>;

async function readOnAdmissionCopy(days: readonly string[], deps: G4WorkloadDeps): Promise<readonly G4DayRead[]> {
  return await deps.withCopy(async (workspace, retainClone) => {
    const profileId = await deps.admit(workspace);
    const backend = await deps.startBackend(workspace, profileId).catch((cause: unknown) => {
      if (cause instanceof G4ClosureUnprovedError) retainClone();
      throw cause;
    });
    const [work] = await Promise.allSettled([deps.fetchDays({ origin: backend.origin, session: backend.session, days, timeoutMs: REQUEST_TIMEOUT_MS })]);
    if (!await backend.stop()) {
      retainClone();
      throw new G4ClosureUnprovedError("read-lanes-g4-admission-closure-unproved", { cause: work.status === "rejected" ? work.reason : undefined });
    }
    if (work.status === "rejected") throw work.reason;
    return work.value;
  });
}

export async function runG4Workload<Run, Result>({ days, workflow, policy, runs, measure }: Readonly<{
  days: readonly string[]; workflow: string; policy?: WorkflowSourcePolicy; runs: readonly Run[];
  measure: (run: Run, workspace: string, retainClone: () => void) => Promise<Result>;
}>, deps: G4WorkloadDeps): Promise<Result[]> {
  await admitG4Queue({ days, workflow, readDays: list => readOnAdmissionCopy(list, deps), ...(policy === undefined ? {} : { policy }) });
  const results: Result[] = [];
  for (const run of runs) results.push(await deps.withCopy((workspace, retainClone) => measure(run, workspace, retainClone)));
  return results;
}
