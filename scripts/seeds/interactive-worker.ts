import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { composeWorkerRuntime } from "../../src/backend/app/composition/worker-compose.js";
import { rebuildRuntimeIsolation } from "../../src/backend/app/config/runtime-isolation.js";
import { acquireSharedRuntimeAdmission } from "../../src/backend/storage/admission/admission.js";
import { WorkerRuntimeLifetimeLock } from "../../src/backend/storage/admission/lifetime-lock.js";
import { PositiveIntSchema } from "../../src/rules/identity/ids.js";
import { systemClock } from "../../src/rules/time/clock.js";
import { INTERACTIVE_WORKFLOW } from "./interactive-requests.js";
import { InteractiveRehearsalRefusedError, openInteractiveStore, refusedDuoCeremonies, simulatedPreflight } from "./interactive-seams.js";
import { createInteractiveSessions } from "./interactive-sessions.js";

async function runInteractiveWorker([port, subcommand, ...args]: readonly string[]): Promise<number> {
  const [workflowId] = args;
  if (subcommand !== "worker" || workflowId !== INTERACTIVE_WORKFLOW) throw new InteractiveRehearsalRefusedError("workflow");
  const controller = new AbortController();
  const lock = await WorkerRuntimeLifetimeLock.receive(PositiveIntSchema.parse(Number(port)),
    () => { controller.abort(new Error("interactive-rehearsal-parent-disconnected")); });
  const { workspace } = lock;
  openInteractiveStore(workspace);
  const machine = acquireSharedRuntimeAdmission(workspace, lock);
  try {
    const report = await composeWorkerRuntime({ lifetimeLock: lock, stopSignal: controller.signal, admission: machine,
      repoRoot: fileURLToPath(new URL("../..", import.meta.url)), isolation: rebuildRuntimeIsolation, env: {}, args, clock: systemClock,
      ids: { uuid: randomUUID }, preflightRunnerFactory: simulatedPreflight, duoCeremony: refusedDuoCeremonies,
      createSessionFactory: () => createInteractiveSessions({ clock: systemClock, signal: controller.signal, workflowId, workspace }) });
    return report.closure === "unproved" ? 1 : 0;
  } finally { machine.release(); }
}

let exitCode = 1;
try { exitCode = await runInteractiveWorker(process.argv.slice(2)); }
catch (error) { process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`); }
process.exit(exitCode);
