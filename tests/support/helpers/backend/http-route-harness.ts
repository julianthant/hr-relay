import { inventoryRowOrder } from "../../fixtures/storage/historical-recent-schema.js";
import { AUTHORITY_DERIVED_TABLES } from "../../../../src/models/config/authority.js";
import type { TimelineAppend } from "../../../../src/models/events/timeline.js";
import { debugRecords, type DebugRecords } from "./http-route-logs.js";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createDiagnosticCaptureService } from "../../../../src/backend/logs/diagnostics/diagnostic-capture.js";
import { type ServerVerifiedArtifactReader } from "../../../../src/backend/storage/artifacts/server-verified-artifact-reader.js";
import type { ArtifactRef } from "../../../../src/models/artifacts/artifacts.js";
import { canonicalJsonStringify } from "../../../../src/rules/validation/canonical-json.js";
import { fixtureDescriptor } from "../../fixtures/descriptor-fixtures.js";
import { RUN_ID, sequentialIdFactory } from "../../fixtures/phase1f-run-fixtures.js";
import { personLookupQueuedRun } from "../phase1f-executor-harness.js";

import { HASH_B, type Harness } from "./http-route-storage.js";
export { HASH_B, type Harness, disposeHttpRouteHarness } from "./http-route-storage.js";
export { harness } from "./http-route-app.js";
export {
  currentSeparationsRun, seedCurrentSeparationsRun, persistCurrentSeparationsEvidence,
  projectCurrentSeparationsRuns, activityPeople, loopbackResponse, foreignOriginCases,
} from "./http-route-requests.js";

export function beforeArtifactReaderOperation(
  reader: ServerVerifiedArtifactReader,
  before: (operation: "verify" | "prepare", ref: ArtifactRef) => void | Promise<void>,
): ServerVerifiedArtifactReader {
  return Object.freeze({
    async verify(ref: ArtifactRef, signal?: AbortSignal) {
      await before("verify", ref);
      await reader.verify(ref, signal);
    },
    async prepare(ref: ArtifactRef, signal?: AbortSignal) {
      await before("prepare", ref);
      return reader.prepare(ref, signal);
    },
  });
}

export function observeArtifactLeaseDisposal(
  reader: ServerVerifiedArtifactReader,
  onDispose: () => void,
): ServerVerifiedArtifactReader {
  return Object.freeze({
    verify: (ref: ArtifactRef, signal?: AbortSignal) => reader.verify(ref, signal),
    async prepare(ref: ArtifactRef, signal?: AbortSignal) {
      const lease = await reader.prepare(ref, signal);
      return Object.freeze({
        ref: lease.ref,
        takeBody: () => lease.takeBody(),
        async dispose() {
          onDispose();
          await lease.dispose();
        },
      });
    },
  });
}

export function writeStoredArtifactEnvelope(
  h: Harness,
  ref: ArtifactRef,
  mutation: "digest" | "oversized" | "truncated" | "identity" | "metadata digest" | "size" | "media type",
): void {
  const payloadBase64 = mutation === "digest" ? "WF0="
    : mutation === "oversized" ? "W10A"
      : mutation === "truncated" ? "Ww=="
        : "W10=";
  writeFileSync(join(h.stateRoot, "artifacts", `${ref.sha256}.artifact`), JSON.stringify({
    ref: {
      ...ref,
      ...(mutation === "identity" ? { id: "00000000-0000-4000-8000-000000000099" } : {}),
      ...(mutation === "metadata digest" ? { sha256: "0".repeat(64) } : {}),
      ...(mutation === "size" ? { bytes: 3 } : {}),
      ...(mutation === "media type" ? { mediaType: "text/plain" } : {}),
    },
    payloadBase64,
  }));
}

export const OPERATOR_JSON_HEADERS = Object.freeze({
  host: "localhost",
  origin: "http://localhost",
  "content-type": "application/json",
});

function optionalFileBytes(path: string): Buffer | undefined {
  return existsSync(path) ? readFileSync(path) : undefined;
}

export function settingsAuthoritySnapshot(h: Harness, commandId: string) {
  const settingsRoot = dirname(h.settingsPath);
  return {
    settingsBytes: optionalFileBytes(h.settingsPath),
    protectedBytes: optionalFileBytes(join(h.stateRoot, "credentials", "protected.json")),
    initializationBytes: optionalFileBytes(join(settingsRoot, "authority.json")),
    lockBytes: optionalFileBytes(join(settingsRoot, "settings.lock")),
    prepareBytes: optionalFileBytes(join(settingsRoot, "prepare.json")),
    rollbackBytes: optionalFileBytes(join(settingsRoot, "rollback.json")),
    current: h.database.authority.settingsCurrent.get(),
    journal: h.database.authority.commands.get(commandId),
    audit: h.database.authority.commandAudits.findByCommand(commandId),
    runtimeGeneration: h.database.authority.runtimeConfig.get()?.generation,
    authorityGeneration: h.database.getMeta().authorityGeneration,
  };
}

export interface HistoryWrites { readonly tables: readonly string[]; readonly writes: number }
const NO_HISTORY_WRITES: HistoryWrites = { tables: [], writes: 0 };

export function faultAuthoritySnapshot(h: Pick<Harness, "database" | "stateRoot"> & Readonly<{ debug?: DebugRecords }>, history: HistoryWrites = NO_HISTORY_WRITES) {
  const raw = new DatabaseSync(join(h.stateRoot, "state.db"), { readOnly: true });
  try {
    const tables = raw.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT IN ('database_states','run_evidence') ORDER BY name").all()
      .filter(row => typeof row.name !== "string" || (!history.tables.includes(row.name) && !AUTHORITY_DERIVED_TABLES.some(table => table === row.name)));
    const rows = tables.map(row => {
      if (typeof row.name !== "string" || !/^[a-z_]+$/u.test(row.name)) throw new Error("fixture table identity invalid");
      return { table: row.name, rows: raw.prepare(`SELECT * FROM ${row.name} ORDER BY ${inventoryRowOrder(row.name)}`).all() };
    });
    return { rows, schema: raw.prepare("SELECT type,name,tbl_name,sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name").all(),
      generation: h.database.getMeta().authorityGeneration,
      timeline: h.database.authority.timelineEvents.page({ limit: 500 }),
      debug: debugRecords(h) };
  } finally { raw.close(); }
}

type TimelinePage = ReturnType<Harness["database"]["authority"]["timelineEvents"]["page"]>;
const isLoopStall = (record: TimelineAppend) => record.payload.kind === "debug" && record.payload.event.category === "boot"
  && record.payload.event.area === "event-loop" && record.payload.event.reason === "event-loop-stall";

export function assertOnlyLoopStallWrites(database: Harness["database"],
  before: Readonly<{ generation: number; timeline: TimelinePage; debug: readonly TimelineAppend[] }>, debugSource?: DebugRecords): number {
  assert.deepEqual(database.authority.timelineEvents.page({ limit: 500 }), before.timeline);
  const debug = debugRecords({ database, ...(debugSource === undefined ? {} : { debug: debugSource }) });
  assert.deepEqual(debug.slice(0, before.debug.length), before.debug);
  const added = debug.slice(before.debug.length);
  assert.ok(added.every(isLoopStall), "the span wrote only loop-stall diagnostics");
  assert.equal(database.getMeta().authorityGeneration, before.generation, "debug rows advance no authority generation");
  return added.length;
}

export const exactHttpFaultLoopDelay = false;

export function assertHttpFaultOnly(h: Pick<Harness, "database" | "stateRoot"> & Readonly<{ debug?: DebugRecords }>, before: ReturnType<typeof faultAuthoritySnapshot>, expected: number,
  history: HistoryWrites = NO_HISTORY_WRITES) {
  const after = faultAuthoritySnapshot(h, history);
  assert.deepEqual(after.schema, before.schema, "HTTP refusal changes no table, index or trigger");
  assert.deepEqual(after.rows, before.rows, "HTTP refusal changes no HR, settings, command, audit or proof owner");
  assert.deepEqual(after.timeline, before.timeline);
  assert.deepEqual(after.debug.slice(0, before.debug.length), before.debug);
  const added = after.debug.slice(before.debug.length), stalls = added.filter(isLoopStall).length;
  assert.equal(added.length - stalls, expected);
  for (const record of added.filter(record => !isLoopStall(record))) {
    assert.equal(record.payload.kind, "debug");
    if (record.payload.kind !== "debug") throw new Error("HTTP refusal wrote non-debug authority");
    assert.equal(record.payload.event.category, "http");
  }
  assert.equal(after.generation, Number(before.generation) + history.writes, "debug rows advance no authority generation");
}

export function rawSettingsPatchFingerprint(patch: unknown): string {
  return createHash("sha256")
    .update("hrauto:settings-patch:v2\0")
    .update(canonicalJsonStringify(patch))
    .digest("hex");
}

export async function captureDiagnosticBundle(h: Harness, runId = RUN_ID) {
  if (h.database.authority.runs.get(runId) === undefined) {
    h.database.authority.runs.enqueue(personLookupQueuedRun({ runId }));
  }
  return createDiagnosticCaptureService({
    authority: h.database.authority,
    artifacts: h.artifacts,
    clock: h.clock,
    ids: sequentialIdFactory("d"),
  }).capture({
    trigger: "operator-request",
    runId,
    requestedBy: "local-operator",
    configFingerprint: HASH_B,
    descriptorFingerprint: fixtureDescriptor.contractFingerprint,
    fields: [],
    attachments: [{
      kind: "console-summary",
      mediaType: "application/json",
      bytes: new TextEncoder().encode("[]"),
      sensitivity: "redacted",
    }],
  });
}

export async function json(response: Response): Promise<Record<string, unknown>> {
  return (await response.json()) as Record<string, unknown>;
}
