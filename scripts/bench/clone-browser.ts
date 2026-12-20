import { benchDirectory, buildBenchCheckout, launchBenchBackend, type ChildProcess } from "./profile-launch.js";
import { rmdirSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { BrowserContext, Page } from "playwright";
import type { OwnedBrowserProcess } from "../../src/backend/runtime/browser/native-browser.js";
import type { SeededSignin } from "./seeded-store-signin.js";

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
  workspace: string; profileId: string; signal: AbortSignal; seeded: SeededSignin | undefined;
} & ({ port: number } | { origin: string; existing: BrowserContext }), acceptBrowser: (browser: OwnedBrowserProcess) => void): Promise<BenchBrowserSession> {
  const { workspace, profileId, signal, seeded } = input;
  const origin = "origin" in input ? input.origin : `http://127.0.0.1:${String(input.port)}`;
  const port = "port" in input ? input.port : Number(new URL(input.origin).port);
  const { proof, sessionToken, resumeKey } = await signInBrowser({ origin, profileId, signal, seeded });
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
  await context.addInitScript(({ owner, key, value }) => {
    if (location.origin === owner && localStorage.getItem(key) === null) localStorage.setItem(key, value);
  }, { owner: origin, key: resumeKey, value: proof });
  return { workspace, port, sessionToken, context, page: context.pages()[0] ?? await context.newPage(), origin, signal };
}

async function signInBrowser({ origin, profileId, signal, seeded }: {
  origin: string; profileId: string; signal: AbortSignal; seeded: SeededSignin | undefined;
}) {
  const [{ createDashboardClient }, { operatorCredentials, resumeKey }] = await Promise.all([
    import("../../src/dashboard/client/index.js"), import("../profiles/copy-signin.js"),
  ]);
  let proof: string | undefined, sessionToken: string | undefined;
  const client = createDashboardClient({ baseUrl: origin, async fetchImpl(url, init) {
    const response = await fetch(url, { ...init, redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(60_000)]) });
    if (response.ok) sessionToken = response.headers.get("x-relay-session") ?? sessionToken;
    if (response.ok) proof = response.headers.get("x-relay-resume") ?? proof;
    return response;
  } });
  const before = await client.readProfileSession();
  if (before.state !== "active" && (before.state !== "signed-out" || before.signUpRequired === true || before.logoutIncomplete === true)) throw new Error("bench-browser-session-refused");
  const signedIn = await client.signInProfile(seeded ?? benchOperatorSignin(operatorCredentials()));
  if (signedIn.state !== "active") {
    const reason = signedIn.state === "refused" || signedIn.state === "error" ? signedIn.code : signedIn.state;
    throw new Error(`bench-browser-sign-in-refused: ${reason}`);
  }
  if (signedIn.profileId !== profileId) throw new Error("bench-browser-sign-in-profile-mismatch");
  if (signedIn.duoState !== "ready") throw new Error("bench-browser-sign-in-duo-unavailable");
  if (proof === undefined) throw new Error("bench-browser-sign-in-proof-missing");
  return { proof, sessionToken, resumeKey };
}

function benchOperatorSignin({ RELAY_EMAIL, RELAY_PASSWORD }: { RELAY_EMAIL: string; RELAY_PASSWORD: string }): SeededSignin {
  return { email: RELAY_EMAIL, password: RELAY_PASSWORD };
}

export { benchServeEnvironment } from "./profile-launch.js";

export async function withBenchBrowser<T>(input: {
  workspace: string; checkout: string; profileId: string; signal: AbortSignal; retainClone: () => void; probeSocket?: string;
  speed?: import("./speed-profile-session.js").SpeedSession;
  serveEntry?: string; serveExecArgv?: readonly string[]; seeded?: SeededSignin;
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
    return await use(await openBenchmarkBrowser({ ...target, profileId, signal: active, seeded }, owned => { browser = owned; }));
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
