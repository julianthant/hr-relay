import assert from "node:assert/strict";
import { join } from "node:path";
import { afterEach, it, vi } from "vitest";
import type * as WriteSafety from "../../../../../src/backend/app/composition/dashboard/write-safety.js";
import { activeLogWriter } from "../../../../../src/backend/storage/events/log-writer.js";
import { DashboardWorkflowSourceRefusedError } from "../../../../../src/models/config/dashboard-workflow-sources.js";
import { startAdmissionFixture } from "../../../../support/helpers/backend/start-admission-world.js";

const configured = vi.hoisted(() => {
  const sources: Record<string, string> = {}, original: Record<string, string> = {};
  return { sources, original };
});
vi.mock("../../../../../config/dashboard-workflow-sources.json", async importOriginal => {
  const real = await importOriginal<{ default: Record<string, string> }>();
  Object.assign(configured.original, real.default);
  Object.assign(configured.sources, real.default);
  return { default: configured.sources };
});

const wiring = vi.hoisted(() => {
  const composed: { stateRoot: string; waitForLogBatch?: (() => Promise<void>) | undefined }[] = [];
  return { composed };
});
vi.mock("../../../../../src/backend/app/composition/dashboard/write-safety.js", async importOriginal => {
  const real = await importOriginal<typeof WriteSafety>();
  return { ...real, composeWriteSafety: (input: Parameters<typeof real.composeWriteSafety>[0]) => {
    wiring.composed.push(input);
    return real.composeWriteSafety(input);
  } };
});

afterEach(() => {
  for (const id of Object.keys(configured.sources)) Reflect.deleteProperty(configured.sources, id);
  Object.assign(configured.sources, configured.original);
});

for (const value of ["mock", "visible"]) it(`dashboard start refuses a "${value}" workflow source with a named error naming the workflow and the value`, async () => {
  configured.sources.separations = value;
  await assert.rejects(startAdmissionFixture(), (error: unknown) => {
    assert.ok(error instanceof DashboardWorkflowSourceRefusedError);
    assert.equal(error.name, "DashboardWorkflowSourceRefusedError");
    assert.equal(error.workflowId, "separations");
    assert.equal(error.value, value);
    assert.match(error.message, new RegExp(`separations.*"${value}"`, "u"));
    return true;
  });
});

it.each([["separations", "assistant-only"], ["ucpath-check", "served"]])(
  "refuses source %s=%s when it disagrees with Assistant-only admission", async (workflowId, value) => {
    configured.sources[workflowId] = value;
    await assert.rejects(startAdmissionFixture(), { name: "DashboardWorkflowSourceRefusedError", workflowId, value });
  },
);

it("flushes the pending log batch for a Run Detail read instead of waiting out its timer", async () => {
  const fixture = await startAdmissionFixture();
  try {
    const composed = wiring.composed.at(-1);
    assert.ok(composed?.waitForLogBatch);
    const writer = activeLogWriter(join(composed.stateRoot, "state.db"));
    assert.ok(writer);
    const flush = vi.spyOn(writer, "flush");
    const waiting = composed.waitForLogBatch();
    assert.equal(flush.mock.calls.length, 1);
    await waiting;
  } finally {
    await fixture.close();
  }
});
