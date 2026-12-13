import { captureSelectedProfileStorage } from "../../profiles/profile-runtime.js";
import { createCredentialStore } from "../../storage/configuration/credential-store.js";
import { hasUnprovedSourceClosure, retainAuthoritySourceClosure, retainUnprovedSourceOwners } from "../../storage/source-closure.js";
import type { z } from "zod";
import { TimelinePageRequestSchema, type TimelineCheckpointReferenceSchema } from "../../../models/events/timeline.js";
import type { RuntimeIsolation } from "../../../models/config/define-runtime-isolation.js";
import { READABLE_WORKFLOW_MODULES } from "../registries/workflow-registry.js";
import { STEP_PROOF_DESCRIPTORS } from "../registries/step-proof-modules.js";
import { systemClock, type Clock } from "../../../rules/time/clock.js";
import { descriptorRuntimeNodes } from "../../../workflow-kit/workflow.js";
import { RunIdSchema, TraceIdSchema } from "../../../rules/identity/ids.js";
import { AuthorityDatabase } from "../../storage/sqlite/authority-database.js";
import { openDashboardLogReader } from "../../storage/sqlite/profile-local-databases.js";
import { readDashboardLogPage } from "../../storage/events/timeline-reader.js";
import { type RuntimeAdmission } from "../../storage/admission/admission.js";
import { requireRuntimeAdmission } from "../../storage/admission/admission-identity.js";
import { createTrustRunReader } from "../../runs/trust/canonical-reader.js";
import { requireTrustRun, listLiveTrustRuns, assertTrustEvidenceIdentity } from "../../runs/trust/run-reader.js";
import { createReceiptService } from "../../runs/trust/receipt-service.js";
import { isOrdinaryPersonLookupCanary } from "../../../models/config/test-data.js";
import { TargetNotFoundError } from "../../runs/commands/refusals.js";
import { validateRerunSourcePlan } from "../../runs/start/rerun-source.js";
import { buildExplainRunView, renderExplainRun, type ExplainRunEvidence } from "../../runs/explain/explain-run.js";

import { explainDiagnostics } from "./explain-diagnostics.js";

export { parseDiagnosticArgs } from "./explain-diagnostics.js";

export interface ExplainComposeInput {
  readonly admission?: RuntimeAdmission;
  readonly isolation: RuntimeIsolation;
  readonly args: readonly string[];
  readonly repoRoot?: string;
  readonly clock?: Clock;
}

const EXPLAIN_DESCRIPTORS = Object.freeze([
  ...READABLE_WORKFLOW_MODULES.map(module => module.descriptor),
  ...STEP_PROOF_DESCRIPTORS,
]);

const SUBJECT_HELP = "usage: cli explain run <traceId|runId> [--json] [--bundle <dir>]";

export function composeExplainRuntime(input: ExplainComposeInput): string {
  const admission = requireRuntimeAdmission(input.admission);
  const [subject, identity, ...flags] = input.args;
  if (subject === "diagnostics") return explainDiagnostics(admission, input.args.slice(1));
  if (subject !== "run") {
    throw new Error(
      `explain supports only the "run" subject today (ref operator-trust §2.5 also names "failure <fingerprint>", `
      + `which lands with the knowledge/fix slice); received "${subject ?? "(nothing)"}". ${SUBJECT_HELP}`,
    );
  }
  if (identity === undefined) throw new Error(SUBJECT_HELP);

  const bundleIndex = flags.indexOf("--bundle");
  if (bundleIndex !== -1) {
    throw new Error(
      "--bundle needs the ref operator-trust §2.2 diagnostic capture slice, which is not wired; refusing to "
      + "export a diagnostic package that would be missing the evidence its manifest claims",
    );
  }
  const json = flags.includes("--json");
  for (const flag of flags) {
    if (flag !== "--json") throw new Error(`unknown explain flag "${flag}". ${SUBJECT_HELP}`);
  }

  const clock = input.clock ?? systemClock;
  return readRun(admission, identity, json, clock);
}

function readRun(admission: RuntimeAdmission, identity: string, json: boolean, clock: Clock) {
  const selected = captureSelectedProfileStorage(admission);
  const person = admission.profiles.admitProfile(selected.profileId);
  let database: AuthorityDatabase | undefined;
  const close = (primary?: { error: unknown }): void => {
    try { database?.close(); }
    catch (error) {
      const failure = retainAuthoritySourceClosure(primary === undefined ? [error] : [primary.error, error], { database, admission: person });
      admission.retainSourceClosure(failure); person.retainSourceClosure(failure);
      throw failure;
    }
    person.release();
  };
  let output: string;
  try {
    selected.assertCurrent();
    person.assertProfileRuntime();
    const credentials = createCredentialStore({ admission: person, stateRoot: person.stateRoot });
    database = AuthorityDatabase.open(person,
      { path: selected.authorityPath, busyTimeoutMs: 5000, migrationOwner: "rebuild-explain" }, clock,
      undefined, undefined, undefined, credentials);
    selected.assertCurrent();
    const view = explainRunFrom(database, identity, runId => {
      const reader = openDashboardLogReader(person.stateRoot, person.profileBinding, 250);
      try { return readDashboardLogPage(reader, TimelinePageRequestSchema.parse({ runId, limit: 500 }), 1); }
      finally { reader.close(); }
    });
    selected.assertCurrent();
    output = json ? JSON.stringify(view, null, 2) : renderExplainRun(view);
  } catch (error) {
    if (hasUnprovedSourceClosure(error)) {
      admission.retainSourceClosure(error); person.retainSourceClosure(error);
      retainUnprovedSourceOwners(error, { database, admission: person });
    }
    else close({ error });
    throw error;
  }
  close();
  return output;
}

type ReadExplainDebug = (runId: string) => ReturnType<typeof readDashboardLogPage>;

export function explainRunFrom(database: AuthorityDatabase, identity: string, debug?: ReadExplainDebug): ReturnType<typeof buildExplainRunView> {
  return database.withAuthorityTransaction(() => explainRunSnapshot(database, identity, debug));
}

export function explainReleaseLookupFrom(database: AuthorityDatabase, runId: string): ReturnType<typeof buildExplainRunView> {
  return database.withAuthorityReadSnapshot(() => explainRunSnapshot(database, runId, undefined, true));
}

function identifyRun(database: AuthorityDatabase, identity: string, releaseLookup: boolean) {
  const { authority } = database;
  const asRun = RunIdSchema.safeParse(identity);
  const asTrace = TraceIdSchema.safeParse(identity);
  if (!asRun.success && !asTrace.success) {
    throw new Error(
      `"${identity}" is neither a run id (UUID) nor a trace id (<code>-<HHMMSS>-<runId4>); `
      + "refusing to guess which one was meant",
    );
  }
  const runReader = createTrustRunReader(database);
  const matches = asRun.success ? [] : listLiveTrustRuns(runReader).filter(run => run.envelope.traceId === identity);
  if (!asRun.success && matches.length !== 1) throw new Error(`no unique live run matches "${identity}" in this authority database; archived runs use Archive`);
  const runId = asRun.success ? asRun.data : matches[0]?.envelope.runId;
  if (runId === undefined) throw new Error(`no run matches "${identity}" in this authority database`);
  const run = requireTrustRun(runReader, runId);
  if (releaseLookup) {
    const plan = validateRerunSourcePlan(authority, run);
    if (plan === undefined || !isOrdinaryPersonLookupCanary(plan) || run.envelope.dryRun) {
      throw new TargetNotFoundError("No release Person Lookup evidence exists for this run.");
    }
  }

  const descriptor = EXPLAIN_DESCRIPTORS.find((entry) => entry.id === run.envelope.workflow);
  if (descriptor === undefined) {
    throw new Error(
      `run ${run.envelope.runId} is workflow ${run.envelope.workflow}, which this build does not register`,
    );
  }

  return { run, runId, runReader, descriptor };
}

function replayedReferences(authority: AuthorityDatabase["authority"], run: ExplainRunEvidence["run"]) {
  const runId = run.envelope.runId;
  return authority.timelineEvents.withReadSnapshot(() => {
    const references: z.infer<typeof TimelineCheckpointReferenceSchema>[] = [];
    const through = authority.timelineEvents.highWaterMark();
    let after = 0;
    while (after < through) {
      const page = authority.timelineEvents.page({ runId, workflow: run.envelope.workflow, after, through, limit: 1000 });
      for (const record of page) {
        if (record.payload.kind === "checkpoint-replayed") references.push(record.payload.checkpoint);
      }
      const last = page.at(-1);
      if (last === undefined) break;
      after = last.cursor;
    }
    return references;
  });
}

function runEvidence(database: AuthorityDatabase, { run, runId, runReader }: Omit<ReturnType<typeof identifyRun>, "descriptor">, releaseLookup: boolean) {
  const { authority } = database;
  const failure = run.lifecycle.state === "terminal" && run.lifecycle.failureId !== undefined
    ? authority.failures.get(run.lifecycle.failureId)
    : undefined;
  if (failure !== undefined) assertTrustEvidenceIdentity(run, failure, "Explain failure");
  const result = authority.runResults.get(run.envelope.runId);
  if (result !== undefined && result.runId !== run.envelope.runId) throw new Error("TRUST_EVIDENCE_IDENTITY_MISMATCH: Explain result");
  const settled = run.lifecycle.state === "terminal" && run.lifecycle.outcome !== "interrupted";
  const receipt = settled
    ? releaseLookup ? authority.evidenceReceipts.findByRun(runId)
      : createReceiptService({ database, descriptors: EXPLAIN_DESCRIPTORS, runReader }).ensureReceipt(runId)
    : undefined;

  return { failure, result, receipt };
}

function explainRunSnapshot(database: AuthorityDatabase, identity: string, debug: ReadExplainDebug | undefined, releaseLookup = false): ReturnType<typeof buildExplainRunView> {
  const { authority } = database;
  const { run, runId, runReader, descriptor } = identifyRun(database, identity, releaseLookup);
  const { failure, result, receipt } = runEvidence(database, { run, runId, runReader }, releaseLookup);
  const replayedCheckpoints = replayedReferences(authority, run);
  const evidence: ExplainRunEvidence = {
    run,
    checkpoints: authority.runCheckpoints.listByItem(run.envelope.workflow, run.envelope.itemId),
    replayedCheckpoints,
    writes: authority.writeIntents.listByRun(run.envelope.runId),
    ...(releaseLookup ? { writeSafetyCounts: authority.writeIntents.countDryRunEvidenceByRun(runId) } : {}),
    ...(failure === undefined
      ? {}
      : { failure, sameFingerprintSeen: authority.failures.countByFingerprint(failure.fingerprint) }),
    ...(receipt === undefined ? {} : { receipt }),
    nodeIds: descriptorRuntimeNodes(descriptor).map((node) => String(node.id)),
    dependencies: (result?.dependencies ?? []).map((dependency) => ({
      nodeId: String(dependency.nodeId),
      state: dependency.state === "not-run" ? dependency.reason : "resolved",
    })),
    ...(debug === undefined ? {} : { debugEvents: debug(runId) }),
  };
  return buildExplainRunView(evidence, id => authority.runs.get(id));
}
