import { default as assert } from "node:assert/strict";
import { afterAll, it } from "vitest";
import { createPreflightReportService } from "../../../../src/backend/runtime/preflight/report-service.js";
import { PreflightAdmissionRefusal } from "../../../../src/rules/preflight/preflight-admission.js";
import { createPreflightHarness } from "../../../support/fixtures/preflight-seams.js";
import { personLookupDescriptor } from "../../../support/helpers/registered-workflows.js";
import { createRuntimeAdmissionFixture } from "../../../support/helpers/backend/runtime-admission-fixture.js";

const { harness, dispose, close } = createRuntimeAdmissionFixture();
afterAll(close);
const signal = (): AbortSignal => new AbortController().signal;

it("wrong fingerprints and divergent scoped reruns refuse before probes; failed and in-flight replay is stable", async () => {
try {

  const h = await harness(); const dashboard = createPreflightHarness(h.clock, h.identity.configFingerprint).authority;
  const service = createPreflightReportService({ dashboard, runtime: h.preflight, clock: h.clock });
  const command = { commandId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd", requestedAt: h.clock.now().toISOString(), requestedBy: "local-operator", source: "settings-surface", type: "rerun-preflight", target: {
    expectedConfigFingerprint: h.identity.configFingerprint, expectedDescriptorFingerprint: personLookupDescriptor.contractFingerprint, selection: { workflowId: personLookupDescriptor.id } } };
  const wrong = { ...command, target: { ...command.target, expectedDescriptorFingerprint: "f".repeat(64) } };
  const first = await service.execute(wrong, signal()).catch((error: unknown) => error);
  assert.ok(first instanceof PreflightAdmissionRefusal); assert.equal(h.probes.length, 0);
  assert.equal(await service.execute(wrong, signal()).catch((error: unknown) => error), first);
  await assert.rejects(service.execute(command, signal()), /divergent/); assert.equal(h.probes.length, 0);
  const next = { ...command, commandId: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee" };
  const [a, b] = await Promise.all([service.execute(next, signal()), service.execute(next, signal())]); assert.deepEqual(a, b);
  const count = h.probes.length; assert.deepEqual(await service.execute(next, signal()), a); assert.equal(h.probes.length, count);
  h.clock.advanceWall(60_000); h.clock.advanceMonotonic(60_000); assert.equal(service.read(command.target.selection).state, "unavailable");

} finally {
await dispose();
}
});
