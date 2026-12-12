import assert from "node:assert/strict";
import { it } from "vitest";
import {
  resolveWorkflowDryRunCanary,
  TEST_TARGET_REGISTRY,
  TestTargetRegistryDefectError,
} from "../../../../src/backend/app/registries/test-target-registry.js";

it("checks both I-9 inputs before reading and stops if the packet disappears", () => {
  const label = "i9-check-canary";
  const target = TEST_TARGET_REGISTRY.targets.find((entry) => entry.label === label);
  assert.ok(target);
  const calls: string[] = [];
  assert.throws(
    () => resolveWorkflowDryRunCanary({
      schemaVersion: 2,
      targets: [{ ...target, availability: { ...target.availability, state: "available" } }],
    }, label, "i9-check-start", {
      has(name) {
        calls.push(`has ${name}`);
        return true;
      },
      read(name) {
        calls.push(`read ${name}`);
        return undefined;
      },
    }),
    (error: unknown) => error instanceof TestTargetRegistryDefectError
      && error.message.endsWith("Start input i9CheckCanaryPdf disappeared after its presence check"),
  );
  assert.deepEqual(calls, ["has i9CheckCanaryPdf", "has i9CheckCanaryActionHistory", "read i9CheckCanaryPdf"]);
});
