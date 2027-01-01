import type { RuntimeAdmission } from "../../src/backend/storage/admission/admission.js";
import { z } from "zod";
import { runBench } from "./bench-result.js";
import { benchDatabase } from "./bench-sqlite.js";
import { setTimeout as delay } from "node:timers/promises";
import { createApplicationLifecycle } from "../../src/backend/runs/lifecycle/application-lifecycle.js";
import { systemClock } from "../../src/rules/time/clock.js";
import type { AuthorityDatabase } from "../../src/backend/storage/sqlite/authority-database.js";
import type { ReadModel } from "../../src/backend/storage/sqlite/read-model/read-model.js";
import type { DashboardReadLanes } from "../../src/backend/storage/sqlite/dashboard-read-host.js";
import { readKeylessRows } from "../../src/backend/storage/sqlite/read-model/model-entities.js";
import { initializeKeylessWorkload, writeKeylessWorkload } from "./read-lanes-keyless-workload.js";

const KEYLESS_MODEL_TABLES = ["notifications", "notification_states", "worker_pools", "worker_slots", "auth_leases"] as const;

function keylessInvalidations(database: AuthorityDatabase, after: number) {
  return database.withAuthorityReadSnapshot(() => {
    const targets = KEYLESS_MODEL_TABLES.map(table => ({ table, rowsReadPerRefresh: readKeylessRows(database, table).length,
      changedEntries: 0, invalidatedPages: 0, changedRowsAcrossPages: 0 }));
    let entries = 0, cursor = after, pages = 0;
    for (let page = database.changes.readChangePage(cursor); page.length > 0; page = database.changes.readChangePage(cursor)) {
      for (const target of targets) {
        const hits = page.filter(entry => entry.table === target.table);
        if (hits.length === 0) continue;
        target.changedEntries += hits.length;
        target.invalidatedPages += 1;
        target.changedRowsAcrossPages += new Set(hits.map(entry => JSON.stringify(entry.rowKey))).size;
      }
      entries += page.length;
      pages += 1;
      cursor = page.at(-1)?.seq ?? cursor;
    }
    return { entries, pages, through: cursor, targets };
  });
}

const targetSchema = z.strictObject({ table: z.enum(KEYLESS_MODEL_TABLES), rowsReadPerRefresh: z.int(), changedEntries: z.int(),
  invalidatedPages: z.int(), changedRowsAcrossPages: z.int() });
const countsSchema = z.strictObject({ entries: z.int(), pages: z.int(), through: z.int(), targets: z.array(targetSchema).length(KEYLESS_MODEL_TABLES.length) });
const lifecycleUpdateSchema = z.strictObject({ committed: z.int(), published: z.int(), peakMs: z.number().nonnegative(),
  stalls: z.array(z.strictObject({ atMs: z.number(), delayMs: z.number() })) });

export async function measureKeylessInvalidations(database: AuthorityDatabase, model: ReadModel, admission: RuntimeAdmission) {
  const seed = keylessInvalidations(database, 0);
  const workload = initializeKeylessWorkload(database);
  const after = database.changes.capturedChangeKey().changeLogSeq;
  const signal = AbortSignal.timeout(120_000);
  await model.whenAt(after, signal);
  const lifecycle = createApplicationLifecycle({ database, model, requestQuit() { throw new Error("unexpected-quit"); },
    onFailure: error => { throw error; }, updateHost: { pending: () => true, async install() { throw new Error("unexpected-install"); } } });
  let lifecycleUpdate;
  const probe = startModelStallSeries();
  try {
    await writeKeylessWorkload(admission, workload);
    const committed = database.changes.capturedChangeKey().changeLogSeq;
    const snapshot = await lifecycle.snapshot(signal);
    const published = model.body("lifecycle")?.seq;
    if (committed <= after || published !== committed || snapshot.update !== "deferred") throw new Error("read-lanes-lifecycle-update-unproved");
    await delay(5, undefined, { signal });
    lifecycleUpdate = { committed, published, ...probe.result() };
  } finally {
    probe.stop();
    lifecycle.dispose();
  }
  const changed = keylessInvalidations(database, after);
  await model.whenAt(changed.through, signal);
  return runBench("model counts", { seed: countsSchema, changed: countsSchema, modelSequence: z.int(), lifecycleUpdate: lifecycleUpdateSchema },
    { seed, changed, modelSequence: model.position().seq, lifecycleUpdate });
}

export function startModelStallSeries() {
  const stalls: { atMs: number; delayMs: number }[] = [];
  const zero = systemClock.monotonicMs();
  let previous = zero, peakMs = 0;
  const step = 2;
  const timer = setInterval(() => {
    const now = systemClock.monotonicMs();
    const delayMs = now - previous - step;
    previous = now;
    peakMs = Math.max(peakMs, delayMs);
    if (delayMs > 20) stalls.push({ atMs: now - zero, delayMs });
  }, step);
  return { stop() { clearInterval(timer); }, result() { return { peakMs, stalls }; } };
}

function moveSchemaCookie(path: string) {
  using peer = benchDatabase(path, { timeout: 5_000, defensive: false });
  const cookie = peer.prepare("PRAGMA schema_version").get()?.schema_version;
  if (typeof cookie !== "number") throw new Error("read-lanes-model-schema-cookie-unavailable");
  peer.exec(`PRAGMA schema_version=${String(cookie + 1)}`);
  if (peer.prepare("PRAGMA schema_version").get()?.schema_version !== cookie + 1) throw new Error("read-lanes-model-schema-cookie-unchanged");
}

export async function measureModelRebuild(lanes: DashboardReadLanes, path: string) {
  const { model } = lanes;
  if (model === undefined) throw new Error("read-lanes-model-missing");
  const baseline = model.position(), started = systemClock.monotonicMs();
  const probe = startModelStallSeries(), signal = AbortSignal.timeout(120_000);
  try {
    moveSchemaCookie(path);
    lanes.refreshModel?.();
    while (model.position().generation === baseline.generation) {
      await delay(5, undefined, { signal });
      if (model.position().state === "degraded") throw new Error("read-lanes-model-rebuild-degraded");
    }
    await model.whenAt(baseline.seq, signal);
    if (model.position().state !== "live") throw new Error("read-lanes-model-rebuild-unproved");
    const rebuildMs = systemClock.monotonicMs() - started;
    await delay(5, undefined, { signal });
    return { rebuildMs, rssAfterRebuildBytes: process.memoryUsage.rss(), ...probe.result() };
  } finally { probe.stop(); }
}
