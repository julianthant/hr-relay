import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { afterEach, describe, it, vi } from "vitest";
import { createDiagnosticCaptureService } from "../../../../src/backend/logs/diagnostics/diagnostic-capture.js";
import { readFixtureTimeline } from "../../../support/helpers/storage/captured-logs.js";
import { createRunBrowserScreenshotCapture } from "../../../../src/backend/logs/diagnostics/run-diagnostic-capture.js";
import { executeClaimedRun } from "../../../../src/backend/runtime/execution/run-executor.js";
import { runQueuedSpanEvent } from "../../../../src/backend/runs/commands/run-queued-span.js";
import { CreateRunRequestSchema, RunRecordService } from "../../../../src/backend/runs/lifecycle/run-record-service.js";
import { selectRunRuntime } from "../../../../src/backend/runs/settings/run-settings.js";
import { createTimeoutDeadlineScheduler } from "../../../../src/backend/runtime/scheduling/timeout-deadline-scheduler.js";
import { createContentAddressedArtifactWriter } from "../../../../src/backend/storage/artifacts/content-addressed-artifact-writer.js";
import { createNoteTimelineWriter } from "../../../../src/backend/storage/events/note-timeline-writer.js";
import { createTimelineEmitter } from "../../../../src/backend/storage/events/timeline-emitter.js";
import { AuthorityHealthPreflightRunner } from "../../../../src/backend/storage/sqlite/authority-health-runner.js";
import { ucpathDriver } from "../../../../src/backend/systems/ucpath/driver-declaration.js";
import { requiredPreflightChecks } from "../../../../src/models/preflight/preflight.js";
import { PREFLIGHT_CHECKS } from "../../../../src/models/runtime/runtime-dependencies.js";
import { SearchPersonOrg } from "../../../../src/models/systems/ucpath/search-person-org.js";
import { ActorIdSchema } from "../../../../src/rules/identity/ids.js";
import { createPreflightAdmission, PreflightAdmissionScopeSchema } from "../../../../src/rules/preflight/preflight-admission.js";
import { defineTask } from "../../../../src/workflow-kit/task.js";
import type { BrowserScreenshotEvidence } from "../../../../src/workflow-kit/session.js";
import { sequentialIdFactory } from "../../../support/fixtures/phase1f-run-fixtures.js";
import { boundProfileCredentials } from "../../../support/helpers/admission-fixture.js";
import { createRunExecutorTestWorld, registryWithUcpathSearch } from "../../../support/helpers/backend/run-executor-world.js";
import { happySessionHarness, personLookupQueuedRun, type SessionFactoryHarness } from "../../../support/helpers/phase1f-executor-harness.js";

const { executorHarness, enqueueAndClaim, SIGNAL, cleanup } = createRunExecutorTestWorld();
afterEach(cleanup);

type Thrown = "timeout" | "undefined" | "declared" | "nothing";

function thrownTask(thrown: Thrown) {
  return defineTask(ucpathDriver, SearchPersonOrg, {
    sessions: [{ system: "ucpath", access: "read", session: "reuse-worker" }],
    async run({ input, ctx }) {
      const output = await ctx.driver.searchPersonOrg(input);
      if (thrown === "nothing") return output;
      const nonError: unknown = undefined;
      if (thrown === "undefined") throw nonError;
      if (thrown === "declared") ctx.fail("PERSON_LOOKUP_UCPATH_SEARCH_FAILED", "UCPath search stopped");
      throw Object.assign(new Error("Timeout 30000ms exceeded."), { name: "TimeoutError" });
    },
  });
}

type Page = BrowserScreenshotEvidence["state"] | "throws" | "deadline" | "deadline-pending";

type Refusal = Extract<BrowserScreenshotEvidence, { state: "unavailable" }>["reason"];
type HeldCapture = Readonly<{ entered(): void; release: Promise<void> }>;

function sessionsShowing(page: Page, reachDeadline: () => void,
  { refusal = "page-closed", detail, pendingCapture }: Readonly<{ refusal?: Refusal; detail?: string; pendingCapture?: HeldCapture }> = {}): SessionFactoryHarness {
  const base = happySessionHarness();
  return { ...base, factory: { ...base.factory, async open(input) {
    const resource = await base.factory.open(input);
    return { ...resource, async screenshot(): Promise<BrowserScreenshotEvidence> {
      if (page === "deadline") reachDeadline();
      if (page === "deadline-pending") {
        assert.ok(pendingCapture, "the deadline case holds the screenshot in flight");
        pendingCapture.entered();
        reachDeadline();
        await pendingCapture.release;
      }
      if (page === "throws") throw new Error("synthetic screenshot refusal");
      const evidence = { pageVersion: 1, sessionId: resource.sessionId, observedAt: "2026-08-29T08:00:00.000Z" } as const;
      return page === "available"
        ? { ...evidence, state: "available", bytes: new Uint8Array([137, 80, 78, 71]), width: 1280, height: 720 }
        : { ...evidence, state: "unavailable", reason: refusal, ...(detail === undefined ? {} : { detail }) };
    } };
  } } };
}

async function runThrownStep(page: Page, options: Readonly<{ notes?: "saved" | "screenshot-refused"; thrown?: Thrown; refusal?: Refusal; detail?: string; pendingCapture?: HeldCapture }> = {}) {
  const services: ReturnType<typeof createDiagnosticCaptureService>[] = [];
  const deadlines: (() => void)[] = [];
  const h = await executorHarness({ sessions: sessionsShowing(page, () => deadlines.shift()?.(), options),
    stores: registryWithUcpathSearch(thrownTask(options.thrown ?? "timeout")),
    screenshotCapture: { capture: context => {
      const service = services[0];
      assert.ok(service, "the diagnostic capture service is wired before the run starts");
      return createRunBrowserScreenshotCapture({ service }).capture(context);
    } } });
  const { database, clock, profile } = h.authority;
  const artifacts = createContentAddressedArtifactWriter({ admission: profile.admission });
  await artifacts.ready;
  services.push(createDiagnosticCaptureService({ artifacts, authority: database.authority, clock, ids: sequentialIdFactory("d") }));
  const claimed = enqueueAndClaim(database, personLookupQueuedRun(), clock.now().toISOString());
  const writer = createNoteTimelineWriter({ repository: database.authority.timelineEvents, clock, pid: 4242 });
  deadlines.push(() => {
    const [deadline] = h.scheduler.pending();
    assert.ok(deadline, "the task deadline is armed while its failure screenshot is taken");
    deadline.fire();
  });
  const outcome = await executeClaimedRun({ ...h.deps, taskNotes: (options.notes ?? "saved") === "saved" ? writer : { ...writer, emitRunAction(input, run) {
    if (input.action.kind === "screenshot") throw new Error("synthetic Screenshot action persistence failure");
    return writer.emitRunAction(input, run);
  } } }, { ...claimed, signal: SIGNAL });
  const failure = database.authority.failures.listByRun(claimed.run.envelope.runId)[0];
  const stepCaptures = readFixtureTimeline(database).flatMap(event => event.payload.kind === "note"
    && event.payload.note.action?.kind === "screenshot" && event.payload.note.action.targetId === "ucpath.task-capture"
    ? [{ spanPath: event.payload.note.spanPath, value: event.payload.note.action.value }] : []);
  return { outcome, failure, stepCaptures, database, attempt: claimed.run.envelope.attempt };
}

describe("a task that throws", () => {
  it("closes a failed task before its run and admits the next start", async () => {
    const h = await executorHarness({ stores: registryWithUcpathSearch(thrownTask("declared")) });
    const { database, clock, profile, path, stateRoot } = h.authority;
    const emitter = createTimelineEmitter({ repository: database.authority.timelineEvents, clock });
    const claimed = enqueueAndClaim(database, personLookupQueuedRun({ dryRun: false }), clock.now().toISOString());
    const publish = (run: typeof claimed.run) => emitter.emit(runQueuedSpanEvent({
      run, actorId: ActorIdSchema.parse("local-operator"), title: "Person lookup fixture",
    }));
    publish(claimed.run);
    const outcome = await executeClaimedRun(h.deps, { ...claimed, signal: SIGNAL });
    assert.equal(outcome.state, "failed");
    const failure = database.authority.failures.listByRun(claimed.run.envelope.runId)[0];
    assert.ok(failure);
    assert.equal(failure.code, "PERSON_LOOKUP_UCPATH_SEARCH_FAILED");
    assert.equal(failure.summary, "[ucpath/search-person-org] PERSON_LOOKUP_UCPATH_SEARCH_FAILED: UCPath search stopped");

    const { runId, itemId: _item, traceId: _trace, attempt: _attempt, enqueuedAt: _enqueued, buildId: _build,
      contractFingerprint, configFingerprint, configSnapshotId, ...start } = claimed.run.envelope;
    const scope = PreflightAdmissionScopeSchema.parse({
      configSnapshotId, configFingerprint, descriptorFingerprint: contractFingerprint, requestedCapabilities: ["executor.run"],
    });
    const health = new AuthorityHealthPreflightRunner(profile.admission, {
      stateRootTrustAnchor: dirname(stateRoot), stateRoot, authorityPath: path,
      backupDirectory: join(stateRoot, "backups", "authority"), busyTimeoutMs: 250,
    }, clock, boundProfileCredentials(profile.admission), database.backup);
    const preflight = createPreflightAdmission({
      clock, scheduler: createTimeoutDeadlineScheduler(clock), validate: () => undefined,
      runners: scope => requiredPreflightChecks(scope.requestedCapabilities).map(check => {
        if (check === health.check) return health;
        const spec = PREFLIGHT_CHECKS.find(candidate => candidate.id === check);
        assert.ok(spec);
        return { check, kind: spec.runner, async run() { return { check, state: "healthy", summary: "Fixture check passed" }; } };
      }),
    });
    const service = new RunRecordService({
      resolveDescriptor: id => id === h.deps.descriptor.id ? h.deps.descriptor : undefined,
      database, clock, ids: sequentialIdFactory("a"), publishQueued: publish,
      admitQueuedRun: () => preflight.assertReady(scope) });
    await preflight.prepare(scope, SIGNAL);
    const next = service.create(CreateRunRequestSchema.parse({
      ...start, dryRun: false, configSnapshotId, configFingerprint, contractFingerprint,
      commandId: "99999999-9999-4999-8999-999999999999", code: "pl", matchKey: "next-fixture",
      runtimeConfig: selectRunRuntime(database.authority), input: claimed.run.input,
    }));
    assert.equal(next.state, "applied");
    const ends = h.emitter.events().flatMap(event => event.t === "span.ended" && "runId" in event
      && event.runId === runId && event.outcome === "failed" ? [event.kind] : []);
    assert.deepEqual(ends, ["task", "run"]);
  });

  it("records the page its step stopped on as that step's screenshot, beside the task's own failure", async () => {
    const { outcome, failure, stepCaptures, database, attempt } = await runThrownStep("available");
    assert.equal(outcome.state, "failed");
    assert.ok(failure);
    assert.equal(failure.code, "TASK_UNHANDLED_FAILURE");
    assert.match(failure.summary, /Timeout 30000ms exceeded/u);
    assert.deepEqual(failure.causeChain.map(({ code }) => code), ["TASK_UNHANDLED_FAILURE"]);
    assert.equal(stepCaptures.length, 1);
    const [capture] = stepCaptures;
    assert.match(capture?.spanPath ?? "", /\/searching#1/u);
    const [bundleId, artifactId] = typeof capture?.value === "string" ? capture.value.split(":") : [];
    const bundle = database.authority.diagnosticBundles.get(bundleId ?? "");
    assert.ok(bundle);
    assert.ok(bundle.attachments.some(attachment => attachment.artifactId === artifactId && attachment.kind === "screenshot"));
    const field = (key: string) => {
      const recorded = bundle.redaction.fields.find(candidate => candidate.key === key);
      return recorded?.transform === "allow" ? recorded.value : undefined;
    };
    assert.deepEqual([field("captureStage"), field("nodeId"), field("runAttempt")], ["task-point", "searching", attempt]);
  });

  it.each([
    { page: "unavailable" as const, reason: "page-closed", leaseFaults: [] },
    { page: "throws" as const, reason: "Error", leaseFaults: [["TASK_UNHANDLED_FAILURE",
      "The browser lease failed after the task stopped: ucpath operation and selected browser screenshot both failed", "secondary"]] },
  ])("names why no screenshot was taken when the capture is refused ($reason)", async ({ page, reason, leaseFaults }) => {
    const { outcome, failure, stepCaptures } = await runThrownStep(page);
    assert.equal(outcome.state, "failed");
    assert.ok(failure);
    assert.equal(failure.code, "TASK_UNHANDLED_FAILURE", "a refused capture never replaces the task's own failure");
    assert.match(failure.summary, /Timeout 30000ms exceeded/u);
    assert.deepEqual(failure.causeChain.slice(1).map(({ code, summary, role }) => [code, summary, role]), [
      ["BROWSER_SCREENSHOT_CAPTURE_FAILED", `Failure screenshot not taken: ${reason}`, "secondary"],
      ...leaseFaults,
    ]);
    assert.deepEqual(stepCaptures, []);
  });

  it("keeps the task's own failure when the run log refuses the failure screenshot", async () => {
    const { outcome, failure, stepCaptures } = await runThrownStep("available", { notes: "screenshot-refused" });
    assert.equal(outcome.state, "failed");
    assert.ok(failure);
    assert.equal(failure.code, "TASK_UNHANDLED_FAILURE");
    assert.match(failure.summary, /Timeout 30000ms exceeded/u);
    assert.deepEqual(failure.causeChain.slice(1).map(({ code, summary }) => [code, summary]),
      [["BROWSER_SCREENSHOT_CAPTURE_FAILED", "Failure screenshot not saved to the run log"]]);
    assert.deepEqual(stepCaptures, []);
  });

  it("captures the stopped page when the task throws a non-Error undefined", async () => {
    const { outcome, failure, stepCaptures } = await runThrownStep("available", { thrown: "undefined" });
    assert.equal(outcome.state, "failed");
    assert.equal(failure?.code, "TASK_UNHANDLED_FAILURE");
    assert.deepEqual(failure?.causeChain.map(({ code }) => code), ["TASK_UNHANDLED_FAILURE"]);
    assert.equal(stepCaptures.length, 1);
  });

  it("keeps a declared task failure when both the failure screenshot and the lease's own screenshot fail", async () => {
    const { outcome, failure, stepCaptures } = await runThrownStep("throws", { thrown: "declared" });
    assert.equal(outcome.state, "failed");
    assert.ok(failure);
    assert.equal(failure.code, "PERSON_LOOKUP_UCPATH_SEARCH_FAILED");
    assert.match(failure.summary, /UCPath search stopped/u);
    assert.deepEqual(failure.causeChain.slice(1).map(({ code, summary }) => [code, summary]), [
      ["BROWSER_SCREENSHOT_CAPTURE_FAILED", "Failure screenshot not taken: Error"],
      ["TASK_UNHANDLED_FAILURE", "The browser lease failed after the task stopped: ucpath operation and selected browser screenshot both failed"],
    ]);
    assert.deepEqual(stepCaptures, []);
  });

  it("keeps the task's own failure when its deadline is reached during the failure screenshot", async () => {
    const { outcome, failure } = await runThrownStep("deadline");
    assert.equal(outcome.state, "failed");
    assert.ok(failure);
    assert.equal(failure.code, "TASK_UNHANDLED_FAILURE");
    assert.match(failure.summary, /Timeout 30000ms exceeded/u);
    assert.deepEqual(failure.causeChain.slice(1).map(({ code, summary }) => [code, summary]), [
      ["BROWSER_SCREENSHOT_CAPTURE_FAILED", "Failure screenshot not taken: task-deadline"],
      ["TASK_UNHANDLED_FAILURE", "The browser lease failed after the task stopped: ucpath/search-person-org exceeded its immutable 60000ms task deadline"],
    ]);
  });

  it("names the deadline when it ends the run while the failure screenshot is still being taken", async () => {
    const capture = Promise.withResolvers<void>();
    let entered = false, settled = false;
    const running = runThrownStep("deadline-pending", { pendingCapture: { entered: () => { entered = true; }, release: capture.promise } });
    void running.then(() => { settled = true; }, () => { settled = true; });
    try {
      await vi.waitFor(() => assert.ok(entered, "run did not reach the failure screenshot"), { timeout: 15_000 });
      await vi.waitFor(() => assert.ok(settled, "run did not settle while the failure screenshot was held"), { timeout: 5_000 });
      const { outcome, failure } = await running;
      assert.equal(outcome.state, "failed");
      assert.equal(failure?.code, "TASK_UNHANDLED_FAILURE");
      assert.deepEqual(failure?.causeChain.slice(1).map(({ code, summary }) => [code, summary]),
        [["BROWSER_SCREENSHOT_CAPTURE_FAILED", "Failure screenshot not taken: task-deadline"]]);
    } finally {
      capture.resolve();
      await running;
    }
  });
});

describe("a step whose required screenshot is refused", () => {
  it("fails naming why the screenshot could not be taken, as on the Kronos timecard grid", async () => {
    const { outcome, failure, stepCaptures } = await runThrownStep("unavailable", { thrown: "nothing", refusal: "horizontal-overflow" });
    assert.equal(outcome.state, "failed");
    assert.ok(failure);
    assert.equal(failure.code, "BROWSER_SCREENSHOT_CAPTURE_FAILED");
    assert.deepEqual(failure.causeChain.slice(1).map(({ code, summary }) => [code, summary]),
      [["BROWSER_SCREENSHOT_CAPTURE_FAILED", "Failure screenshot not taken: horizontal-overflow"]]);
    assert.deepEqual(stepCaptures, []);
  });

  it("names the capture stage and browser call when the page could not be checked", async () => {
    const { outcome, failure } = await runThrownStep("unavailable", { thrown: "nothing", refusal: "verification-failed", detail: "page-capture-page-screenshot-timeouterror" });
    assert.equal(outcome.state, "failed");
    assert.equal(failure?.code, "BROWSER_SCREENSHOT_CAPTURE_FAILED");
    assert.deepEqual(failure?.causeChain.slice(1).map(({ code, summary }) => [code, summary]), [
      ["BROWSER_SCREENSHOT_CAPTURE_FAILED", "Failure screenshot not taken: verification-failed"],
      ["BROWSER_SCREENSHOT_CAPTURE_FAILED", "Screenshot capture stopped at page-capture-page-screenshot-timeouterror"],
    ]);
  });
});
