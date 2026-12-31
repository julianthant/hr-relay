import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { chromium, type Response as BrowserResponse } from "playwright";
import { stageFastDuoExtension } from "../../src/backend/runtime/browser/fast-duo-extension.js";
import { PROFILE_ENROLLMENT_EXTENSION_MODE } from "../../src/models/config/duo-credential-store.js";
import { activeWorkspace, productionOrigin, statePath, workspaceProof } from "./production-session.js";
import type { TestDataCommandOutcome } from "../../src/backend/app/test-data/compose.js";
import { ExplainRunViewSchema } from "../../src/backend/runs/explain/explain-run.js";
import { PERSON_LOOKUP_CANARY } from "../../src/models/config/test-data.js";
import { StartPlanWireSchema } from "../../src/models/dashboard/start-plan.js";
import { CommandResultSchema, StartCommandRequestSchema } from "../../src/rules/commands/commands.js";
import { systemClock } from "../../src/rules/time/clock.js";

export interface ProductionReleaseTarget {
  tag: string;
  commit: string;
}

interface ProductionSmokeInput {
  checkout: string;
  origin: string;
  target: ProductionReleaseTarget;
  checkLookupSubject: () => Promise<TestDataCommandOutcome>;
  waitForReady: () => Promise<{ pid: string; proof: string }>;
  assertListener: (pid: string) => void;
  git: (...args: string[]) => string;
  stop: () => Promise<void>;
  signal?: AbortSignal;
  verifyCheckout?: () => void;
  complete?: () => Promise<void>;
}

const browserTimeoutMs = 10_000;
const checkoutProbeTimeoutMs = 60_000;
const lookupTimeoutMs = 5 * 60_000;
const checkoutChecks = ["Fast Duo files", "full Chromium launch", "workspace", "full Chromium shutdown"] as const;

export class ProductionSmokeError extends Error {
  constructor(readonly check: string) {
    super(`Production dashboard smoke failed at ${check}.`);
    this.name = "ProductionSmokeError";
  }
}

async function probe<T>(check: string, run: () => T | Promise<T>): Promise<T> {
  try { return await run(); }
  catch (error) { throw error instanceof ProductionSmokeError ? error : new ProductionSmokeError(check); }
}

function checkFastDuoFiles(checkout: string): void {
  const source = join(checkout, "fast-duo");
  const directory = mkdtempSync(join(tmpdir(), "relay-release-duo-"));
  try {
    stageFastDuoExtension(source, join(directory, "workflow"), "workflow");
    stageFastDuoExtension(source, join(directory, "enrollment"), PROFILE_ENROLLMENT_EXTENSION_MODE);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

export async function probeCheckoutBrowser(checkout: string, origin: string): Promise<string> {
  if (origin !== productionOrigin) throw new ProductionSmokeError("workspace");
  await probe("Fast Duo files", () => checkFastDuoFiles(checkout));
  const browser = await probe("full Chromium launch", () => chromium.launch({ channel: "chromium", headless: true, timeout: browserTimeoutMs }));
  try {
    return await probe("workspace", async () => {
      const context = await browser.newContext({ serviceWorkers: "block" });
      await context.route("**/*", route => {
        const request = route.request();
        return request.method() === "GET" && new URL(request.url()).origin === origin ? route.continue() : route.abort();
      });
      const page = await context.newPage();
      const openings: BrowserResponse[] = [];
      page.on("response", response => {
        if (response.url() === origin + statePath && response.frame() === page.mainFrame()) openings.push(response);
      });
      const root = `${origin}/`;
      const response = await page.goto(root, { timeout: browserTimeoutMs });
      if (response?.status() !== 200 || response.url() !== root || response.request().redirectedFrom() !== null) throw new Error("The workspace was unavailable.");
      await page.getByRole("complementary", { name: "Workspace", exact: true }).waitFor({ state: "visible", timeout: browserTimeoutMs });
      if (page.url() !== root || openings.length === 0) throw new Error("Missing workspace opening.");
      const proofs = new Set<string>();
      for (const opening of openings) {
        if (opening.request().redirectedFrom() !== null) throw new Error("Redirected workspace opening.");
        proofs.add(workspaceProof(await activeWorkspace({ status: opening.status(), json: () => opening.json() })));
      }
      if (proofs.size !== 1) throw new Error("The browser workspace changed.");
      return [...proofs][0];
    });
  } finally {
    await probe("full Chromium shutdown", () => browser.close());
  }
}

function runCheckoutProbe(checkout: string, origin: string, proof: string): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(join(checkout, "node_modules", ".bin", "tsx"), [join(checkout, "scripts", "release", "production-smoke.ts"), origin],
      { cwd: checkout, encoding: "utf8", timeout: checkoutProbeTimeoutMs }, (error, stdout) => {
        if (error === null && stdout === `passed ${proof}\n`) {
          resolve();
          return;
        }
        if (error === null && /^passed [a-f0-9]{64}\n$/u.test(stdout)) {
          reject(new ProductionSmokeError("workspace"));
          return;
        }
        reject(new ProductionSmokeError(checkoutChecks.find(check => stdout === `failed: ${check}\n`) ?? "release checkout probe"));
      });
  });
}

function probeUpdater(): string {
  return "no updater in this build";
}

export async function probeProductionPersonLookup(query: (path: string, body?: string) => Promise<Response>, signal?: AbortSignal): Promise<void> {
  const { workflowId, testSubject } = PERSON_LOOKUP_CANARY;
  const request = async (path: string, body?: unknown): Promise<unknown> => {
    signal?.throwIfAborted();
    const response = await query(`/api/v1/${path}`, body === undefined ? undefined : JSON.stringify(body));
    signal?.throwIfAborted();
    if (response.status !== 200) throw new Error("The dashboard refused the lookup request.");
    return response.json();
  };
  const runId = await probe("Person Lookup start", async () => {
    const plan = StartPlanWireSchema.parse(await request("start-plans", { workflowId, testSubject, submissions: [{}], dryRun: false }));
    if (plan.workflowId !== workflowId || plan.dryRun || plan.planned.length !== 1 || plan.refused.length !== 0) {
      throw new Error("The dashboard did not plan one ordinary Person Lookup.");
    }
    const command = StartCommandRequestSchema.parse({
      commandId: randomUUID(), family: "start", type: "start-run", source: "run-start",
      requestedBy: "local-operator", requestedAt: systemClock.now().toISOString(),
      target: { workflowId, startPlanId: plan.startPlanId, expectedVersion: plan.expectedVersion }, payload: plan.fingerprints,
    });
    const result = CommandResultSchema.parse(await request("commands", command));
    if (result.commandId !== command.commandId || result.state !== "applied" || result.workerStartup !== undefined) {
      throw new Error("The dashboard did not apply the Person Lookup start.");
    }
    const runs = result.affectedTargets.filter(target => target.family === "run");
    const run = runs[0];
    if (runs.length !== 1 || run === undefined) throw new Error("Person Lookup start did not return exactly one run.");
    return run.runId;
  });
  const deadline = systemClock.monotonicMs() + lookupTimeoutMs;
  const explainSchema = ExplainRunViewSchema.required({ writeSafetyCounts: true });
  while (systemClock.monotonicMs() < deadline) {
    const view = await probe("Person Lookup run evidence", async () => {
      const explained = explainSchema.parse(await request(`runs/${runId}/explain`));
      if (explained.runId !== runId || explained.workflowId !== workflowId || explained.dryRun) {
        throw new Error("The explain view does not identify this ordinary Person Lookup.");
      }
      return explained;
    });
    if (Object.values(view.writeSafetyCounts).some(count => count !== 0)) throw new ProductionSmokeError("Person Lookup write safety");
    if (view.state === "terminal") {
      if (view.outcome.state !== "present" || view.outcome.value !== "done") throw new ProductionSmokeError("Person Lookup terminal outcome");
      return;
    }
    if (view.pause !== undefined || !["queued", "claimed", "validating", "running"].includes(view.state)) {
      throw new ProductionSmokeError("Person Lookup did not reach completion");
    }
    await sleep(1000, undefined, { signal });
  }
  throw new ProductionSmokeError("Person Lookup completion timeout");
}

export async function probeProductionDashboard(input: ProductionSmokeInput, report: (message: string) => void): Promise<void> {
  const { assertListener, checkout, checkLookupSubject, complete, git, origin, signal, target, verifyCheckout, waitForReady, stop } = input;
  let updater: string;
  try {
    signal?.throwIfAborted();
    await probe("Person Lookup test-data check", async () => {
      if ((await checkLookupSubject()).exitCode !== 0) throw new Error("Person Lookup test data is unavailable.");
    });
    signal?.throwIfAborted();
    const { pid, proof } = await probe("dashboard startup", waitForReady);
    await probe("release checkout", () => {
      if (git("rev-parse", "--abbrev-ref", "HEAD") !== "HEAD"
        || git("rev-parse", "HEAD") !== target.commit
        || git("rev-parse", `refs/tags/${target.tag}^{commit}`) !== target.commit) {
        throw new Error("Production HEAD must be detached at the verified release tag.");
      }
      verifyCheckout?.();
    });
    signal?.throwIfAborted();
    await probe("spawned listener", () => assertListener(pid));
    await probe("release checkout probe", () => runCheckoutProbe(checkout, origin, proof));
    signal?.throwIfAborted();
    await probe("spawned listener", () => assertListener(pid));
    updater = await probe("updater", probeUpdater);
    await complete?.();
    signal?.throwIfAborted();
  } catch (error) {
    try { await stop(); }
    catch {
      const verdict = error instanceof ProductionSmokeError ? error.message : "Production dashboard smoke failed.";
      throw new Error(`${verdict} Dashboard shutdown could not be confirmed.`);
    }
    throw error;
  }
  report(`Production dashboard smoke passed (${updater}).`);
}

const entryPath = process.argv[1];
if (entryPath !== undefined && pathToFileURL(entryPath).href === import.meta.url) {
  const origin = process.argv[2];
  try {
    if (origin === undefined) throw new ProductionSmokeError("release checkout probe");
    const proof = await probeCheckoutBrowser(process.cwd(), origin);
    process.stdout.write(`passed ${proof}\n`);
  } catch (error) {
    process.stdout.write(error instanceof ProductionSmokeError ? `failed: ${error.check}\n` : "failed\n");
    process.exitCode = 1;
  }
}
