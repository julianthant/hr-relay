import { afterEach, expect, it } from "vitest";
import { BrowserLoginError } from "../../../src/backend/systems/browser-shared/login-contract.js";
import { UcpathReadJobSummary } from "../../../src/models/systems/ucpath/read-job-summary.js";
import { SCT_INPUT_EXAMPLE } from "../../../src/models/workflows/salary-cost-transfer/input.js";
import { TaskError } from "../../../src/workflow-kit/errors.js";
import { syntheticTransferDescriptor, sctDriver } from "../../support/fixtures/salary-cost-transfer/driver.js";
import { createReferenceCheckWriteWorld } from "../../support/helpers/backend/reference-check-write-world.js";
import { sessionFactoryHarness } from "../../support/helpers/phase1f-executor-harness.js";

const world = createReferenceCheckWriteWorld(2_000);
afterEach(world.cleanup);

async function preview(firstFailure: Error) {
  const { driver, events } = sctDriver();
  let attempts = 0;
  const readJobSummary: typeof driver.readJobSummary = async input => {
    attempts += 1;
    if (attempts === 1) throw firstFailure;
    return driver.readJobSummary(input);
  };
  const sessions = sessionFactoryHarness({ ucpath: () => ({ ...driver, readJobSummary }) });
  const h = await world.fixture(syntheticTransferDescriptor, sessions);
  const run = await h.execute(h.start(SCT_INPUT_EXAMPLE, [], true));
  const id = run.envelope.runId;
  expect(h.database.authority.writeIntents.listByRun(id)).toEqual([]);
  return { attempts, events, failures: h.database.authority.failures.listByRun(id), lifecycle: run.lifecycle };
}

it("keeps the UCPath sign-in code when transfer Job Summary loses its session", async () => {
  const login = new BrowserLoginError("ucpath", "verify-landing", "Session expired", { observedUrl: "https://example.invalid/" });
  const result = await preview(new Error("Job Summary unavailable", { cause: login }));
  expect(result.attempts).toBe(1);
  expect(result.failures).toMatchObject([{ nodeId: "job", code: "UCPATH_SIGN_IN_FAILED" }]);
  expect(result.events).toEqual([]);
});

it("retries a transient Job Summary failure once before selecting payroll", async () => {
  const result = await preview(new TaskError(UcpathReadJobSummary.id, "unexpected-page-state", "Try again", { transient: true }));
  expect(result.attempts).toBe(2);
  expect(result.lifecycle).toMatchObject({ state: "terminal", outcome: "done" });
  expect(result.failures).toEqual([]);
  expect(result.events).toEqual(["payroll"]);
});
