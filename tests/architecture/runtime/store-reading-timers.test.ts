import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { describe, it } from "vitest";
import { createGuardProgram } from "../../support/helpers/caching-compiler-host.js";
import { REPO_ROOT, repoRelative, walkFiles } from "../support/helpers/guard-files.js";
import {
  callable, declarationOf, findRepeatedTimeouts, includeForwardingSites, isLoop, registrationKind, timerSite,
} from "./timer-registration.js";

const reviewed = new Map([
  ["src/backend/app/composition/dashboard/timeline.ts#timelineTimer", "Refreshes the read model and checks timeline and worker change-log revisions."],
  ["src/backend/app/composition/dashboard/timeline.ts#diagnosticRetentionTimer", "Enforces daily diagnostic and timeline retention."],
  ["src/backend/app/composition/dashboard/notifications.ts#timer", "Checks notification source revisions and storage health deadlines."],
  ["src/backend/runtime/scheduling/timeout-deadline-scheduler.ts#arm", "Rearms long waits against the original monotonic deadline without reading storage."],
  ["src/backend/runtime/settings/settings-runtime.ts#timer", "Checks settings and run activity revisions for keep-awake."],
  ["src/backend/app/composition/dashboard/settings.ts#timer", "Checks the clock's fiscal year for the rollover while Settings rows have subscribers."],
  ["src/backend/runtime/workers/worker-loop.ts#tick", "Renews the active worker claim while its run is in progress."],
  ["src/backend/runtime/workers/worker-loop.ts#observeWork", "Checks the active run for pause and cancellation requests."],
  ["src/backend/runtime/workers/worker-loop.ts#handle", "Spaces worker claim attempts while the worker is idle or backing off."],
  ["src/backend/runtime/workers/worker-loop.ts#startHeartbeat", "Arms the initial claim heartbeat for each claimed run."],
  ["src/backend/runtime/execution/run-execution-task.ts#handle", "Spaces task retries during workflow execution."],
  ["src/backend/runtime/execution/run-execution-task.ts#deadline", "Enforces the immutable task deadline for each invocation."],
  ["src/backend/runtime/workers/worker-pool.ts#observeExit", "Bounds OS exit observation for each worker during drain."],
  ["src/backend/runtime/workers/worker-pool-idle.ts#refreshIdleTimers", "Checks for queued work at the last runnable worker's five-minute idle deadline before releasing it."],
  ["src/backend/runtime/workers/worker-pool.ts#deadline", "Bounds the stop message send while a worker exits during drain."],
  ["src/backend/runtime/workers/worker-pool.ts#window", "Waits briefly for exit after a closed worker channel during drain."],
  ["src/backend/runtime/workers/worker-pool.ts#escalate (timeouts.gracefulMs)", "Bounds the graceful stop window during worker drain."],
  ["src/backend/runtime/workers/worker-pool.ts#escalate (timeouts.sigtermMs)", "Bounds the SIGTERM window before the final worker stop escalation."],
  ["src/backend/runtime/workers/worker-sessions.ts#handle", "Bounds closure of each pending browser acquisition during worker shutdown."],
  ["src/backend/runtime/browser/browser-session-factory.ts#timer", "Spaces exclusive-session lease acquisition attempts."],
  ["src/backend/runtime/browser/shared-browser-host.ts#timer", "heartbeat at most five seconds apart, within half the acquisition budget, only while waiting for another worker; no storage reads"],
  ["src/backend/runtime/gates/duo-ceremony-gate.ts#handle", "Spaces acquisition attempts for a held Duo ceremony lease."],
  ["src/backend/transports/http/subscriptions/stream-sync-rows.ts#cancel", "Retries synchronous row reads while subscribers are owed a value."],
  ["src/backend/transports/http/subscriptions/stream-run-panel.ts#cancelTimer", "Retries run-panel reads after a retryable failure."],
  ["src/backend/transports/http/subscriptions/stream-run-panel.ts#begin", "Bounds the run-panel read started on each retry."],
  ["src/backend/transports/http/subscriptions/stream-sync-rows.ts#cancelDeadline", "Bounds a sync row read whose source answers later, from a lane."],
  ["src/backend/app/composition/dashboard/assistant.ts#timer", "Reclaims expired conversation history."],
  ["src/backend/app/composition/dashboard/dashboard-http.ts#watchTimer", "Reconciles assistant run watches after the selected authority tables change."],
  ["src/backend/storage/maintenance/session-backups.ts#start", "Checks whether the authority generation needs a session backup."],
  ["src/backend/runs/lifecycle/application-lifecycle.ts#observeQuit", "Waits for run custody to settle after the operator requests quit."],
  ["src/backend/logs/loop-delay.ts#timer", "Samples the event-loop delay histogram."],
  ["src/backend/storage/sqlite/dashboard-read-checkpoint-host.ts##scheduleRetry", "Spaces WAL checkpoint retries until the WAL resets or the read host closes."],
  ["src/backend/processing/providers/nominatim-owner.ts#wait", "Waits for the provider's rate-limit slot."],
  ["src/backend/processing/providers/nominatim-owner.ts#stop", "Waits for the provider queue to drain during shutdown."],
  ["src/backend/runtime/browser/onboarding-duo-provider.ts#timedOut", "Bounds each Duo screen capture used by the browser observation loop."],
  ["src/backend/runtime/browser/onboarding-duo-provider.ts#close", "Bounds the memoized Duo session close reached from the browser poll."],
  ["src/backend/runtime/browser/onboarding-duo-provider.ts#waitForManualUcsdSignIn", "Waits for the Duo sign-in page within its deadline."],
  ["src/backend/runtime/browser/onboarding-duo-provider.ts#enrollCopy", "Waits for the Duo key-enrollment receipt."],
  ["src/backend/systems/browser-shared/ucsd-sso.ts#observeDuoTerminalRefusal", "Watches browser frames during the admitted Duo wait."],
  ["src/backend/systems/browser-shared/authenticated-application.ts#timer", "Bounds each settle step while a login waits for a proved landing."],
  ["src/backend/systems/kuali/driver/interpreter.ts#lookupActionList", "Waits for the Kuali Action List to render the filtered links."],
  ["src/backend/systems/new-kronos/driver/interpreter.ts#tick", "Spaces bounded New Kronos UI probes."],
  ["src/backend/systems/new-kronos/session.ts#verifyNewKronosAuthenticatedApplication", "Waits for evidence that the New Kronos landing is complete."],
]);

function collectTimers(source: ts.SourceFile, checker: ts.TypeChecker) {
  const calls: ts.CallExpression[] = [];
  const intervals: ts.CallExpression[] = [];
  const timeouts = new Map<ts.CallExpression, number>();
  const injected = new Map<ts.Declaration, ts.Expression>();
  const loops: ts.Node[] = [];
  function collect(node: ts.Node): void {
    if (isLoop(node)) loops.push(node);
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken
      && ts.isPropertyAccessExpression(node.left) && node.left.expression.kind === ts.SyntaxKind.ThisKeyword
      && ts.isBinaryExpression(node.right) && node.right.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken) {
      const property = declarationOf(node.left, checker);
      if (property !== undefined) injected.set(property, node.right.right);
    }
    if (ts.isCallExpression(node)) {
      calls.push(node);
      const kind = registrationKind(node.expression, checker);
      if (kind === "setInterval") intervals.push(node);
      if (kind === "setTimeout") timeouts.set(node, 0);
    }
    ts.forEachChild(node, collect);
  }
  collect(source);
  return { calls, intervals, timeouts, injected, loops };
}

function schedulerMethod(declaration: ts.Declaration | undefined, scheduler: ts.SourceFile, browserScheduler: ts.SourceFile): boolean {
  return declaration !== undefined && ts.isMethodSignature(declaration)
    && declaration.name.getText() === "schedule" && ts.isInterfaceDeclaration(declaration.parent)
    && ((declaration.getSourceFile() === scheduler && declaration.parent.name.text === "MonotonicDeadlineScheduler")
      || (declaration.getSourceFile() === browserScheduler && declaration.parent.name.text === "BrowserDeadlineScheduler"));
}

function recurringTimers(
  source: ts.SourceFile, checker: ts.TypeChecker, scheduler: ts.SourceFile, browserScheduler: ts.SourceFile,
) {
  const { calls, intervals, timeouts, injected, loops } = collectTimers(source, checker);
  const callers = new Map<ts.Node, ts.CallExpression[]>();
  for (const call of calls) {
    const declaration = declarationOf(call.expression, checker);
    if (schedulerMethod(declaration, scheduler, browserScheduler)) {
      timeouts.set(call, 1);
      continue;
    }
    const fallback = declaration === undefined ? undefined : injected.get(declaration);
    const wrapper = callable(fallback ?? call.expression, checker);
    if (wrapper === undefined) continue;
    const sites = callers.get(wrapper);
    if (sites === undefined) callers.set(wrapper, [call]);
    else sites.push(call);
  }
  includeForwardingSites(timeouts, callers, checker);

  const repeated = findRepeatedTimeouts(timeouts, loops, checker);
  const registrations = [...intervals, ...calls.filter(call => repeated.has(call))]
    .map(call => ({ call, name: timerSite(call) }));
  return { registrations, timeouts };
}

function assertReviewedTimers(overlay: ReadonlyMap<string, string> = new Map()): void {
  const files = walkFiles(join(REPO_ROOT, "src/backend"))
    .filter(path => /\b(?:setInterval|setTimeout|schedule|MonotonicDeadlineScheduler)\b/u.test(overlay.get(path) ?? readFileSync(path, "utf8")));
  const program = createGuardProgram(files, {
    lib: ["lib.es2024.d.ts"], types: [], module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
  }, overlay);
  const checker = program.getTypeChecker();
  const scheduler = program.getSourceFile(join(REPO_ROOT, "src/backend/runtime/scheduling/deadline-scheduler.ts"));
  const browserScheduler = program.getSourceFile(join(REPO_ROOT, "src/backend/runtime/browser/native-browser.ts"));
  assert.ok(scheduler && browserScheduler, "Missing deadline scheduler contract source");
  const remaining = new Map(reviewed);
  const unreviewed: string[] = [];
  for (const path of files) {
    const source = program.getSourceFile(path);
    assert.ok(source, `Missing source for ${repoRelative(path)}`);
    const { registrations, timeouts } = recurringTimers(source, checker, scheduler, browserScheduler);
    for (const { call, name } of registrations) {
      const callbackIndex = timeouts.get(call);
      const delay = call.arguments[callbackIndex === 1 ? 0 : 1];
      const label = registrations.some(other => other.call !== call && other.name === name) && delay !== undefined
        ? `${name} (${delay.getText()})` : name;
      const site = `${repoRelative(path)}#${label}`;
      if (remaining.delete(site)) continue;
      const line = source.getLineAndCharacterOfPosition(call.getStart(source)).line + 1;
      unreviewed.push(`${site}:${String(line)} unreviewed recurring ${timeouts.has(call) ? "setTimeout" : "setInterval"}`);
    }
  }
  const violations = [...unreviewed, ...Array.from(remaining.keys(), site => `${site} reviewed timer no longer found`)];
  assert.ok(violations.length === 0, violations.join("\n"));
}

describe("backend store-reading timer boundary", () => {
  it("keeps recurring timer registrations at individually reviewed sites", () => {
    assertReviewedTimers();
  });

  it("reports planted store-reading intervals and repeating timeouts on a scratch overlay", () => {
    const file = "src/backend/app/composition/dashboard/timeline.ts";
    const path = join(REPO_ROOT, file);
    const candidate = `${readFileSync(path, "utf8")}
      export function plantedTimers(database: AuthorityDatabase) {
        const plantedInterval = setInterval(() => database.authority.timelineEvents.highWaterMark(), 1_000);
        const arm = () => setTimeout(() => tick(), 1_000);
        function tick() {
          database.authority.timelineEvents.highWaterMark();
          arm();
        }
        setTimeout(tick, 0);
        const refreshed = setTimeout(() => {
          database.authority.timelineEvents.highWaterMark();
          refreshed.refresh();
        }, 1_000);
        return plantedInterval;
      }

      export function plantedRearms(database: AuthorityDatabase) {
        const read = () => database.authority.timelineEvents.highWaterMark();
        function schedule(ms: number, task: () => void) { return setTimeout(task, ms); }
        const postpone = (ms: number, task: () => void) => schedule(ms, task);
        function wrapped() {
          read();
          postpone(1, wrapped);
        }
        class ArrowTimer {
          tick = () => { read(); setTimeout(this.tick, 1); };
        }
        const propertyTimer = {
          fire: () => { read(); setTimeout(propertyTimer.fire, 1); },
        };
        class BoundTimer {
          boundTick() { read(); setTimeout(this.boundTick.bind(this), 1); }
        }
        async function awaited() {
          read();
          await new Promise<void>(resolve => setTimeout(resolve, 1));
          return awaited();
        }
        function chained() {
          read();
          return new Promise<void>(resolve => setTimeout(resolve, 1)).then(chained);
        }
        return { wrapped, ArrowTimer, propertyTimer, BoundTimer, awaited, chained };
      }

      import nodeTimers from "node:timers";
      export function plantedTimerAliases(database: AuthorityDatabase, every = setInterval) {
        const read = () => database.authority.timelineEvents.highWaterMark();
        const { setInterval: interval } = globalThis;
        const defaultImport = nodeTimers.setInterval(read, 1);
        const destructured = interval(read, 1);
        const defaultParameter = every(read, 1);
        return { defaultImport, destructured, defaultParameter };
      }

      import type { MonotonicDeadlineScheduler } from "../../../runtime/scheduling/deadline-scheduler.js";
      export function plantedDeadline(database: AuthorityDatabase, input: Readonly<{ scheduler: MonotonicDeadlineScheduler }>) {
        const reschedule = () => {
          database.authority.timelineEvents.highWaterMark();
          input.scheduler.schedule(1, reschedule);
        };
        return reschedule;
      }
`;
    assert.throws(() => assertReviewedTimers(new Map([[path, candidate]])), (error: unknown) => {
      assert.ok(error instanceof assert.AssertionError);
      const escapedPath = file.replaceAll(".", "\\.");
      const expected = new RegExp([
        `^${escapedPath}#plantedInterval:\\d+ unreviewed recurring setInterval`,
        `${escapedPath}#defaultImport:\\d+ unreviewed recurring setInterval`,
        `${escapedPath}#destructured:\\d+ unreviewed recurring setInterval`,
        `${escapedPath}#defaultParameter:\\d+ unreviewed recurring setInterval`,
        `${escapedPath}#arm:\\d+ unreviewed recurring setTimeout`,
        `${escapedPath}#refreshed:\\d+ unreviewed recurring setTimeout`,
        `${escapedPath}#wrapped:\\d+ unreviewed recurring setTimeout`,
        `${escapedPath}#tick:\\d+ unreviewed recurring setTimeout`,
        `${escapedPath}#fire:\\d+ unreviewed recurring setTimeout`,
        `${escapedPath}#boundTick:\\d+ unreviewed recurring setTimeout`,
        `${escapedPath}#awaited:\\d+ unreviewed recurring setTimeout`,
        `${escapedPath}#chained:\\d+ unreviewed recurring setTimeout`,
        `${escapedPath}#reschedule:\\d+ unreviewed recurring setTimeout$`,
      ].join("\\n"), "u");
      assert.match(error.message, expected);
      process.stdout.write(`${error.message}\n`);
      return true;
    });
  });
});
