import { fork } from "node:child_process";
import { loadavg } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { DISPOSABLE_PROFILE_WORKSPACE_ENV, RUNTIME_PROFILE_ENV, workerBootstrapEnvironment } from "../../src/models/config/secrets.js";
import { systemClock } from "../../src/rules/time/clock.js";
import type { OwnedBrowserProcess } from "../../src/backend/runtime/browser/native-browser.js";
import type { Page } from "playwright";
import { CloneDashboardReadySchema } from "./footprint-serve.js";
import { checkpoints, idleSample, IncompleteTrialError, processSampler, settledSample, timeoutMs, type Sample } from "./footprint-processes.js";

export type Trial = { readyMs: number; backendReadyMs: number; startLoad: number[]; samples: Sample[]; failure?: string };

type TrialOptions = {
  workspace: string; profileId: string; logTarget: { runId: string; day: string };
  builtServe: string; entry: string; signal: AbortSignal; retainClone: () => void;
};

export function dashboardDayUrl(origin: string, day: string): URL {
  const url = new URL(origin);
  url.searchParams.set("day", day);
  return url;
}

async function readDashboard(page: Page, origin: string, target: { runId: string; day: string }): Promise<void> {
  const { CrossDateSearchPageSchema } = await import("../../src/models/dashboard/search.js");
  const { EditableSettingsWireSchema } = await import("../../src/models/dashboard/settings-editor.js");
  const responseFor = (path: string, parameter?: readonly [string, string]) => page.waitForResponse(response => {
    const url = new URL(response.url());
    return url.origin === origin && url.pathname === path && response.request().method() === "GET"
      && (parameter === undefined || url.searchParams.get(parameter[0]) === parameter[1]);
  }).then(response => {
    if (!response.ok()) throw new Error("footprint-dashboard-read-http-failed");
    return response;
  });
  const open = async (url: URL, topics: string) => {
    await Promise.all([
      responseFor("/events/v1", ["topics", topics]),
      page.goto(url.href, { waitUntil: "domcontentloaded" }),
    ]);
  };
  const url = dashboardDayUrl(origin, target.day);
  const dayTopic = `dashboard-day:${target.day}`;
  await open(url, dayTopic);
  await page.getByRole("region", { name: "Queue", exact: true }).locator("[data-queue-scroll]").waitFor();
  process.stderr.write("Queue read verified\n");

  url.searchParams.set("run", target.runId);
  await open(url, `${dayTopic},run:${target.runId}`);
  await page.getByRole("region", { name: "Selected run logs" }).getByRole("button", { name: "Search logs", exact: true }).waitFor();
  process.stderr.write("Logs read verified\n");

  await page.getByRole("button", { name: "Search", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Search Relay" });
  const searchField = dialog.getByRole("combobox", { name: "Search Relay" });
  const [search] = await Promise.all([
    responseFor("/api/v1/search", ["q", target.runId]),
    searchField.fill(target.runId),
  ]);
  if (!CrossDateSearchPageSchema.parse(await search.json()).results.some(result => result.runId === target.runId)) {
    throw new Error("footprint-dashboard-search-target-missing");
  }
  process.stderr.write("Search response verified; closing palette\n");
  await searchField.fill("");
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  process.stderr.write("Search read verified\n");

  const [settings] = await Promise.all([
    responseFor("/api/v1/settings/editable"),
    page.getByRole("button", { name: "Settings", exact: true }).press("Enter"),
  ]);
  EditableSettingsWireSchema.parse(await settings.json());
  await page.getByRole("navigation", { name: "Settings sections" }).waitFor();
  process.stderr.write("Settings read verified\n");
}

async function trialDependencies() {
  const { createDashboardClient } = await import("../../src/dashboard/client/index.js");
  const { operatorCredentials, resumeKey } = await import("../profiles/copy-signin.js");
  const { DEFAULT_BROWSER_LAUNCHER } = await import("../../src/backend/runtime/browser/native-browser.js");
  const { SHUTDOWN_BACKUP_WAIT_MS } = await import("../../src/backend/app/bootstrap/secure-env-bootstrap.js");
  const { FrontendBootstrapWireSchema } = await import("../../src/models/dashboard/bootstrap.js");
  const credentials = operatorCredentials();
  return { createDashboardClient, resumeKey, DEFAULT_BROWSER_LAUNCHER, SHUTDOWN_BACKUP_WAIT_MS, FrontendBootstrapWireSchema, credentials };
}

type TrialDependencies = Awaited<ReturnType<typeof trialDependencies>>;

function startBackend({ workspace, builtServe, entry, signal, retainClone }: TrialOptions, SHUTDOWN_BACKUP_WAIT_MS: number) {
  const built = builtServe !== "";
  const profile = "development";
  const ready = Promise.withResolvers<number>();
  const startLoad = loadavg(), start = systemClock.monotonicMs();
  const child = fork(built ? builtServe : fileURLToPath(entry), built ? [workspace] : ["--serve", workspace], {
    execArgv: built ? [] : ["--import", "tsx"], env: { ...workerBootstrapEnvironment(), [RUNTIME_PROFILE_ENV]: profile, [DISPOSABLE_PROFILE_WORKSPACE_ENV]: workspace },
    stdio: ["ignore", "ignore", "ignore", "ipc"],
  });
  const closed = new Promise<boolean>(resolve => child.once("close", (code, exitSignal) => resolve(code === 0 && exitSignal === null)));
  child.once("error", () => ready.reject(new Error("footprint-backend-start-failed")));
  const startup = AbortSignal.any([signal, AbortSignal.timeout(SHUTDOWN_BACKUP_WAIT_MS + timeoutMs)]);
  const expire = () => ready.reject(new Error("footprint-backend-readiness-timeout"));
  startup.addEventListener("abort", expire, { once: true });
  child.on("message", (message: unknown) => {
    const parsed = CloneDashboardReadySchema.safeParse(message);
    if (parsed.success) ready.resolve(parsed.data.port);
  });
  const stopped = new AbortController();
  void closed.then(() => stopped.abort(new Error("footprint-backend-exited")));
  const active = AbortSignal.any([signal, stopped.signal]);
  return { child, ready, closed, startup, expire, startLoad, start, active, retainClone, SHUTDOWN_BACKUP_WAIT_MS,
    dashboardDirectory: join(workspace, "dashboard-browser") };
}

type Backend = ReturnType<typeof startBackend> & { browser?: OwnedBrowserProcess };

async function shutdown({ startup, expire, child, browser, closed, SHUTDOWN_BACKUP_WAIT_MS, retainClone }: Backend) {
  startup.removeEventListener("abort", expire);
  if (child.exitCode === null && child.signalCode === null && child.pid !== undefined) child.kill("SIGTERM");
  const browserClosed = browser === undefined || await browser.stop(timeoutMs, true).then(() => true, () => false);
  const wait = new AbortController();
  const backendClosed = await Promise.race([closed, delay(SHUTDOWN_BACKUP_WAIT_MS + timeoutMs, false, { signal: wait.signal })]);
  wait.abort();
  if (!browserClosed || !backendClosed && child.pid !== undefined) {
    retainClone();
    throw new Error(!browserClosed ? "footprint-dashboard-Chromium-closure-unproved" : "footprint-backend-clean-shutdown-unproved");
  }
}

async function listen({ ready, closed, startup, expire, start, child }: Backend) {
  const port = await Promise.race([ready.promise, closed.then(() => { throw new Error("footprint-backend-closed-before-ready"); })]);
  startup.removeEventListener("abort", expire);
  const backendReadyMs = systemClock.monotonicMs() - start;
  const pid = z.int().positive().parse(child.pid);
  const origin = `http://127.0.0.1:${String(port)}`;
  return { backendReadyMs, pid, origin };
}

async function signIn({ createDashboardClient, credentials }: TrialDependencies, origin: string, active: AbortSignal, profileId: string) {
  let proof: string | undefined;
  const client = createDashboardClient({ baseUrl: origin, async fetchImpl(url, init) {
    const response = await fetch(url, { ...init, redirect: "error", signal: AbortSignal.any([active, AbortSignal.timeout(timeoutMs)]) });
    if (response.ok) proof = response.headers.get("x-relay-resume") ?? proof;
    return response;
  } });
  const before = await client.readProfileSession();
  if (before.state !== "signed-out" || before.signUpRequired === true || before.logoutIncomplete === true) {
    throw new Error("footprint-development-session-refused");
  }
  const signedIn = await client.signInProfile({ email: credentials.RELAY_EMAIL, password: credentials.RELAY_PASSWORD });
  if (signedIn.state !== "active" || signedIn.profileId !== profileId || signedIn.duoState !== "ready" || proof === undefined) {
    throw new Error("footprint-development-sign-in-refused");
  }
  return proof;
}

async function openWindow(deps: TrialDependencies, backend: Backend, origin: string, { profileId, logTarget }: TrialOptions) {
  const { DEFAULT_BROWSER_LAUNCHER, resumeKey, FrontendBootstrapWireSchema } = deps;
  const { dashboardDirectory, active, start } = backend;
  const proof = await signIn(deps, origin, active, profileId);
  const context = await DEFAULT_BROWSER_LAUNCHER.launch({
    profileDirectory: dashboardDirectory, headless: false, nativeOnly: true,
    extensionDirectory: "", acceptDownloads: false, downloadsPath: dashboardDirectory,
    viewport: { width: 1280, height: 800 }, timeoutMs, ownedProcess: owned => { backend.browser = owned; },
  });
  context.setDefaultTimeout(timeoutMs);
  await context.route("**/*", route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  await context.routeWebSocket(/.*/u, socket => {
    if (new URL(socket.url()).origin === origin.replace("http:", "ws:")) socket.connectToServer();
    else void socket.close({ code: 1008 });
  });
  await context.addInitScript(({ owner, key, value }) => {
    if (location.origin === owner && localStorage.getItem(key) === null) localStorage.setItem(key, value);
  }, { owner: origin, key: resumeKey, value: proof });
  const page = context.pages()[0] ?? await context.newPage();
  let browserFailure: string | undefined;
  page.on("crash", () => { browserFailure = "footprint-dashboard-page-crashed"; });
  page.on("pageerror", () => { browserFailure ??= "footprint-dashboard-page-error"; });
  const [bootstrap] = await Promise.all([
    page.waitForResponse(response => new URL(response.url()).pathname === "/api/v1/bootstrap" && response.ok()),
    page.waitForResponse(response => new URL(response.url()).pathname === "/events/v1" && response.ok()),
    page.goto(dashboardDayUrl(origin, logTarget.day).href, { waitUntil: "domcontentloaded", timeout: timeoutMs }),
  ]);
  FrontendBootstrapWireSchema.parse(await bootstrap.json());
  await page.getByRole("complementary", { name: "Workspace" }).waitFor();
  const readyAt = systemClock.monotonicMs();
  const readyMs = readyAt - start;
  process.stderr.write("Dashboard ready; starting the 120-second idle window\n");
  return { page, readyAt, readyMs, context, origin, get failure() { return browserFailure; } };
}

function assertWindow({ failure, context, page, origin }: Awaited<ReturnType<typeof openWindow>>) {
  if (failure !== undefined) throw new IncompleteTrialError(failure);
  if (context.pages().length !== 1 || page.isClosed() || new URL(page.url()).origin !== origin) {
    throw new IncompleteTrialError("footprint-dashboard-window-lost");
  }
}

export async function trial(options: TrialOptions): Promise<Trial> {
  const deps = await trialDependencies();
  const backend = startBackend(options, deps.SHUTDOWN_BACKUP_WAIT_MS);
  const { startLoad, active, dashboardDirectory } = backend;
  const { workspace, logTarget } = options;
  try {
    const { backendReadyMs, pid, origin } = await listen(backend);
    const dashboard = await openWindow(deps, backend, origin, options);
    const { page, readyAt, readyMs } = dashboard;
    const sample = processSampler(pid, dashboardDirectory, workspace, () => assertWindow(dashboard));
    const samples: Sample[] = [];
    try {
      samples.push(await idleSample(sample, readyAt, active));
      process.stderr.write("Idle sample captured; opening dashboard reads\n");
      await readDashboard(page, origin, logTarget);
      const idleUntil = systemClock.monotonicMs() + 300_000;
      process.stderr.write("Dashboard reads complete; starting the five-minute idle window\n");
      samples.push(await settledSample(sample, checkpoints[1], active));
      await delay(Math.max(0, idleUntil - systemClock.monotonicMs()), undefined, { signal: active });
      samples.push(await settledSample(sample, checkpoints[2], active));
    } catch (error) {
      if (!(error instanceof IncompleteTrialError)) throw error;
      return { readyMs, backendReadyMs, startLoad, samples, failure: error.message };
    }
    return { readyMs, backendReadyMs, startLoad, samples };
  } finally {
    await shutdown(backend);
  }
}
