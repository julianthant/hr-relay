import assert from "node:assert/strict";
import { it } from "vitest";
import { requiredPreflightChecks } from "../../../src/models/preflight/preflight.js";
import { PREFLIGHT_CHECKS } from "../../../src/models/runtime/runtime-dependencies.js";
import {
  createPreflightAdmission,
  PreflightAdmissionScopeSchema,
  PreflightEvidenceExpiredError,
  PreflightEvidenceMissingError,
} from "../../../src/rules/preflight/preflight-admission.js";
import { manualClock } from "../../../src/rules/time/clock.js";

const SCOPE_CAPACITY = 256;
const FRESHNESS_MS = 100;

function scope(index: number) {
  return PreflightAdmissionScopeSchema.parse({
    configSnapshotId: "00000000-0000-4000-8000-000000000001",
    configFingerprint: "a".repeat(64),
    descriptorFingerprint: index.toString(16).padStart(64, "0"),
    requestedCapabilities: ["dashboard.serve"],
  });
}

function setup(beforeRun: (index: number) => Promise<void>) {
  const clock = manualClock(new Date("2026-12-01T00:00:00Z"));
  const admission = createPreflightAdmission({
    clock,
    freshnessMs: FRESHNESS_MS,
    scheduler: { schedule: () => ({ cancel: () => undefined }) },
    validate: () => undefined,
    runners: selected => requiredPreflightChecks(selected.requestedCapabilities).map(check => {
      const spec = PREFLIGHT_CHECKS.find(candidate => candidate.id === check);
      assert.ok(spec, `registered check ${check}`);
      return {
        check,
        kind: spec.runner,
        async run() {
          await beforeRun(Number.parseInt(selected.descriptorFingerprint, 16));
          return { check, state: "healthy" as const, summary: "Synthetic healthy observation." };
        },
      };
    }),
  });
  const { signal } = new AbortController();
  return { admission, clock, prepare: (index: number) => admission.prepare(scope(index), signal) };
}

it("reuses an expired slot at the freshness boundary and protects fresh and in-flight scopes", async () => {
  const pending = Promise.withResolvers<void>();
  const { admission, clock, prepare } = setup(index => index === 0 ? pending.promise : Promise.resolve());
  const refresh = prepare(0);
  try {
    const expiring = await prepare(1);
    clock.advanceMonotonic(FRESHNESS_MS - 1);
    for (let index = 2; index < SCOPE_CAPACITY; index += 1) await prepare(index);
    const fresh = admission.read(scope(2));

    assert.deepEqual(admission.read(scope(1)), expiring);
    await assert.rejects(prepare(SCOPE_CAPACITY), /Preflight scope capacity reached/);
    clock.advanceMonotonic(1);
    assert.throws(() => admission.read(scope(1)), PreflightEvidenceExpiredError);

    const replacement = await prepare(SCOPE_CAPACITY);
    assert.deepEqual(admission.read(scope(SCOPE_CAPACITY)), replacement);
    assert.throws(() => admission.read(scope(1)), PreflightEvidenceMissingError);
    assert.deepEqual(admission.read(scope(2)), fresh);
    await assert.rejects(prepare(SCOPE_CAPACITY + 1), /Preflight scope capacity reached/);
  } finally {
    pending.resolve();
    await refresh;
  }
  assert.deepEqual(admission.read(scope(0)), await refresh);
});

it("reuses a settled failed refresh's slot while the other reports are still fresh", async () => {
  const { admission, prepare } = setup(async index => {
    if (index === 0) throw new Error("detector failed");
  });
  await assert.rejects(prepare(0), /Preflight detectors could not verify readiness/);
  for (let index = 1; index < SCOPE_CAPACITY; index += 1) await prepare(index);
  const fresh = admission.read(scope(1));

  const replacement = await prepare(SCOPE_CAPACITY);
  assert.deepEqual(admission.read(scope(SCOPE_CAPACITY)), replacement);
  assert.deepEqual(admission.read(scope(1)), fresh);
  await assert.rejects(prepare(SCOPE_CAPACITY + 1), /Preflight scope capacity reached/);
});
