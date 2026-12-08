import { randomUUID } from "node:crypto";
import { AuthorityTableNameSchema } from "../../../models/config/authority.js";
import { ApplicationLifecycleSchema } from "../../../models/dashboard/application-lifecycle.js";
import { runClaim } from "../../../models/run/record.js";
import { applicationStateOf } from "../../../rules/runs/run-interrupt.js";
import { ApplicationAdmissionRefusedError } from "../../storage/sqlite/run-store-contracts.js";
import { readApplicationLifecycleFacts, type ApplicationLifecycleFacts } from "./application-lifecycle-facts.js";
import type { AuthorityDatabase } from "../../storage/sqlite/authority-database.js";

const FACT_TABLES = Object.freeze(AuthorityTableNameSchema.options.filter(table => table !== "notification_states"));

type ChangeKey = ReturnType<AuthorityDatabase["changeKey"]>;
type CachedFacts = Readonly<{ key: ChangeKey; position: ReturnType<AuthorityDatabase["changes"]["capturedChangeKey"]>; facts: ApplicationLifecycleFacts }>;

const sameKey = (a: ChangeKey, b: ChangeKey) =>
  a.authorityGeneration === b.authorityGeneration && a.dataVersion === b.dataVersion && a.totalChanges === b.totalChanges;

function onlyHealthWritten(database: AuthorityDatabase, cached: CachedFacts, key: ChangeKey): boolean {
  const position = database.changes.capturedChangeKey();
  return cached.key.authorityGeneration === key.authorityGeneration && cached.position.schemaCookie === position.schemaCookie
    && position.changeLogSeq > cached.position.changeLogSeq && database.changes.readChangeInterval(cached.position.changeLogSeq, FACT_TABLES).clear;
}

export interface ApplicationUpdateHost {
  pending(): boolean;
  install(): Promise<void>;
}

export function createApplicationLifecycle(input: Readonly<{
  database: AuthorityDatabase;
  workflowRegistered?: (workflowId: string) => boolean;
  requestQuit(): void;
  updateHost?: ApplicationUpdateHost;
  onFailure(error: unknown): void;
}>) {
  let quitting = false;
  let scheduled: ReturnType<typeof setTimeout> | undefined;
  let cached: CachedFacts | undefined;
  const factsAt = (reuse: boolean) => {
    const key = input.database.changeKey();
    if (reuse && cached !== undefined) {
      if (sameKey(cached.key, key)) return cached.facts;
      if (onlyHealthWritten(input.database, cached, key)) {
        cached = { key, position: input.database.changes.capturedChangeKey(), facts: cached.facts };
        return cached.facts;
      }
    }
    const facts = readApplicationLifecycleFacts(input.database);
    cached = { key, position: input.database.changes.capturedChangeKey(), facts };
    return facts;
  };
  const snapshotOf = (reuse: boolean) => input.database.withAuthorityReadSnapshot(() => {
    const facts = factsAt(reuse);
    const registered = (workflow: string) => input.workflowRegistered?.(workflow) !== false;
    return ApplicationLifecycleSchema.parse({ runtimeGeneration: facts.runtimeGeneration,
      state: applicationStateOf({ quitting, admission: facts.admission }), pause: facts.pause,
      targets: facts.runs.map(run => ({ runId: run.runId, expectedVersion: run.expectedVersion,
        ...(run.pause === undefined ? {} : { pause: run.pause, resumeUnavailable: run.resumeUnavailable }),
        pauseUnavailable: !registered(run.workflow) || run.pauseRefused })),
      update: input.updateHost === undefined ? "installer-unavailable" : facts.busy ? "deferred" : input.updateHost.pending() ? "pending" : "idle",
      ...(facts.runs.some(run => !run.parkedWrite && !registered(run.workflow)) ? { quitUnavailable: true } : {}),
    });
  });
  const snapshot = () => snapshotOf(true);
  const observeQuit = () => {
    scheduled = undefined;
    try {
      snapshotOf(false);
      if (input.database.authority.runs.quitAdmission() === undefined) return;
      const ready = input.database.dashboard.readApplicationActivity("non-terminal-runs")
        .every(run => run.lifecycle.state === "parked-write" || runClaim(run) === undefined && run.pause?.state === "paused");
      if (!ready) { scheduled = setTimeout(observeQuit, 50); return; }
      quitting = true;
      input.requestQuit();
    } catch (error) { input.onFailure(error); }
  };
  return Object.freeze({ snapshot,
    quitAccepted() { if (!quitting && scheduled === undefined) scheduled = setTimeout(observeQuit, 0); },
    async installIdleUpdate() {
      if (input.updateHost === undefined) throw new ApplicationAdmissionRefusedError("application-update-installer-unavailable");
      input.database.withAuthorityTransaction(repositories => {
        const current = snapshotOf(false);
        if (current.update !== "pending" || repositories.runs.admission().state !== "open") throw new ApplicationAdmissionRefusedError("application-update-work-active");
        repositories.runs.holdAdmission({ commandId: randomUUID(), runtimeGeneration: current.runtimeGeneration, reason: "update" });
      });
      try { await input.updateHost.install(); }
      catch (error) { throw new ApplicationAdmissionRefusedError("application-update-install-failed", { cause: error }); }
    },
    dispose() { if (scheduled !== undefined) clearTimeout(scheduled); scheduled = undefined; },
  });
}
