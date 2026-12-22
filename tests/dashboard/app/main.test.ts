import assert from "node:assert/strict";
import { afterEach, it, vi } from "vitest";

const { evaluated, pendingYields, stage } = vi.hoisted(() => {
  const evaluated: string[] = [];
  return {
    evaluated,
    pendingYields: [] as (() => void)[],
    stage: (name: string, exportName?: string) => () => {
      evaluated.push(name);
      return exportName === undefined ? {} : { [exportName]: name };
    },
  };
});
vi.mock("../../../src/models/processing/workbooks/reference-ids.js", stage("reference-ids", "referenceComparisonForGate"));
vi.mock("../../../src/models/processing/workbooks/reference-fields.js", stage("reference-fields", "CompareReferenceFields"));
vi.mock("../../../src/models/trust/evidence-classification.js", stage("workflow-registry", "EvidenceFieldClassificationSchema"));
vi.mock("../../../src/models/trust/evidence-field.js", stage("evidence-field", "EvidenceFieldClassificationSchema"));
vi.mock("../../../src/models/dashboard/run-detail.js", stage("run-detail", "sectionsForPanelKind"));
vi.mock("../../../src/dashboard/client/index.js", stage("client", "createDashboardClient"));
vi.mock("../../../src/dashboard/app/dashboard-app.js", stage("dashboard-app", "DashboardApp"));
vi.mock("../../../src/dashboard/app/boot.js", stage("boot"));

class HeldMessageChannel {
  readonly port1: { onmessage: (() => void) | null; close: () => void } = { onmessage: null, close: () => undefined };
  readonly port2 = { postMessage: () => { pendingYields.push(() => this.port1.onmessage?.()); } };
}

afterEach(() => { vi.unstubAllGlobals(); evaluated.length = 0; pendingYields.length = 0; });

it("evaluates the dashboard graph one stage per task and boots last", async () => {
  vi.stubGlobal("MessageChannel", HeldMessageChannel);
  let loaded = false;
  const entry = import("../../../src/dashboard/app/main.js").then(() => { loaded = true; });
  const order = ["reference-ids", "evidence-field", "run-detail", "client", "dashboard-app", "boot"];
  for (const [index, name] of order.entries()) {
    await vi.waitFor(() => assert.equal(pendingYields.length, 1));
    assert.deepEqual(evaluated, order.slice(0, index + 1), `task ${String(index + 1)} evaluates only ${name}`);
    assert.equal(loaded, false);
    const release = pendingYields.shift();
    assert.ok(release);
    release();
  }
  await entry;
  assert.equal(loaded, true);
  assert.deepEqual(evaluated, order);
});
