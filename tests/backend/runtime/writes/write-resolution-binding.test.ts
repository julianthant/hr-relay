import { expect, it } from "vitest";
import { requireParkedWriteCheckTarget } from "../../../../src/backend/runtime/writes/write-resolution-binding.js";
import { requireParkedWriteCheckTarget as recoveryCheckTarget } from "../../../../src/backend/runtime/writes/write-recovery.js";

type Input = Parameters<typeof requireParkedWriteCheckTarget>;

const target = {
  runId: "run", runVersion: 4, runAttempt: 1, workflowId: "separations", itemId: "item", traceId: "trace", nodeId: "submit",
  writeIntentId: "intent", intentVersion: 2, intentGeneration: 1, writeAttemptId: "attempt", bindingProofDigest: "proof", occurrenceKeyDigest: "key",
};

function stored() {
  return {
    run: { version: 4, envelope: { workflow: "separations", itemId: "item", attempt: 1, traceId: "trace" },
      lifecycle: { state: "parked-write", writeIntentId: "intent", intentGeneration: 1 } },
    intent: { status: "parked", version: 2, generation: 1, currentAttemptId: "attempt", runId: "run", runAttempt: 1, workflowId: "separations",
      itemId: "item", bindingProofDigest: "proof", idempotencyKeyDigest: "key", bindingProof: { afterPrepareSpanPath: "trace/submit/prepare" } },
    attempt: { writeIntentId: "intent", generation: 1, runId: "run", runAttempt: 1, bindingProofDigest: "proof", outcome: { state: "parked" } },
  };
}

function check(changed: Partial<typeof target>, rows: Partial<Record<keyof ReturnType<typeof stored>, unknown>> = {}, readable = true) {
  const { run, intent, attempt } = { ...stored(), ...rows };
  const repositories = { runs: { get: () => run }, writeIntents: { get: () => intent }, writeAttempts: { get: () => attempt } };
  const descriptor = readable ? { id: "separations" } : undefined;
  return () => requireParkedWriteCheckTarget(repositories as unknown as Input[0], { ...target, ...changed } as unknown as Input[1],
    descriptor as unknown as Input[2]);
}

it("shares one validator with write recovery", () => {
  expect(recoveryCheckTarget).toBe(requireParkedWriteCheckTarget);
});

it.each(Object.keys(target) as (keyof typeof target)[])("refuses a check whose %s no longer matches the parked write", field => {
  expect(check({ [field]: "changed" })).toThrow("parked-check-authority-changed");
});

it.each([
  ["a missing run", { run: undefined }],
  ["a missing intent", { intent: undefined }],
  ["a settled intent", { intent: { ...stored().intent, status: "committed" } }],
  ["a missing attempt", { attempt: undefined }],
  ["a settled attempt", { attempt: { ...stored().attempt, outcome: { state: "committed" } } }],
  ["a resumed run", { run: { ...stored().run, lifecycle: { state: "running" } } }],
])("refuses %s", (_name, rows) => {
  expect(check({}, rows)).toThrow("parked-check-authority-changed");
});

it("refuses a workflow that can no longer be read", () => {
  expect(check({}, {}, false)).toThrow("parked-check-authority-changed");
});
