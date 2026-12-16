import type { DatabaseSync } from "node:sqlite";
import { basename, join } from "node:path";
import { z } from "zod";
import { WORKFLOW_MODULES, workflowQueueCapabilities } from "../../src/backend/app/registries/workflow-registry.js";
import { artifactReferencesIn } from "../../src/backend/storage/sqlite/artifact-references.js";
import { optimizeAuthorityPlanner, readMetaRow } from "../../src/backend/storage/sqlite/authority-connection.js";
import { COPY_HISTORY_SEED_BUILD } from "../../src/backend/storage/sqlite/isolated-history-store.js";
import { runRecordColumns } from "../../src/backend/storage/sqlite/run-record-row.js";
import { createRunSearchIndex } from "../../src/backend/storage/sqlite/run-search-index.js";
import { appendRunStateFact } from "../../src/backend/storage/sqlite/run-state-facts.js";
import { CommandIdSchema, ConfigSnapshotIdSchema, ItemIdSchema, LOCAL_OPERATOR_ACTOR_ID, RunIdSchema } from "../../src/rules/identity/ids.js";
import { deriveStableUuid, deriveTraceId } from "../../src/rules/identity/identifiers.js";
import { capturedInstantClock } from "../../src/rules/time/clock.js";
import { planCopySeed } from "../profiles/seed-copy.js";
import { benchDatabase } from "./bench-sqlite.js";
import type { SeededStoreSize } from "./seeded-store-options.js";
import { insertRow, insertSettlement, publishFailures, settledRun, type SettledRun } from "./seeded-store-settlement.js";

type Row = ReturnType<typeof planCopySeed>["runs"][number];

const NATIVE_STATES = ["paused", "waiting", "succeeded", "failed", "cancelled"] as const;
const FAILED_SHARE = 0.13, CANCELLED_SHARE = 0.17;

export function nativeRunCounts({ mix, runs, pausedRuns }: SeededStoreSize): Readonly<Record<typeof NATIVE_STATES[number], number>> {
  const unpaused = runs - pausedRuns;
  const waiting = mix === "unfinished" ? unpaused : Math.min(1, unpaused);
  const finished = unpaused - waiting;
  const failed = Math.round(finished * FAILED_SHARE), cancelled = Math.round(finished * CANCELLED_SHARE);
  return { paused: pausedRuns, waiting, succeeded: finished - failed - cancelled, failed, cancelled };
}

export function nativeTemplates(now: Date, profileId: string, size: SeededStoreSize, logPush = false): Row[] {
  const { runs } = planCopySeed({ now, existing: [], modules: WORKFLOW_MODULES, capabilities: workflowQueueCapabilities,
    profileId, buildId: COPY_HISTORY_SEED_BUILD });
  const eligible = runs.filter(row => !("live" in row) && artifactReferencesIn(row.run).length === 0);
  const counts = nativeRunCounts(size);
  const templates = NATIVE_STATES.flatMap(state => {
    const pool = eligible.filter(row => row.state === state);
    return Array.from({ length: counts[state] }, (_, index) => {
      const row = pool[index % pool.length];
      if (row === undefined) throw new Error(`seeded-store-native-template-missing: ${state}`);
      return row;
    });
  });
  if (logPush) {
    const target = eligible.find(({ run }) => run.envelope.dryRun && run.lifecycle.state === "terminal" && run.lifecycle.outcome === "interrupted");
    if (target === undefined) throw new Error("speed-profile-log-template-missing");
    templates.push(target);
  }
  return templates;
}

function nativeRun(row: Row, key: string, configSnapshotId: z.infer<typeof ConfigSnapshotIdSchema>): SettledRun {
  const id = (kind: string) => deriveStableUuid("relay-bench-native", `${key}/${kind}`);
  const runId = RunIdSchema.parse(id("run"));
  const { run } = row;
  return settledRun(row, { ...run, envelope: { ...run.envelope, configSnapshotId, runId, itemId: ItemIdSchema.parse(id("item")),
    traceId: deriveTraceId(row.workflow.code, runId, capturedInstantClock(run.envelope.enqueuedAt)) },
    ...(run.pause?.state === "paused" ? { pause: { ...run.pause, commandId: CommandIdSchema.parse(id("pause")) } } : {}) }, id);
}

function rebuildNativeSearch(database: DatabaseSync, now: string): void {
  const { authority_generation: generation } = readMetaRow(database);
  const search = createRunSearchIndex(database);
  search.installTracking();
  search.register(WORKFLOW_MODULES.map(({ descriptor }) => ({
    workflow: descriptor.id, version: descriptor.version, contractFingerprint: descriptor.contractFingerprint,
    subjectProjection: descriptor.subjectProjection ?? null,
  })), now);
  let result = search.rebuild({ restart: true, limit: 500 }, generation, now);
  while (result.state === "building") result = search.rebuild({ limit: 500 }, generation, now);
}

export function insertNativeRuns(statePath: string, size: SeededStoreSize, now: Date, logPush: boolean): void {
  const profileId = basename(join(statePath, ".."));
  const templates = nativeTemplates(now, profileId, size, logPush);
  const database = benchDatabase(statePath);
  try {
    database.exec("PRAGMA busy_timeout=5000; BEGIN IMMEDIATE");
    const snapshot = z.strictObject({ id: ConfigSnapshotIdSchema }).parse(database.prepare("SELECT id FROM settings_snapshots ORDER BY id LIMIT 1").get());
    const native = templates.map((row, index) => nativeRun(row, `${profileId}/${String(index)}`, snapshot.id));
    for (const settled of native) {
      const { run } = settled;
      insertRow(database, "runs", runRecordColumns(run));
      appendRunStateFact(database, run.envelope.runId, { kind: "admitted", actorId: LOCAL_OPERATOR_ACTOR_ID, title: run.displayName ?? null, subtitle: null });
      insertSettlement(database, settled);
    }
    publishFailures(database, native, now.toISOString());
    rebuildNativeSearch(database, now.toISOString());
    database.exec("COMMIT");
    optimizeAuthorityPlanner(database);
  } finally { database.close(); }
}
