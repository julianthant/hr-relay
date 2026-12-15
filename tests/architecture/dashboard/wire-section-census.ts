import { CONFIG_SNAPSHOT } from "../../support/fixtures/phase1c-contract-fixtures.js";
import { createBoundProfileFixture } from "../../support/helpers/admission-fixture.js";
import { sqliteRunReader } from "../../support/helpers/canonical-run-reader.js";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { vi } from "vitest";
import * as servedRunProjection from "../../../src/backend/runs/projections/served-run-projection.js";
import { availableSections,readRunDetail,readRunSection } from "../../../src/backend/runs/queries/run-detail.js";
import { bindRunWorkbookReference } from "../../../src/models/dashboard/workbooks.js";
import { RunDetailSectionResponseSchema } from "../../../src/models/dashboard/run-detail.js";
import { RunLifecycleSchema, RunOutcomeSchema, RunRecordSchema, type RunRecord } from "../../../src/models/run/record.js";
import { deriveDiagnosticContentDigest } from "../../../src/models/trust/diagnostic-capture.js";
import { DiagnosticBundleSchema } from "../../../src/models/trust/diagnostic.js";
import {
makeWorld,
queuedEventOf,
runRecordOf,
uuidOf,
type DashboardWorld,
} from "../../support/helpers/backend/dashboard-harness.js";
import { AuthorityDatabase } from "../../support/helpers/synthetic-storage-admission.js";

const PARK_INTENT_ID = uuidOf(91);
export const PARK_INSTANT = "2026-07-31T17:00:00.000Z";
const CLAIM = {
  workerId: "sweep-worker-1",
  claimedAt: PARK_INSTANT,
  heartbeatAt: PARK_INSTANT,
} as const;

interface LifecycleCase {
  readonly label: string;
  readonly lifecycle: unknown;
  readonly claimGeneration?: number;
}

function lifecycleCases(): readonly LifecycleCase[] {
  const cases: LifecycleCase[] = [
    { label: "queued", lifecycle: { state: "queued" } },
    { label: "claimed", lifecycle: { state: "claimed", ...CLAIM }, claimGeneration: 1 },
    { label: "validating", lifecycle: { state: "validating", ...CLAIM }, claimGeneration: 1 },
    { label: "running", lifecycle: { state: "running", ...CLAIM }, claimGeneration: 1 },
    {
      label: "parked-gate",
      lifecycle: { state: "parked-gate", gateId: "identity-approval", parkedAt: PARK_INSTANT, resumeAt: "probe" },
    },
    {
      label: "parked-write",
      lifecycle: {
        state: "parked-write",
        writeIntentId: PARK_INTENT_ID,
        intentGeneration: 1,
        parkedAt: PARK_INSTANT,
        code: "unknown",
        message: "the recovery probe is indeterminate",
      },
    },
  ];
  for (const outcome of RunOutcomeSchema.options) {
    cases.push({
      label: `terminal:${outcome}`,
      claimGeneration: 1,
      lifecycle: {
        state: "terminal",
        outcome,
        endedAt: PARK_INSTANT,
        ...(outcome === "failed" ? { failureId: uuidOf(92) } : {}),
      },
    });
  }
  return cases;
}

function lifecycleRecord(lifecycleInput: unknown, claimGeneration: number | undefined): RunRecord {
  const lifecycle = RunLifecycleSchema.parse(lifecycleInput);
  return RunRecordSchema.parse({
    ...runRecordOf({ seed: 1, enqueuedAt: PARK_INSTANT, ...(claimGeneration === undefined ? {} : { claimGeneration }) }),
    lifecycle,
    ...(lifecycle.state === "terminal" && (lifecycle.outcome === "done" || lifecycle.outcome === "failed") ? {
      version: 2, claimGeneration: 1, updatedAt: lifecycle.endedAt,
      completion: { schemaVersion: 1, kind: lifecycle.outcome, expectedVersion: 1, claim: { workerId: "worker-1", claimGeneration: 1 }, authorizedAt: lifecycle.endedAt,
        ...(lifecycle.outcome === "done" ? { resultDigest: "a".repeat(64) } : { failureId: lifecycle.failureId }) },
    } : {}),
  });
}

export async function reachableSections(worlds: DashboardWorld[]): Promise<{ readonly reachable: ReadonlySet<string>; readonly statesSwept: ReadonlySet<string> }> {
  const world = await makeWorld();
  worlds.push(world);
  queuedEventOf(world, { seed: 1 });
  const row = world.projection.runFold(uuidOf(1));
  if (row === undefined) throw new Error("the sweep's own fixture produced no span fold");

  const trust = {
    ensureReceipt: () => {
      throw new Error("the sweep never derives a receipt; it only asks what is advertised");
    },
    getFailure: () => undefined,
    countFailuresByFingerprint: () => 1,
  };

  const reachable = new Set<string>();
  const statesSwept = new Set<string>();
  for (const { lifecycle: lifecycleInput, claimGeneration } of lifecycleCases()) {
    const record = lifecycleRecord(lifecycleInput, claimGeneration);
    statesSwept.add(record.lifecycle.state);
    for (const section of availableSections(true, record)) reachable.add(section);
    for (const section of availableSections(true, record, trust)) reachable.add(section);
  }

  const record = runRecordOf({ seed: 1 });
  const ocr = runRecordOf({ seed: 1, workflow: "ocr" });
  for (const section of availableSections(true, ocr, trust, { review: true })) reachable.add(section);
  const reference = bindRunWorkbookReference({ typeId: "roster", libraryId: "roster-workbook", sheetId: "roster-sheet", expectedVersion: 1, keys: [], fields: [] }, {
    libraryId: "roster-workbook", version: 1, worksheets: [{ sheetId: "roster-sheet", name: "Roster" }],
    type: { id: "roster", name: "Roster", keyFieldId: "eid", fields: ["eid"], defaultWorkbookId: null }, rows: [],
  });
  const withWorkbook = RunRecordSchema.parse({ ...record, input: { ...record.input, workbookReferences: [reference] } });
  for (const section of availableSections(true, withWorkbook, trust)) reachable.add(section);

  await collectCaptureSections(world, reachable);
  return { reachable, statesSwept };
}

async function collectCaptureSections(world: DashboardWorld, reachable: Set<string>): Promise<void> {
  const profile = await createBoundProfileFixture();
  const database = AuthorityDatabase.open({ path: profile.path,
    busyTimeoutMs: 1000, migrationOwner: "wire-capture-census" }, { clock: world.clock });
  try {
    database.authority.runtimeConfig.initialize(CONFIG_SNAPSHOT);
    const run = world.authority.getRun(uuidOf(1));
    assert.ok(run);
    database.authority.runs.enqueue(run);
    const bytes = Buffer.from("[]");
    const digest = createHash("sha256").update(bytes).digest("hex");
    const deps = { timeline: database.authority.timelineEvents, runReader: sqliteRunReader(database, world.clock), stateRoot: world.stateRoot, projection: world.projection,
      authority: { ...world.authority, getRun: (id: string) => database.authority.runs.get(id) },
      descriptors: { resolve: () => undefined },
      captures: { authority: database.authority.diagnosticBundles, artifactReader: {
        verify: async (ref: { id: string; bytes: number; sha256: string; mediaType: string }) => {
          assert.deepEqual(ref, { id: uuidOf(931), bytes: 2, sha256: digest, mediaType: "application/json" });
        },
        prepare: async () => { throw new Error("census must not prepare response bytes"); },
      } },
    };
    assert.equal((await readRunDetail(deps, uuidOf(1))).availableSections.includes("captures"), false);
    const content = { runId: uuidOf(1), origin: { kind: "operator-request", requestedBy: "local-operator" },
      capturedAt: PARK_INSTANT, configFingerprint: run.envelope.configFingerprint,
      descriptorFingerprint: run.envelope.contractFingerprint, redaction: { fields: [], warnings: [] },
      attachments: [{ kind: "console-summary", artifactId: uuidOf(931), mediaType: "application/json",
        byteLength: bytes.length, digest, sensitivity: "redacted" }],
    };
    const { capturedAt, ...stored } = content;
    database.authority.diagnosticBundles.insert(DiagnosticBundleSchema.parse({ ...stored,
      bundleId: uuidOf(932), createdAt: capturedAt, contentDigest: deriveDiagnosticContentDigest(content),
      retention: { kind: "ordinary", purgeAfter: "2026-09-02T17:00:00.000Z" },
    }));
    const serve = vi.spyOn(servedRunProjection, "serveRunProjection");
    try {
      const captures = await readRunSection(deps, uuidOf(1), "captures");
      assert.equal(captures.section, "captures");
      assert.equal(serve.mock.calls.length, 1);
      assert.equal(serve.mock.calls[0]?.[0], RunDetailSectionResponseSchema);
      assert.equal(serve.mock.results[0]?.value, captures);
    } finally {
      serve.mockRestore();
    }
    const detail = await readRunDetail(deps, uuidOf(1));
    assert.deepEqual(detail.captures, { state: "available", artifactCount: 1 }, "the async census did not verify its canonical capture");
    for (const section of detail.availableSections) reachable.add(section);
  } finally { database.close(); await profile.close(); }
}
