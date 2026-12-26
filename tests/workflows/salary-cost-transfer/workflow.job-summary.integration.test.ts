import { afterEach, expect, it, vi } from "vitest";
import { createOperatorProjection, createOperatorRunDetail } from "../../../src/backend/app/composition/dashboard/operator.js";
import { readRunPanel } from "../../../src/backend/runs/queries/run-detail.js";
import { createReceiptService } from "../../../src/backend/runs/trust/receipt-service.js";
import { createTransactionHistory } from "../../../src/backend/storage/sqlite/transaction-history.js";
import { BrowserLoginError } from "../../../src/backend/systems/browser-shared/login-contract.js";
import { UcpathReadJobSummary } from "../../../src/models/systems/ucpath/read-job-summary.js";
import { UCPATH_PUBLIC_ORIGIN } from "../../../src/models/trust/sign-in-registry.js";
import { SCT_INPUT_EXAMPLE } from "../../../src/models/workflows/salary-cost-transfer/input.js";
import { TaskError } from "../../../src/workflow-kit/errors.js";
import { syntheticTransferDescriptor, sctDriver } from "../../support/fixtures/salary-cost-transfer/driver.js";
import { transferExecutorDescriptor, transferStores } from "../../support/fixtures/salary-cost-transfer/executor.js";
import { testRunService } from "../../support/fixtures/run-lifecycle-fixtures.js";
import { boundProfileAdmission } from "../../support/helpers/admission-fixture.js";
import { bindFixtureLogFiles } from "../../support/helpers/storage/captured-logs.js";
import { createReferenceCheckWriteWorld } from "../../support/helpers/backend/reference-check-write-world.js";
import { ManualScheduler, sessionFactoryHarness } from "../../support/helpers/phase1f-executor-harness.js";

const world = createReferenceCheckWriteWorld(transferStores);
afterEach(world.cleanup);

async function servedLogs(h: Awaited<ReturnType<typeof world.fixture>>, runId: string, descriptor = syntheticTransferDescriptor) {
  const { database, clock, path, stateRoot } = h;
  using files = bindFixtureLogFiles(database, { path, stateRoot, admission: boundProfileAdmission(path) }, true);
  const timeline = { ...database.authority.timelineEvents, ...files.reader };
  const reader = testRunService(database, clock);
  const descriptors = { resolve: (id: string) => id === descriptor.id ? descriptor : undefined };
  const projection = createOperatorProjection({ database, timeline, stateRoot, clock, reader, descriptors,
    appVersion: "0.1.0", descriptorSetHash: descriptor.contractFingerprint, ledger: createTransactionHistory(database.authority) });
  projection.ingestFromTimeline();
  const trust = createReceiptService({ database, runReader: reader, descriptors: [descriptor] });
  const deps = createOperatorRunDetail({ database, timeline, stateRoot, projection, runReader: reader, trust, canonical: { database, reader, descriptors } });
  const panel = await readRunPanel(deps, runId, new AbortController().signal);
  expect(panel.logs.runId).toBe(runId);
  expect(panel.sections).toContainEqual(expect.objectContaining({ section: "failure", payload: expect.objectContaining({ state: "available" }) }));
  return { panel, records: files.reader.page({ runId }) };
}

async function preview(...errors: Error[]) {
  const { driver, events } = sctDriver();
  let attempts = 0;
  const readJobSummary: typeof driver.readJobSummary = async input => {
    const error = errors[attempts++];
    if (error !== undefined) throw error;
    return driver.readJobSummary(input);
  };
  const sessions = sessionFactoryHarness({ ucpath: () => ({ ...driver, readJobSummary }) });
  const h = await world.fixture(syntheticTransferDescriptor, sessions);
  const scheduler = new ManualScheduler(h.clock, 2_000);
  const schedule = scheduler.schedule.bind(scheduler);
  using _schedule = vi.spyOn(ManualScheduler.prototype, "schedule").mockImplementation(schedule);
  const run = await h.execute(h.start(SCT_INPUT_EXAMPLE, [], true));
  const id = run.envelope.runId;
  expect(h.database.authority.writeIntents.listByRun(id)).toEqual([]);
  const failures = h.database.authority.failures.listByRun(id);
  expect(JSON.stringify(failures)).not.toContain("PrivateLookupMarker");
  return { attempts, events, failures, lifecycle: run.lifecycle, logs: () => servedLogs(h, id) };
}

function loginFailure() {
  return new BrowserLoginError("ucpath", "verify-landing", "PrivateLookupMarker detail", {
    observedUrl: `${UCPATH_PUBLIC_ORIGIN}/psc/ucphrprd/EMPLOYEE/HRMS/PrivateLookupMarker`, check: "positive-evidence",
    options: { cause: new Error("PrivateLookupMarker inner") },
  });
}

it("retains registered sign-in evidence through a bounded transfer probe refusal", async () => {
  const { driver, events } = sctDriver();
  const probeSalaryCostTransfer = vi.fn(async () => {
    throw new Error("PrivateLookupMarker wrapper", { cause: loginFailure() });
  });
  const sessions = sessionFactoryHarness({ ucpath: () => ({ ...driver, probeSalaryCostTransfer }) });
  const h = await world.fixture(transferExecutorDescriptor, sessions);
  const run = await h.execute(h.start(SCT_INPUT_EXAMPLE, []));
  expect(probeSalaryCostTransfer).toHaveBeenCalledTimes(1);
  expect(events).toEqual(["payroll"]);
  expect(h.database.authority.writeIntents.listByRun(run.envelope.runId)).toEqual([]);
  const failures = h.database.authority.failures.listByRun(run.envelope.runId);
  expect(failures).toMatchObject([{ writeAuthorityReason: { code: "prewrite-probe-exception" },
    debug: { signInRefusal: { system: "ucpath", step: "verify-landing", check: "positive-evidence",
      pageOrigin: UCPATH_PUBLIC_ORIGIN, pagePath: "/psc/ucphrprd/EMPLOYEE/HRMS/" } } }]);
  const logs = await servedLogs(h, run.envelope.runId, transferExecutorDescriptor);
  expect(logs.panel.logs.rows.length).toBeGreaterThan(0);
  expect(JSON.stringify([failures, logs])).not.toContain("PrivateLookupMarker");
});

it("keeps the UCPath sign-in code when transfer Job Summary loses its session", async () => {
  const result = await preview(new Error("PrivateLookupMarker wrapper", { cause: loginFailure() }));
  expect(result.attempts).toBe(1);
  expect(result.failures).toMatchObject([{ nodeId: "job", code: "UCPATH_SIGN_IN_FAILED", transient: false,
    debug: { causes: [], signInRefusal: { system: "ucpath", step: "verify-landing", check: "positive-evidence",
      pageOrigin: UCPATH_PUBLIC_ORIGIN, pagePath: "/psc/ucphrprd/EMPLOYEE/HRMS/" } } }]);
  expect(result.events).toEqual([]);
});

function transientFailure() {
  return new TaskError(UcpathReadJobSummary.id, "unexpected-page-state", "PrivateLookupMarker task", {
    transient: true, cause: new Error("PrivateLookupMarker cause"),
  });
}

it("stores only fixed Job Summary text after the transient retry fails", async () => {
  const result = await preview(transientFailure(), transientFailure());
  expect(result.attempts).toBe(2);
  expect(result.lifecycle).toMatchObject({ state: "terminal", outcome: "failed" });
  expect(result.failures).toMatchObject([{ nodeId: "job", code: "UNEXPECTED_PAGE_STATE", transient: true,
    summary: expect.stringContaining("Job Summary lookup failed."), debug: { causes: [] } }]);
  expect(result.events).toEqual([]);
});

it("keeps the screenshot code without storing the Job Summary wrapper", async () => {
  const capture = new TaskError(UcpathReadJobSummary.id, "BROWSER_SCREENSHOT_CAPTURE_FAILED", "PrivateLookupMarker capture");
  const result = await preview(new Error("PrivateLookupMarker wrapper", { cause: capture }));
  expect(result.attempts).toBe(1);
  expect(result.failures).toMatchObject([{ nodeId: "job", code: "BROWSER_SCREENSHOT_CAPTURE_FAILED", debug: { causes: [] } }]);
  expect(result.events).toEqual([]);
});

it("retries a transient Job Summary failure once before selecting payroll", async () => {
  const result = await preview(transientFailure());
  expect(result.attempts).toBe(2);
  expect(result.lifecycle).toMatchObject({ state: "terminal", outcome: "done" });
  expect(result.failures).toEqual([]);
  expect(result.events).toEqual(["payroll"]);
});

it("discards an unregistered nested Job Summary code from diagnostics and served logs", async () => {
  const nested = new TaskError(UcpathReadJobSummary.id, "PRIVATE_LOOKUP_MARKER", "PrivateLookupMarker detail");
  const result = await preview(new Error("PrivateLookupMarker wrapper", { cause: nested }));
  expect(result.attempts).toBe(1);
  expect(result.failures).toMatchObject([{ nodeId: "job", code: "UNEXPECTED_PAGE_STATE",
    summary: expect.stringContaining("Job Summary lookup failed."),
    debug: { stack: expect.stringContaining("Job Summary lookup failed."), causes: [] } }]);
  const logs = await result.logs();
  expect(logs.records.length).toBeGreaterThan(0);
  expect(JSON.stringify([result.failures, logs])).not.toMatch(/PRIVATE_LOOKUP_MARKER|PrivateLookupMarker/u);
  expect(result.events).toEqual([]);
});

it("stops after one Job Summary read when an ordinary error wraps a transient task failure", async () => {
  const result = await preview(new Error("PrivateLookupMarker wrapper", { cause: transientFailure() }));
  expect(result.attempts).toBe(1);
  expect(result.lifecycle).toMatchObject({ state: "terminal", outcome: "failed" });
  expect(result.failures).toMatchObject([{ code: "UNEXPECTED_PAGE_STATE", transient: false, debug: { causes: [] } }]);
  expect(result.events).toEqual([]);
});

it.each([
  { kind: "foreign", earlierWriteIntentId: "eeeeeeee-0001-4000-8000-000000000001", code: "unexpected-page-state" },
  { kind: "malformed", earlierWriteIntentId: "PrivateLookupMarker intent", code: "PRIVATE_LOOKUP_MARKER" },
])("discards a $kind driver intent when recording a Job Summary failure", async ({ earlierWriteIntentId, code }) => {
  const error = new TaskError(UcpathReadJobSummary.id, code, "PrivateLookupMarker detail", { earlierWriteIntentId });
  const result = await preview(error);
  expect(result.attempts).toBe(1);
  expect(result.lifecycle).toMatchObject({ state: "terminal", outcome: "failed" });
  expect(result.failures).toMatchObject([{ nodeId: "job", code: "UNEXPECTED_PAGE_STATE", transient: false }]);
  expect(result.failures[0]).not.toHaveProperty("earlierWriteIntentId");
  const evidence = JSON.stringify([result.failures, await result.logs()]);
  expect(evidence).not.toContain(earlierWriteIntentId);
  expect(evidence).not.toMatch(/PRIVATE_LOOKUP_MARKER|PrivateLookupMarker/u);
  expect(result.events).toEqual([]);
});

it("records a fixed Job Summary failure for a cyclic driver cause", async () => {
  const error = new Error("PrivateLookupMarker cycle");
  error.cause = error;
  const result = await preview(error);
  expect(result.attempts).toBe(1);
  expect(result.failures).toMatchObject([{ code: "UNEXPECTED_PAGE_STATE", transient: false,
    summary: expect.stringContaining("Job Summary lookup failed."), debug: { causes: [] } }]);
  expect(result.events).toEqual([]);
});
