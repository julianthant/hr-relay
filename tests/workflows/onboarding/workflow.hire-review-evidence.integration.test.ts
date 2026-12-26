import assert from "node:assert/strict";
import { ZodError } from "zod";
import { afterAll, afterEach, it } from "vitest";
import { UCPATH_HIRE_PROOF_EXAMPLE } from "../../../src/models/ui/ucpath-hire.js";
import { createOnboardingRunWorld } from "../../support/helpers/backend/onboarding-run-world.js";

const world = createOnboardingRunWorld();
afterAll(world.close);
afterEach(world.cleanup);

it("refuses a plain gate answer claiming an unseen transaction on an empty review", async () => {
  const h = await world.executionFixture(false, { match: "unique", dryRun: true });
  const root = h.start();
  await h.rawExecution.execute(root, new AbortController().signal);
  const result = h.approve(root, { decision: "new-hire", ruledOut: [], transactionIds: ["T009000009"] });
  assert.ok(result.state === "rejected" && result.code === "invalid-state");
  assert.equal(h.approve(root, { decision: "new-hire", ruledOut: [] }).state, "applied");
});

it("requires the exact transaction IDs from the stored hire review after the search changes", async () => {
  const { kind: _kind, source: _source, ...row } = UCPATH_HIRE_PROOF_EXAMPLE;
  const first = row.transactionId;
  const second = "T009000002";
  const h = await world.executionFixture(false, { match: "unique", dryRun: true, hire: { rows: [
    { ...row, positionNumber: "87654321" }, { ...row, positionNumber: "87654322", transactionId: second },
  ] } });
  const root = h.start();
  await h.rawExecution.execute(root, new AbortController().signal);
  h.hire.rows.length = 0;
  const answer = { decision: "new-hire" as const, ruledOut: [] };
  assert.throws(() => h.approve(root, { ...answer, transactionIds: undefined }), ZodError);
  for (const fields of [{}, { transactionIds: [first] }, { transactionIds: [first, first] },
    { transactionIds: [second, first] }, { transactionIds: [first, second, "T009000009"] }]) {
    const result = h.approve(root, { ...answer, ...fields });
    assert.ok(result.state === "rejected" && result.code === "invalid-state");
  }
  assert.equal(h.approve(root, { decision: "new-hire", ruledOut: [], transactionIds: [first, second] }).state, "applied");
});
