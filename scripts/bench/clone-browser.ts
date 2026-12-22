import { benchDirectory, buildBenchCheckout, launchBenchBackend, type ChildProcess } from "./profile-launch.js";
import { rmdirSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { BrowserContext, Page } from "playwright";
import type { OwnedBrowserProcess } from "../../src/backend/runtime/browser/native-browser.js";

export interface BenchBrowserSession {
  readonly workspace: string;
  readonly port: number;
  readonly context: BrowserContext;
  readonly page: Page;
  readonly origin: string;
  readonly signal: AbortSignal;
  readonly sessionToken?: string;
}

export async function withBenchmarkCheckout<T>(sha: string, use: (checkout: string) => Promise<T>): Promise<T> {
  const { checkoutGit } = await import("../profiles/headless-copy-signin.js");
  const repository = process.cwd();
  checkoutGit(repository, ["cat-file", "-e", `${sha}:scripts/bench/clone-dashboard.ts`]);
  const directory = benchDirectory("relay-bench-code-");
  const checkout = join(directory, "checkout");
  try {
    checkoutGit(repository, ["worktree", "add", "--detach", checkout, sha]);
    try {
      buildBenchCheckout(checkout, false);
      return await use(checkout);
    } finally { checkoutGit(repository, ["worktree", "remove", "--force", checkout]); }
  } finally { rmdirSync(directory); }
}

export async function openBenchmarkBrowser(input: {
  workspace: string; profileId: string; signal: AbortSignal;
} & ({ port: number } | { origin: string; existing: BrowserContext }), acceptBrowser: (browser: OwnedBrowserProcess) => void): Promise<BenchBrowserSession> {
  const { workspace, profileId, signal } = input;
  const origin = "origin" in input ? input.origin : `http://127.0.0.1:${String(input.port)}`;
  const port = "port" in input ? input.port : Number(new URL(input.origin).port);
  const sessionToken = await openSession({ origin, profileId, signal });
  const { DEFAULT_BROWSER_LAUNCHER } = await import("../../src/backend/runtime/browser/native-browser.js");
  const directory = join(workspace, "dashboard-browser");
  const context = "existing" in input ? input.existing : await DEFAULT_BROWSER_LAUNCHER.launch({ headless: true, nativeOnly: true, timeoutMs: 60_000,
    profileDirectory: directory, downloadsPath: directory, acceptDownloads: false, extensionDirectory: "",
    viewport: { width: 1280, height: 800 }, ownedProcess: acceptBrowser });
  await context.route("**/*", route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  await context.routeWebSocket(/.*/u, socket => {
    if (new URL(socket.url()).origin === origin.replace("http:", "ws:")) socket.connectToServer();
    else void socket.close({ code: 1008 });
  });
  return { workspace, port, sessionToken, context, page: context.pages()[0] ?? await context.newPage(), origin, signal };
}

async function openSession({ origin, profileId, signal }: {
  origin: string; profileId: string; signal: AbortSignal;
}) {
  const { createDashboardClient } = await import("../../src/dashboard/client/index.js");
  let sessionToken: string | undefined;
  const client = createDashboardClient({ baseUrl: origin, async fetchImpl(url, init) {
    const response = await fetch(url, { ...init, redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(60_000)]) });
    if (response.ok) sessionToken = response.headers.get("x-relay-session") ?? sessionToken;
    return response;
  } });
  const workspaceState = await client.readProfileSession();
  if (workspaceState.state !== "active") {
    const reason = workspaceState.state === "refused" || workspaceState.state === "error" ? workspaceState.code : workspaceState.state;
    throw new Error(`bench-browser-workspace-refused: ${reason}`);
  }
  if (workspaceState.profileId !== profileId) throw new Error("bench-browser-workspace-profile-mismatch");
  if (workspaceState.duoState !== "ready") throw new Error("bench-browser-workspace-duo-unavailable");
  if (!sessionToken?.trim()) throw new Error("bench-browser-workspace-session-missing");
  return sessionToken;
}

export { benchServeEnvironment } from "./profile-launch.js";

export async function withBenchBrowser<T>(input: {
  workspace: string; checkout: string; profileId: string; signal: AbortSignal; retainClone: () => void; probeSocket?: string;
  speed?: import("./speed-profile-session.js").SpeedSession;
  serveEntry?: string; serveExecArgv?: readonly string[]; seeded?: true;
}, use: (session: BenchBrowserSession) => Promise<T>): Promise<T> {
  const { workspace, checkout, profileId, signal, retainClone, probeSocket, serveEntry = "idle-three-tab.ts", serveExecArgv = ["--import", "tsx"], seeded } = input;
  signal.throwIfAborted();
  const { child, ready, rejectReady } = launchBenchBackend({
    entry: isAbsolute(serveEntry) ? serveEntry : join(checkout, "scripts", "bench", serveEntry),
    args: ["--serve-clone", workspace, ...(probeSocket === undefined ? [] : [probeSocket])],
    cwd: checkout, execArgv: serveExecArgv, workspace, profile: "development", seeded: seeded !== undefined,
  });
  const stopped = new AbortController();
  const closed = new Promise<boolean>(resolve => {
    child.once("close", (code, exitSignal) => resolve(code === 0 && exitSignal === null));
    child.once("error", () => resolve(false));
  });
  void closed.then(() => stopped.abort(new Error("bench-browser-backend-closed")));
  const active = AbortSignal.any([signal, stopped.signal]);
  const startup = AbortSignal.any([active, AbortSignal.timeout(660_000)]);
  const expire = () => rejectReady(startup.reason);
  startup.addEventListener("abort", expire, { once: true });
  let browser: OwnedBrowserProcess | undefined;
  try {
    const target = await ready;
    await input.speed?.connected(child, active);
    return await use(await openBenchmarkBrowser({ ...target, profileId, signal: active }, owned => { browser = owned; }));
  } finally {
    startup.removeEventListener("abort", expire);
    await closeBenchBrowser({ child, closed, browser, retainClone });
  }
}

async function closeBenchBrowser({ child, closed, browser, retainClone }: {
  child: ChildProcess; closed: Promise<boolean>; browser: OwnedBrowserProcess | undefined; retainClone: () => void;
}): Promise<void> {
  if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
  const wait = new AbortController();
  const browserClosed = browser === undefined || await browser.stop(60_000, true).then(() => true, () => false);
  const backendClosed = await Promise.race([closed, delay(660_000, false, { signal: wait.signal })]);
  wait.abort();
  if (browserClosed && backendClosed) return;
  retainClone();
  throw new Error("bench-browser-closure-unproved");
}
