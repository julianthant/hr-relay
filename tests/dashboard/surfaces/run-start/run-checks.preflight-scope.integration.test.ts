// @vitest-environment jsdom
import assert from "node:assert/strict";
import { Hono } from "hono";
import { act, createElement, useLayoutEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, it, onTestFinished, vi } from "vitest";
import { WORKFLOW_MODULES } from "../../../../src/backend/app/registries/workflow-registry.js";
import { workflowPreflightScope } from "../../../../src/backend/runs/start/preflight-scope.js";
import { createPreflightReportService } from "../../../../src/backend/runtime/preflight/report-service.js";
import { createTimeoutDeadlineScheduler } from "../../../../src/backend/runtime/scheduling/timeout-deadline-scheduler.js";
import type { DashboardApp } from "../../../../src/backend/transports/http/routes/api-types.js";
import { registerSettingsPreflightRoutes } from "../../../../src/backend/transports/http/routes/settings-preflight.js";
import { createDashboardClient, type DashboardClient } from "../../../../src/dashboard/client/index.js";
import { PREFLIGHT_RERUN_DEADLINE_MS, SETTINGS_READ_DEADLINE_MS } from "../../../../src/dashboard/client/read-deadline.js";
import { DashboardAccessContext } from "../../../../src/dashboard/state/client-context-model.js";
import { DashboardClientProvider } from "../../../../src/dashboard/state/client-context.js";
import { runChecksBlocked, useRunChecks } from "../../../../src/dashboard/surfaces/run-start/run-checks-model.js";
import { RunChecksStage } from "../../../../src/dashboard/surfaces/run-start/run-checks.js";
import { PreflightReadinessWireSchema, PreflightSelectionSchema } from "../../../../src/models/preflight/preflight-contract.js";
import { servesWorkflowRuns, WorkflowSourcePolicySchema } from "../../../../src/models/config/dashboard-workflow-sources.js";
import { requiredPreflightChecks } from "../../../../src/models/preflight/preflight.js";
import { PREFLIGHT_CHECKS } from "../../../../src/models/runtime/runtime-dependencies.js";
import { ActorIdSchema, IsoInstantSchema } from "../../../../src/rules/identity/ids.js";
import { createPreflightAdmission } from "../../../../src/rules/preflight/preflight-admission.js";
import { manualClock } from "../../../../src/rules/time/clock.js";
import { ERROR_CATALOG } from "../../../../src/models/failures/error-catalog.js";
import { FIXTURE_CHATGPT_OCR_AVAILABLE } from "../../../support/fixtures/dashboard/fixture-chatgpt-account.js";
import { RUN_DIALOG_READY } from "../../../support/fixtures/dashboard/run-dialog-story-fixtures.js";
import { FIXTURE_START_PICKER_BOOTSTRAP } from "../../../support/fixtures/dashboard/fixture-start.js";
import { FIXTURE_EDITABLE_SETTINGS, FIXTURE_LAUNCH_SETTINGS } from "../../../support/fixtures/dashboard/fixture-settings.js";
import { createPreflightHarness } from "../../../support/fixtures/preflight-seams.js";
import { FixtureCommandBinding } from "../../../support/helpers/dashboard/command-binding.js";
import workflowSources from "../../../../config/dashboard-workflow-sources.json" with { type: "json" };

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
let root: Root | undefined;
afterEach(async () => {
  await act(async () => { root?.unmount(); });
  root = undefined;
  document.body.replaceChildren();
  vi.useRealTimers();
});

const SAMPLE_REASON = "Synthetic sample reason.";
const sampleRows = () => [...document.querySelectorAll('[aria-label="Check results"] .ds-run-row')].map(row => row.textContent);
interface ChecksHarnessOptions {
  failingCheck?: "config.valid" | "secrets.ucpath-sso" | false;
  beforeRerun?: () => Promise<void>;
  beforeRead?: () => Promise<void>;
  sample?: boolean;
  firstAttempt?: Readonly<Record<string, "lost" | "silent" | "refused">>;
  hold?: Readonly<Record<string, number>>;
}
function checksHarness(workflowId: string, { failingCheck = "config.valid", beforeRerun, beforeRead, sample = false, firstAttempt = {}, hold = {} }: ChecksHarnessOptions = {}) {
  const descriptor = WORKFLOW_MODULES.find(module => module.descriptor.id === workflowId)?.descriptor;
  assert.ok(descriptor, `registered workflow ${workflowId}`);
  const clock = manualClock(new Date("2026-11-17T12:00:00Z"));
  const scope = workflowPreflightScope(descriptor, {
    configSnapshotId: "66666666-6666-4666-8666-666666666666",
    configFingerprint: FIXTURE_EDITABLE_SETTINGS.activeConfigFingerprint,
  });
  const observations: string[] = [];
  const admission = createPreflightAdmission({
    clock, scheduler: createTimeoutDeadlineScheduler(clock), validate: () => undefined,
    runners: selected => requiredPreflightChecks(selected.requestedCapabilities).map(check => {
      const spec = PREFLIGHT_CHECKS.find(candidate => candidate.id === check);
      assert.ok(spec, `registered check ${check}`);
      return { check, kind: spec.runner, async run() {
        observations.push(check);
        return check === failingCheck
          ? { check, state: "unhealthy" as const, summary: check === "config.valid"
              ? "The runtime configuration is invalid." : "UCPath sign-in is unavailable.", impact: "The run cannot start." }
          : { check, state: "healthy" as const, summary: "Synthetic healthy observation." };
      } };
    }),
  });
  const service = createPreflightReportService({
    dashboard: createPreflightHarness(clock, scope.configFingerprint).authority,
    runtime: { admission, currentScope: selected => { assert.equal(selected, workflowId); return scope; } }, clock,
  });
  const app: DashboardApp = new Hono();
  app.use("*", async (c, next) => { c.set("requestActorId", ActorIdSchema.parse("local-operator")); await next(); });
  app.get("/api/v1/bootstrap", () => Response.json(FIXTURE_START_PICKER_BOOTSTRAP));
  app.get("/api/v1/settings/editable", c => {
    assert.equal(c.req.query("view"), "launch");
    return c.json(FIXTURE_LAUNCH_SETTINGS);
  });
  registerSettingsPreflightRoutes(app, { preflight: service });
  const requests: string[] = [];
  const reports: unknown[] = [];
  const held: RequestInit["signal"][] = [];
  const gate = Promise.withResolvers<void>();
  onTestFinished(() => gate.resolve());
  const client = createDashboardClient({ baseUrl: "http://127.0.0.1:3938", surface: () => "run-start", fetchImpl: async (url, init = {}) => {
    const path = new URL(url).pathname;
    requests.push(`${init.method ?? "GET"} ${path}`);
    if (path === "/api/v1/profile/state") return Response.json({ state: "active", profileId: "00000000-0000-4000-8000-000000000001", epoch: 1, duoState: "ready" });
    if (path === "/api/v1/debug/errors") {
      assert.ok(typeof init.body === "string");
      reports.push(JSON.parse(init.body));
      return Response.json({ state: "recorded" });
    }
    if (firstAttempt[path] !== undefined && requests.filter(request => request === `GET ${path}`).length === 1) {
      if (firstAttempt[path] === "lost") throw new TypeError("Failed to fetch");
      if (firstAttempt[path] === "refused") return Response.json({ state: "error", code: "DASHBOARD_READ_FAILED", message: "Synthetic refusal.", retryable: false }, { status: 500 });
      await new Promise<never>(() => undefined);
    }
    if (hold[path] === requests.filter(request => request === `GET ${path}`).length) {
      held.push(init.signal);
      await gate.promise;
    }
    if (path === "/api/v1/preflight/rerun") await beforeRerun?.();
    if (path === "/api/v1/preflight") {
      await beforeRead?.();
      if (sample) return Response.json({ state: "unavailable", code: "PREFLIGHT_SAMPLE_READ_ONLY", reason: SAMPLE_REASON });
    }
    return app.request(url, { ...init, headers: { ...init.headers, host: "127.0.0.1:3938" } });
  } });
  return { client, clock, gate, held, observations, reports, requests, scope };
}
const checksRetry = () => document.querySelector<HTMLButtonElement>('section[aria-label="Checks"] [role="alert"] button[aria-label="Retry"]');
const checksUnavailable = () => checksRetry() !== null;
function Checks({ client, workflowId, requiresOcr, prepare = true, onCommit }: {
  client: DashboardClient;
  workflowId: string;
  requiresOcr: boolean;
  prepare?: boolean;
  onCommit?: (blocked: boolean) => void;
}) {
  const checks = useRunChecks(client, { workflowId, active: true, prepare, open: true, requiresOcr });
  const blocked = checks.readOnlyReason !== undefined || runChecksBlocked(checks.state);
  useLayoutEffect(() => { onCommit?.(blocked); });
  return createElement("div", null,
    createElement(RunChecksStage, { checks: checks.state, onFix: () => undefined, onRecheck: checks.recheck }),
    createElement("button", { disabled: blocked, "data-checks-start": true }, "Start dry run"));
}
async function mount(client: DashboardClient, workflowId: string, requiresOcr = false) {
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => { root?.render(createElement(DashboardClientProvider, { client,
    children: createElement(FixtureCommandBinding, { actorId: "local-operator",
      children: createElement(Checks, { client, workflowId, requiresOcr }) }),
  })); });
  await settle();
}

async function settle() {
  for (let turn = 0; turn < 40; turn += 1) await act(async () => { await Promise.resolve(); });
}

it.each([false, true])("shows sample readiness without sending commands when OCR required = %s", async requiresOcr => {
  const h = checksHarness("emergency-contact", { sample: true });
  await mount(h.client, "emergency-contact", requiresOcr);
  assert.deepEqual(sampleRows(), ["Not checked"]);
  assert.equal(document.querySelectorAll('[aria-label="Passed"]').length, 0);
  assert.equal(document.body.textContent?.includes(SAMPLE_REASON), false);
  assert.equal(checksUnavailable(), false);
  assert.ok(document.querySelector("[data-run-check-fix]") === null);
  assert.equal(document.querySelector<HTMLButtonElement>("[data-checks-start]")?.disabled, true);
  assert.deepEqual(h.requests.filter(request => request.startsWith("POST ")), []);
  assert.deepEqual(h.observations, []);
  assert.deepEqual(h.reports, []);
});

it.each(["unavailable", "sample"] as const)("waits for installed access before checking the OCR account from %s", async denied => {
  const requests: string[] = [];
  const client = createDashboardClient({ baseUrl: "http://127.0.0.1:3938", surface: () => "run-start", fetchImpl: async (url, init) => {
    const request = `${init?.method ?? "GET"} ${new URL(url).pathname}`;
    switch (request) {
      case "GET /api/v1/preflight": return Response.json(RUN_DIALOG_READY);
      case "POST /api/v1/settings/chatgpt-account/check":
        assert.equal(init?.body, '{"fresh":true}');
        requests.push(request);
        return Response.json(FIXTURE_CHATGPT_OCR_AVAILABLE);
      default: throw new Error(`Unexpected fixture request: ${request}`);
    }
  } });
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  const render = async (access: "installed" | typeof denied) => {
    await act(async () => {
      root?.render(createElement(DashboardClientProvider, { client,
        children: createElement(FixtureCommandBinding, { actorId: "local-operator",
          children: createElement(DashboardAccessContext.Provider, { value: access },
            createElement(Checks, { client, workflowId: "emergency-contact", requiresOcr: true })) }),
      }));
    });
    await settle();
  };
  await render(denied);
  assert.ok(document.querySelector('[aria-label="Check results"]'));
  assert.equal(checksUnavailable(), false);
  assert.deepEqual(requests, []);
  await render("installed");
  assert.equal(document.querySelector<HTMLButtonElement>("[data-checks-start]")?.disabled, false);
  assert.deepEqual(requests, ["POST /api/v1/settings/chatgpt-account/check"]);
});

it.each(["unavailable", "sample"] as const)("checks OCR once after deferred readiness recovers from %s", async denied => {
  const h = checksHarness("emergency-contact", { failingCheck: false });
  const checkChatGptAccount = vi.fn<DashboardClient["checkChatGptAccount"]>(async (_signal, options) => {
    assert.equal(options?.fresh, true);
    return FIXTURE_CHATGPT_OCR_AVAILABLE;
  });
  const client = { ...h.client, checkChatGptAccount };
  root = createRoot(document.body.appendChild(document.createElement("div")));
  const render = async (access: "installed" | typeof denied, prepare: boolean) => {
    await act(async () => root?.render(createElement(DashboardClientProvider, { client,
      children: createElement(FixtureCommandBinding, { actorId: "local-operator",
        children: createElement(DashboardAccessContext.Provider, { value: access },
          createElement(Checks, { client, workflowId: "emergency-contact", requiresOcr: true, prepare })) }),
    })));
    await settle();
  };
  const assertHeld = () => {
    assert.equal(document.querySelector<HTMLButtonElement>("[data-checks-start]")?.disabled, true);
    assert.deepEqual(checkChatGptAccount.mock.calls, []);
    assert.deepEqual(h.requests.filter(request => request.startsWith("POST ")), []);
  };
  await render(denied, false);
  assertHeld();
  await render(denied, true);
  assertHeld();
  await render(denied, false);
  await render("installed", false);
  assertHeld();
  await render("installed", true);
  assert.equal(checkChatGptAccount.mock.calls.length, 1);
  assert.deepEqual(h.requests.filter(request => request.startsWith("POST ")), ["POST /api/v1/preflight/rerun"]);
  assert.equal(document.querySelector<HTMLButtonElement>("[data-checks-start]")?.disabled, false);
});

function heldProviderChecks(h: ReturnType<typeof checksHarness>) {
  const answers: PromiseWithResolvers<Awaited<ReturnType<DashboardClient["checkChatGptAccount"]>>>[] = [];
  const client: DashboardClient = { ...h.client, readPreflight: async () => RUN_DIALOG_READY, checkChatGptAccount: (_signal, options) => {
    assert.equal(options?.fresh, true);
    const answer = Promise.withResolvers<Awaited<ReturnType<DashboardClient["checkChatGptAccount"]>>>();
    answers.push(answer);
    return answer.promise;
  } };
  const commits: boolean[] = [];
  root = createRoot(document.body.appendChild(document.createElement("div")));
  const blockedCommits = async (access: "installed" | "unavailable" | "sample") => {
    commits.length = 0;
    await act(async () => root?.render(createElement(DashboardClientProvider, { client,
      children: createElement(FixtureCommandBinding, { actorId: "local-operator",
        children: createElement(DashboardAccessContext.Provider, { value: access },
          createElement(Checks, { client, workflowId: "emergency-contact", requiresOcr: true, onCommit: blocked => commits.push(blocked) })) }),
    })));
    await settle();
    assert.ok(commits.length > 0);
    assert.deepEqual(commits.filter(blocked => !blocked), [], `launch stayed blocked in every ${access} commit`);
  };
  const answer = async (index: number, status: typeof FIXTURE_CHATGPT_OCR_AVAILABLE) => {
    const held = answers[index];
    assert.ok(held, `provider check ${String(index)}`);
    await act(async () => held.resolve(status));
    await settle();
  };
  return { answers, answer, blockedCommits };
}

it.each(["unavailable", "sample"] as const)("never reuses readiness read while %s before a held provider check answers", async denied => {
  const h = checksHarness("emergency-contact", { failingCheck: false });
  const { answers, answer, blockedCommits } = heldProviderChecks(h);
  await blockedCommits(denied);
  assert.equal(answers.length, 0);
  await blockedCommits("installed");
  assert.equal(answers.length, 1);
  await answer(0, FIXTURE_CHATGPT_OCR_AVAILABLE);
  assert.equal(document.querySelector<HTMLButtonElement>("[data-checks-start]")?.disabled, false);
  assert.equal(answers.length, 1);
  assert.deepEqual(h.requests.filter(request => request.startsWith("POST ")), []);
});

it("discards a provider answer from before a revocation and asks once more on each recovery", async () => {
  const h = checksHarness("emergency-contact", { failingCheck: false });
  const { answers, answer, blockedCommits } = heldProviderChecks(h);
  await blockedCommits("installed");
  assert.equal(answers.length, 1);
  await blockedCommits("unavailable");
  await answer(0, FIXTURE_CHATGPT_OCR_AVAILABLE);
  assert.equal(document.querySelector<HTMLButtonElement>("[data-checks-start]")?.disabled, true);
  await blockedCommits("installed");
  assert.equal(answers.length, 2);
  await answer(1, FIXTURE_CHATGPT_OCR_AVAILABLE);
  assert.equal(document.querySelector<HTMLButtonElement>("[data-checks-start]")?.disabled, false);
  await blockedCommits("unavailable");
  await blockedCommits("installed");
  assert.equal(answers.length, 3);
  await answer(2, { ...FIXTURE_CHATGPT_OCR_AVAILABLE, ocrModelAvailable: false });
  assert.equal(document.querySelector<HTMLButtonElement>("[data-checks-start]")?.disabled, true);
  assert.equal(answers.length, 3);
});

it("announces sample readiness through the status region that announced checking", async () => {
  const pending = Promise.withResolvers<void>();
  const h = checksHarness("emergency-contact", { sample: true, beforeRead: () => pending.promise });
  await mount(h.client, "emergency-contact");
  const status = document.querySelector('[role="status"]');
  assert.ok(status);
  assert.ok(status.textContent?.includes("Checking"));
  await act(async () => { pending.resolve(); });
  await settle();
  assert.ok(document.querySelector('[role="status"]') === status);
  assert.equal(status.textContent, "Not checked");
  assert.equal(document.querySelectorAll('[role="status"]').length, 1);
});

it("reads sample readiness instead of sending an earlier retry", async () => {
  const h = checksHarness("emergency-contact");
  let sample = false;
  const client: DashboardClient = { ...h.client,
    readPreflight: async selection => sample ? { state: "unavailable", code: "PREFLIGHT_SAMPLE_READ_ONLY", reason: SAMPLE_REASON } : h.client.readPreflight(selection),
    launchSettings: async () => { throw new Error("Synthetic unavailable settings"); },
  };
  await mount(client, "emergency-contact");
  const recheck = checksRetry();
  assert.ok(recheck);
  sample = true;
  await act(async () => { recheck.click(); });
  await settle();
  assert.deepEqual(sampleRows(), ["Not checked"]);
  assert.equal(document.querySelectorAll('[aria-label="Passed"]').length, 0);
  assert.equal(checksUnavailable(), false);
  assert.deepEqual(h.requests.filter(request => request.startsWith("POST ")), []);
});

it("produces Emergency Contact's exact-scope report and shows its real failed check with what to do", async () => {
  const h = checksHarness("emergency-contact");
  const selection = PreflightSelectionSchema.parse({ workflowId: "emergency-contact" });
  const missing = await h.client.readPreflight(selection);
  assert.equal(missing.state, "unavailable");
  if (missing.state !== "unavailable") throw new Error("unexecuted scope must be unavailable");
  assert.match(missing.reason, /Preflight evidence is unavailable for this exact scope/u);
  assert.equal(missing.code, "PREFLIGHT_EVIDENCE_MISSING");
  await mount(h.client, "emergency-contact");
  assert.ok(document.body.textContent?.includes("Relay's settings could not be read. Restart Relay, then check again."), document.body.textContent ?? "");
  assert.equal(document.querySelector('[data-run-check-fix="config.valid"]') === null, true, "Settings cannot fix an invalid runtime configuration");
  const report = PreflightReadinessWireSchema.parse(await h.client.readPreflight(selection));
  assert.equal(report.state, "present");
  if (report.state !== "present") throw new Error("completed exact-scope report required");
  assert.equal(report.report.descriptorFingerprint, h.scope.descriptorFingerprint);
  assert.deepEqual(report.report.requestedCapabilities, h.scope.requestedCapabilities);
  assert.deepEqual(h.observations, requiredPreflightChecks(h.scope.requestedCapabilities));
  assert.equal(h.requests.filter(request => request === "POST /api/v1/preflight/rerun").length, 1);
  assert.equal(document.querySelector<HTMLButtonElement>("[data-checks-start]")?.disabled, true);
});

it("blocks Emergency Contact Start when its delegated UCPath sign-in is unavailable", async () => {
  const h = checksHarness("emergency-contact", { failingCheck: "secrets.ucpath-sso" });
  await mount(h.client, "emergency-contact");

  const readiness = await h.client.readPreflight(PreflightSelectionSchema.parse({ workflowId: "emergency-contact" }));
  assert.ok(readiness.state === "present");
  assert.ok(readiness.report.requestedCapabilities.includes("system.ucpath.prod"), "Emergency Contact must check delegated UCPath");
  assert.equal(readiness.report.results.find(result => result.check === "secrets.ucpath-sso")?.status, "fail");
  assert.equal(document.querySelector<HTMLButtonElement>("[data-checks-start]")?.disabled, true);
});

it("answers the 257th workflow preflight rerun", async () => {
  const h = checksHarness("emergency-contact", { failingCheck: false });
  for (let attempt = 1; attempt <= 257; attempt += 1) {
    const commandId = `00000000-0000-4000-8000-${String(attempt).padStart(12, "0")}`;
    const result = await h.client.rerunPreflight({
      commandId, requestedAt: h.clock.now().toISOString(), requestedBy: "local-operator",
      source: "settings-surface", type: "rerun-preflight", target: {
        expectedConfigFingerprint: h.scope.configFingerprint, expectedDescriptorFingerprint: h.scope.descriptorFingerprint,
        selection: { workflowId: "emergency-contact" },
      },
    });
    assert.equal(result.commandId, commandId);
    h.clock.advanceMonotonic(60_000);
  }
});

it.each(Object.entries(WorkflowSourcePolicySchema.parse(workflowSources)).filter(([, source]) => servesWorkflowRuns(source)).map(([id]) => id))(
  "reports the exact preflight scope and readiness for %s", async workflowId => {
    const h = checksHarness(workflowId, { failingCheck: false });
    await mount(h.client, workflowId);
    const wire = await h.client.readPreflight(PreflightSelectionSchema.parse({ workflowId }));
    assert.equal(wire.state, "present");
    if (wire.state !== "present") throw new Error("Exact-scope report required");
    assert.equal(wire.report.configFingerprint, h.scope.configFingerprint);
    assert.equal(wire.report.descriptorFingerprint, h.scope.descriptorFingerprint);
    assert.deepEqual(wire.report.requestedCapabilities, h.scope.requestedCapabilities);
    assert.deepEqual(wire.report.results.map(result => result.check), requiredPreflightChecks(h.scope.requestedCapabilities));
    assert.ok(wire.report.results.every(result => result.status === "pass"));
    assert.equal(document.querySelector<HTMLButtonElement>("[data-checks-start]")?.disabled, false);
    assert.equal(h.requests.filter(request => request === "POST /api/v1/preflight/rerun").length, 1);
  },
);

it.each([false, true])("Retry executes new exact-scope detectors with OCR required = %s", async requiresOcr => {
  const h = checksHarness("emergency-contact", { failingCheck: false });
  let scopesUnavailable = true;
  const checkChatGptAccount: DashboardClient["checkChatGptAccount"] = async (_signal, options) => {
    assert.equal(options?.fresh, true);
    return scopesUnavailable ? FIXTURE_CHATGPT_OCR_AVAILABLE : { account: { state: "expired" },
      connection: { state: "refused", checkedAt: IsoInstantSchema.parse(h.clock.now().toISOString()), failureCode: "CHATGPT_ACCOUNT_EXPIRED" },
      usage: { state: "unavailable", reason: "expired" } };
  };
  const check = vi.fn(checkChatGptAccount);
  const client: DashboardClient = { ...h.client, checkChatGptAccount: check, preflightScopes: async () => {
    if (scopesUnavailable) throw new Error("Synthetic unavailable workflow catalog");
    return h.client.preflightScopes();
  } };
  await mount(client, "emergency-contact", requiresOcr);
  const recheck = checksRetry();
  assert.ok(recheck, document.body.textContent ?? "");
  assert.equal(document.querySelector<HTMLButtonElement>("[data-checks-start]")?.disabled, true);
  scopesUnavailable = false;
  const first = await h.client.rerunPreflight({
    commandId: crypto.randomUUID(), requestedAt: "2026-11-17T12:00:00Z", requestedBy: "local-operator",
    source: "settings-surface", type: "rerun-preflight", target: {
      expectedConfigFingerprint: h.scope.configFingerprint, expectedDescriptorFingerprint: h.scope.descriptorFingerprint,
      selection: { workflowId: "emergency-contact" },
    },
  });
  assert.equal(first.state, "completed");
  await act(async () => { recheck.click(); });
  await settle();
  assert.equal(h.requests.filter(request => request === "POST /api/v1/preflight/rerun").length, 2);
  const checks = requiredPreflightChecks(h.scope.requestedCapabilities);
  assert.deepEqual(h.observations, [...checks, ...checks]);
  assert.equal(checksUnavailable(), false);
  assert.equal(check.mock.calls.length, requiresOcr ? 2 : 0);
  assert.equal(document.body.textContent?.includes(ERROR_CATALOG.PROVIDER_UNAVAILABLE.text), requiresOcr);
  assert.equal(document.querySelector<HTMLButtonElement>("[data-checks-start]")?.disabled, requiresOcr);
});

it.each([false, true])("enables OCR Start only when the connected account's fresh check finds the fixed model (%s)", async ocrModelAvailable => {
  const h = checksHarness("emergency-contact", { failingCheck: false });
  const status = { ...FIXTURE_CHATGPT_OCR_AVAILABLE, ocrModelAvailable };
  const checkChatGptAccount = vi.fn<DashboardClient["checkChatGptAccount"]>(async (_signal, options) => {
    assert.equal(options?.fresh, true);
    return status;
  });
  await mount({ ...h.client, checkChatGptAccount }, "emergency-contact", true);

  assert.equal(checkChatGptAccount.mock.calls.length, 1);
  const wire = await h.client.readPreflight(PreflightSelectionSchema.parse({ workflowId: "emergency-contact" }));
  assert.ok(wire.state === "present" && wire.report.results.every(result => result.status === "pass"));
  assert.equal(document.body.textContent?.includes(ERROR_CATALOG.PROVIDER_UNAVAILABLE.text), !ocrModelAvailable);
  assert.equal(document.querySelector<HTMLButtonElement>("[data-checks-start]")?.disabled, !ocrModelAvailable);
});

it("does not execute a late check after the dialog has closed during settings acquisition", async () => {
  const h = checksHarness("emergency-contact", { failingCheck: false, hold: { "/api/v1/settings/editable": 1, "/api/v1/bootstrap": 1 } });
  await h.client.readProfileSession();
  await mount(h.client, "emergency-contact");
  assert.equal(document.querySelector<HTMLButtonElement>("[data-checks-start]")?.disabled, true);
  assert.deepEqual(h.held.map(signal => signal?.aborted), [false, false]);
  await act(async () => { root?.unmount(); });
  root = undefined;
  assert.deepEqual(h.held.map(signal => signal?.aborted), [true, true]);
  h.gate.resolve();
  await settle();
  assert.deepEqual(h.observations, []);
  assert.equal(h.requests.filter(request => request === "POST /api/v1/preflight/rerun").length, 0);
  assert.deepEqual(h.reports, []);
});

it("cancels the read after a completed preparation when the dialog closes and reports nothing late", async () => {
  const h = checksHarness("emergency-contact", { failingCheck: false, hold: { "/api/v1/preflight": 2 } });
  await h.client.readProfileSession();
  await mount(h.client, "emergency-contact");
  assert.deepEqual(h.observations, requiredPreflightChecks(h.scope.requestedCapabilities));
  assert.deepEqual(h.held.map(signal => signal?.aborted), [false]);
  await act(async () => { root?.unmount(); });
  root = undefined;
  assert.deepEqual(h.held.map(signal => signal?.aborted), [true]);
  h.gate.reject(new TypeError("Failed to fetch"));
  await settle();
  assert.deepEqual(h.requests.filter(request => request.includes("/preflight")), ["GET /api/v1/preflight", "POST /api/v1/preflight/rerun", "GET /api/v1/preflight"]);
  assert.deepEqual(h.reports, []);
});

it.each([["/api/v1/settings/editable", "/api/v1/bootstrap"], ["/api/v1/bootstrap", "/api/v1/settings/editable"]])("keeps the refusal of %s and stops the pending %s", async (refused, pending) => {
  const h = checksHarness("emergency-contact", { firstAttempt: { [refused]: "refused" }, hold: { [pending]: 1 } });
  await mount(h.client, "emergency-contact");
  assert.deepEqual(h.held.map(signal => signal?.aborted), [true]);
  h.gate.resolve();
  await settle();
  assert.ok(checksRetry()?.closest('[role="alert"]')?.textContent?.includes("Could not run checks"), document.body.textContent ?? "");
  assert.equal(h.requests.filter(request => request === "POST /api/v1/preflight/rerun").length, 0);
});

it("shows the checks when the live rerun answers after the read deadline", async () => {
  const rerun = Promise.withResolvers<void>();
  const h = checksHarness("emergency-contact", { failingCheck: false, beforeRerun: () => rerun.promise });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  await mount(h.client, "emergency-contact");
  await act(async () => { await vi.advanceTimersByTimeAsync(SETTINGS_READ_DEADLINE_MS + 5_000); });
  assert.equal(checksUnavailable(), false, document.body.textContent ?? "");
  await act(async () => { rerun.resolve(); });
  await settle();
  assert.equal(checksUnavailable(), false, document.body.textContent ?? "");
  assert.equal(document.querySelector<HTMLButtonElement>("[data-checks-start]")?.disabled, false);
});

it("asks a checks read that got no answer in time again and shows the checks", async () => {
  let reads = 0;
  const h = checksHarness("emergency-contact", { failingCheck: false, beforeRead: () => (reads += 1) === 1 ? new Promise<void>(() => undefined) : Promise.resolve() });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  await mount(h.client, "emergency-contact");
  await act(async () => { await vi.advanceTimersByTimeAsync(SETTINGS_READ_DEADLINE_MS + 250); });
  await settle();
  assert.equal(checksUnavailable(), false, document.body.textContent ?? "");
  assert.equal(document.querySelector<HTMLButtonElement>("[data-checks-start]")?.disabled, false);
  assert.equal(h.requests.filter(request => request === "POST /api/v1/preflight/rerun").length, 1);
});

it("asks the settings read before a rerun again at the request when its first attempt gets no answer in time", async () => {
  const h = checksHarness("emergency-contact", { failingCheck: false, firstAttempt: { "/api/v1/settings/editable": "silent" } });
  await h.client.readProfileSession();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  await mount(h.client, "emergency-contact");
  await act(async () => { await vi.advanceTimersByTimeAsync(SETTINGS_READ_DEADLINE_MS + 250); });
  await settle();
  assert.equal(h.requests.filter(request => request === "GET /api/v1/settings/editable").length, 2);
  assert.equal(checksUnavailable(), false, document.body.textContent ?? "");
  assert.equal(document.querySelector<HTMLButtonElement>("[data-checks-start]")?.disabled, false);
  assert.equal(h.requests.filter(request => request === "POST /api/v1/preflight/rerun").length, 1);
  assert.deepEqual(h.reports, []);
});

it("asks the workflow-scope read before a rerun again at the request when its first attempt gets no answer in time", async () => {
  const h = checksHarness("emergency-contact", { failingCheck: false, firstAttempt: { "/api/v1/bootstrap": "silent" } });
  await h.client.readProfileSession();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  await mount(h.client, "emergency-contact");
  await act(async () => { await vi.advanceTimersByTimeAsync(SETTINGS_READ_DEADLINE_MS + 250); });
  await settle();
  assert.equal(h.requests.filter(request => request === "GET /api/v1/bootstrap").length, 2);
  assert.equal(checksUnavailable(), false, document.body.textContent ?? "");
  assert.equal(document.querySelector<HTMLButtonElement>("[data-checks-start]")?.disabled, false);
  assert.equal(h.requests.filter(request => request === "POST /api/v1/preflight/rerun").length, 1);
  assert.deepEqual(h.reports, []);
});

it("asks the settings and workflow-scope reads again at the request after a lost connection and reports nothing", async () => {
  const h = checksHarness("emergency-contact", { failingCheck: false, firstAttempt: { "/api/v1/settings/editable": "lost", "/api/v1/bootstrap": "lost" } });
  await h.client.readProfileSession();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  await mount(h.client, "emergency-contact");
  await act(async () => { await vi.advanceTimersByTimeAsync(250); });
  await settle();
  assert.equal(checksUnavailable(), false, document.body.textContent ?? "");
  assert.equal(document.querySelector<HTMLButtonElement>("[data-checks-start]")?.disabled, false);
  assert.equal(h.requests.filter(request => request === "GET /api/v1/settings/editable").length, 2);
  assert.equal(h.requests.filter(request => request === "GET /api/v1/bootstrap").length, 2);
  assert.equal(h.requests.filter(request => request === "POST /api/v1/preflight/rerun").length, 1);
  assert.deepEqual(h.reports, []);
});

it("bounds a stalled rerun response, ignores its late completion and permits an explicit fresh check", async () => {
  const response = Promise.withResolvers<void>();
  const h = checksHarness("emergency-contact", { failingCheck: false, beforeRerun: () => response.promise });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    await mount(h.client, "emergency-contact");
    assert.equal(h.requests.filter(request => request === "POST /api/v1/preflight/rerun").length, 1);
    await act(async () => { await vi.advanceTimersByTimeAsync(PREFLIGHT_RERUN_DEADLINE_MS - 1); });
    assert.equal(document.querySelector<HTMLButtonElement>("[data-checks-start]")?.disabled, true);
    assert.ok(document.body.textContent?.includes("Checking"));
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    const recheck = checksRetry();
    assert.ok(recheck, document.body.textContent ?? "");
    assert.ok(checksUnavailable());
    assert.equal(document.querySelector<HTMLButtonElement>("[data-checks-start]")?.disabled, true);
    const reads = h.requests.filter(request => request === "GET /api/v1/preflight").length;
    await act(async () => { response.resolve(); });
    await settle();
    assert.ok(checksUnavailable());
    assert.equal(document.querySelector<HTMLButtonElement>("[data-checks-start]")?.disabled, true);
    assert.equal(h.requests.filter(request => request === "GET /api/v1/preflight").length, reads);
    await act(async () => { recheck.click(); });
    await settle();
    assert.equal(h.requests.filter(request => request === "POST /api/v1/preflight/rerun").length, 2);
    assert.equal(document.querySelector<HTMLButtonElement>("[data-checks-start]")?.disabled, false);
  } finally {
    await act(async () => { response.resolve(); });
    await settle();
  }
});

it.each(WORKFLOW_MODULES.map(module => module.descriptor.id))("lists the same four lines for %s while checking and once all checks passed", async workflowId => {
  const pending = Promise.withResolvers<void>();
  const h = checksHarness(workflowId, { failingCheck: false, beforeRead: () => pending.promise });
  await mount(h.client, workflowId);
  assert.deepEqual(sampleRows(), ["UCSD sign-in", "Browser tools", "Relay settings", "Other checks"]);
  assert.equal(document.querySelectorAll('[aria-label="Passed"]').length, 0);
  await act(async () => { pending.resolve(); });
  await settle();
  assert.deepEqual(sampleRows(), ["UCSD sign-in saved", "Browser tools", "Relay settings", "Other checks"]);
  assert.equal(document.querySelectorAll('[aria-label="Passed"]').length, 4);
});
