import { randomUUID } from "node:crypto";
import { ApplicationLifecycleSchema } from "../../../models/dashboard/application-lifecycle.js";
import { applicationStateOf } from "../../../rules/runs/run-interrupt.js";
import { ApplicationAdmissionRefusedError } from "../../storage/sqlite/run-store-contracts.js";
import type { AuthorityDatabase } from "../../storage/sqlite/authority-database.js";
import type { ReadModel } from "../../storage/sqlite/read-model/read-model.js";
import { readLifecycleView } from "../projections/read-model/lifecycle-view.js";

export interface ApplicationUpdateHost {
  pending(): boolean;
  install(): Promise<void>;
}

interface LifecycleInput {
  database: AuthorityDatabase;
  model: ReadModel | undefined;
  workflowRegistered?: (workflowId: string) => boolean;
  requestQuit(): void;
  updateHost?: ApplicationUpdateHost;
  onFailure(error: unknown): void;
}

type View = Awaited<ReturnType<typeof readLifecycleView>>;

function snapshotOf(input: LifecycleInput, facts: View["facts"], quitting: boolean) {
  const registered = (workflow: string) => input.workflowRegistered?.(workflow) !== false;
  return ApplicationLifecycleSchema.parse({ runtimeGeneration: facts.runtimeGeneration,
    state: applicationStateOf({ quitting, admission: facts.admission }), pause: facts.pause,
    targets: facts.runs.map(run => ({ runId: run.runId, expectedVersion: run.expectedVersion,
      ...(run.pause === undefined ? {} : { pause: run.pause, resumeUnavailable: run.resumeUnavailable }),
      pauseUnavailable: !registered(run.workflow) || run.pauseRefused })),
    update: input.updateHost === undefined ? "installer-unavailable" : facts.busy ? "deferred" : input.updateHost.pending() ? "pending" : "idle",
    ...(facts.runs.some(run => !run.parkedWrite && !registered(run.workflow)) ? { quitUnavailable: true } : {}),
  });
}

function readDeadline(signal?: AbortSignal) {
  const deadline = AbortSignal.timeout(10_000);
  return signal === undefined ? deadline : AbortSignal.any([signal, deadline]);
}

async function readQuitView(read: (signal: AbortSignal) => Promise<View>, lifetime: AbortSignal, input: Readonly<LifecycleInput>) {
  for (;;) {
    const signal = readDeadline(lifetime);
    try { return await read(signal); }
    catch (error) {
      if (lifetime.aborted || !signal.aborted || !(error instanceof Error) || error.cause !== signal.reason) throw error;
      input.onFailure(error);
    }
  }
}

export function createApplicationLifecycle(input: Readonly<LifecycleInput>) {
  const { database, model } = input;
  if (model === undefined) throw new Error("dashboard-lifecycle-model-missing");
  const sequence = () => database.changes.capturedChangeKey().changeLogSeq;
  const read = async (signal: AbortSignal) => readLifecycleView(model, sequence(), signal);
  const current = (view: View) => model.position().state === "live" && model.position().generation === view.generation && view.seq === sequence();
  let quitting = false;
  let scheduled: ReturnType<typeof setTimeout> | undefined;
  const clearScheduledQuit = () => {
    clearTimeout(scheduled);
    scheduled = undefined;
  };
  const lifetime = new AbortController();
  const observeQuit = () => {
    void readQuitView(read, lifetime.signal, input).then(view => {
      clearScheduledQuit();
      if (lifetime.signal.aborted) return;
      const fresh = current(view);
      if (fresh && !view.facts.quitHeld) return;
      if (!fresh || !view.facts.quitReady) { scheduled = setTimeout(observeQuit, 50); return; }
      quitting = true;
      input.requestQuit();
    }).catch((error: unknown) => {
      clearScheduledQuit();
      if (!lifetime.signal.aborted) input.onFailure(error);
    });
  };
  return Object.freeze({
    async snapshot(signal?: AbortSignal) { return snapshotOf(input, (await read(readDeadline(signal))).facts, quitting); },
    quitAccepted() { if (!quitting && scheduled === undefined) scheduled = setTimeout(observeQuit, 0); },
    async installIdleUpdate() {
      if (input.updateHost === undefined) throw new ApplicationAdmissionRefusedError("application-update-installer-unavailable");
      const view = await read(readDeadline());
      database.withAuthorityTransaction(repositories => {
        if (!current(view) || view.facts.admission !== "open" || view.facts.busy || !input.updateHost?.pending()) {
          throw new ApplicationAdmissionRefusedError("application-update-work-active");
        }
        repositories.runs.holdAdmission({ commandId: randomUUID(), runtimeGeneration: view.facts.runtimeGeneration, reason: "update" });
      });
      try { await input.updateHost.install(); }
      catch (error) { throw new ApplicationAdmissionRefusedError("application-update-install-failed", { cause: error }); }
    },
    dispose() {
      lifetime.abort();
      clearScheduledQuit();
    },
  });
}
