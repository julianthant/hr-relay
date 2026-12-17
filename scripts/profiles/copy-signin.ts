import { EventEmitter } from "node:events";
import { mkdirSync, realpathSync, statSync, writeSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Browser, BrowserContext, Page } from "playwright";
import { z } from "zod";
import { applicationDataWorkspace, disposableProfileWorkspace, rebuildRuntimeIsolation, runtimeProfile, useCopySigninFixtureWorkspace } from "../../src/backend/app/config/runtime-isolation.js";
import { probeOwnedViteServer } from "../../src/backend/app/host/local-vite-probe.js";
import { noSymlinkAncestry, statDirectory } from "../../src/backend/storage/configuration/credential-safe-file.js";
import { createDashboardClient, type DashboardClient } from "../../src/dashboard/client/index.js";
import { BranchNameSchema, RuntimeProfileSchema, runtimeProfiles } from "../../src/models/config/define-runtime-isolation.js";
import type { CopyDuoScreen } from "../../src/models/profiles/profile.js";
import type { PublicProfileState } from "../../src/models/profiles/public-profile.js";
import { systemClock } from "../../src/rules/time/clock.js";
import { runtimeBranch } from "../../src/backend/app/config/launch-workspace.js";
import { resolveCheckoutProfile, type CheckoutProfile } from "../dev/checkout-profile.js";
import { launchDashboard } from "../dev/dashboard.js";
import { CopySigninError, readCopySigninCredentials, type SignInCredentials } from "./copy-signin-credentials.js";
import { readSigninLaunch, type SigninLaunchShape } from "./copy-signin-launch.js";

const CopyProfileSchema = z.enum(["staging", "development"]);
type CopyProfile = z.infer<typeof CopyProfileSchema>;
export const stateRoute = "/api/v1/profile/state", resumeRoute = "/api/v1/profile/resume";
export const resumeKey = "relay.profile.resume";

function assertCopySigninReplay(profile: CopyProfile, fixtureWorkspace: string | undefined): void {
  if (profile !== "development" || runtimeProfile !== "development" || fixtureWorkspace !== undefined || disposableProfileWorkspace === undefined) {
    throw new CopySigninError("copy-signin-disposable-replay-required");
  }
}

const SIGNIN_USAGE = "Usage: tsx scripts/profiles/copy-signin.ts [branch] [--skip-queued-restore]";

export function parseCopySigninLaunch(argv: readonly string[], checkout = fileURLToPath(new URL("../..", import.meta.url))) {
  const skipQueuedRestore = argv.at(-1) === "--skip-queued-restore";
  const shape = readSigninLaunch(skipQueuedRestore ? argv.slice(0, -1) : argv);
  if (shape === undefined) throw new CopySigninError(SIGNIN_USAGE);
  const { profile, branch } = selectCopyProfile(shape, checkout);
  if (profile === undefined) throw new CopySigninError(SIGNIN_USAGE);
  if (skipQueuedRestore) assertCopySigninReplay(profile, shape.fixtureWorkspace);
  return { profile, branch, child: shape.child, fixtureWorkspace: shape.fixtureWorkspace, skipQueuedRestore };
}

function selectCopyProfile(shape: SigninLaunchShape, checkout: string): Partial<CheckoutProfile> {
  const named = CopyProfileSchema.safeParse(shape.named).data;
  if (!shape.fromCheckout) return { profile: named };
  if (shape.named !== undefined && named === undefined && !BranchNameSchema.safeParse(shape.named).success) throw new CopySigninError(SIGNIN_USAGE);
  let selected: CheckoutProfile;
  try { selected = resolveCheckoutProfile(checkout, named); }
  catch (error) { throw new CopySigninError(`copy-signin-checkout-refused: ${error instanceof Error ? error.message : String(error)}`); }
  const name = selected.branch?.binding.branch ?? selected.profile;
  if (shape.named !== undefined && shape.named !== name) throw new CopySigninError(`copy-signin-profile-mismatch: ${checkout} is ${name}`);
  return selected;
}

export function assertCopySigninTarget(profile: CopyProfile, workspace: string,
  ports: Readonly<{ backendPort: number; frontendPort: number; lockPort: number }>, branch: CheckoutProfile["branch"] = runtimeBranch): void {
  if (!CopyProfileSchema.safeParse(profile).success || (branch !== undefined && profile !== branch.binding.profile)) throw new CopySigninError("copy-signin-target-refused");
  const expected = branch?.binding ?? runtimeProfiles[profile];
  if (workspace !== (branch?.workspace ?? applicationDataWorkspace(undefined, profile)) || ports.backendPort !== expected.backendPort
    || ports.frontendPort !== expected.frontendPort || ports.lockPort !== expected.lockPort) {
    throw new CopySigninError("copy-signin-target-refused");
  }
  try {
    for (const path of [join(workspace, ".tracker", "control"), join(workspace, rebuildRuntimeIsolation.artifactRoot)]) {
      noSymlinkAncestry(path, new Map());
    }
  } catch { throw new CopySigninError("copy-signin-target-refused"); }
}

export function assertCopySigninFixture(profile: CopyProfile, workspace: string, temporary: string,
  liveRoots: readonly string[] = RuntimeProfileSchema.options.map(name => applicationDataWorkspace(undefined, name))): void {
  const within = (path: string, root: string) => path === root || path.startsWith(`${root}${sep}`);
  const canonical = (path: string) => { try { return realpathSync(path); } catch { return path; } };
  let real: string;
  try { real = realpathSync(workspace); } catch { throw new CopySigninError("copy-signin-target-refused"); }
  const identity = (path: string) => { try { const { dev, ino } = statSync(path, { bigint: true }); return `${String(dev)}:${String(ino)}`; } catch { return undefined; } };
  const live = new Set(liveRoots.map(identity).filter(id => id !== undefined));
  const ancestry = (path: string): string[] => dirname(path) === path ? [path] : [path, ...ancestry(dirname(path))];
  if (real !== workspace || ancestry(real).some(path => live.has(identity(path) ?? ""))
    || basename(workspace) !== runtimeProfiles[profile].namespace || !within(dirname(workspace), canonical(temporary))
    || liveRoots.some(root => within(workspace, canonical(root)) || within(workspace, root))) throw new CopySigninError("copy-signin-target-refused");
}

export function useCopySigninFixture(profile: CopyProfile, workspace: string): void {
  if (runtimeProfile !== profile) throw new CopySigninError("copy-signin-target-refused");
  assertCopySigninFixture(profile, workspace, tmpdir());
  useCopySigninFixtureWorkspace(workspace);
}

type ProfileDashboard = Pick<DashboardClient, "readProfileSession" | "resumeProfile" | "signInProfile" | "signUpProfile"
  | "openProfileOnboardingPortal" | "completeProfileOnboarding">;

async function resumeCopy(dashboard: ProfileDashboard): Promise<"resumed"> {
  const resumed = await dashboard.resumeProfile();
  if (resumed.state === "active" && resumed.duoState === "ready") return "resumed";
  throw new CopySigninError("copy-signin-resume-refused");
}

async function finishOnboarding(dashboard: ProfileDashboard, initial: Extract<PublicProfileState, { state: "onboarding" }>) {
  const { operationId, profileId } = initial;
  let state: PublicProfileState = initial.step === "duo" ? await dashboard.openProfileOnboardingPortal({ operationId }) : initial;
  if (state.state === "refused") throw new CopySigninError(`copy-signin-dashboard-refused ${state.code}`);
  if (state.state !== "onboarding" || state.step !== "ready" || state.operationId !== operationId || state.profileId !== profileId) {
    throw new CopySigninError("copy-signin-duo-unconfirmed");
  }
  state = await dashboard.completeProfileOnboarding({ operationId });
  if (state.state !== "active" || state.profileId !== profileId) throw new CopySigninError("copy-signin-finish-unconfirmed");
  return state;
}

export async function driveCopySignin(profile: CopyProfile, dashboard: ProfileDashboard,
  credentials: () => SignInCredentials): Promise<"resumed" | "signed in"> {
  try {
    let state = await dashboard.readProfileSession();
    if (state.state === "active" && state.duoState === "ready") return "resumed";
    if (state.state === "signed-out") {
      if (state.resumable === true) return await resumeCopy(dashboard);
      if (state.logoutIncomplete === true) throw new CopySigninError("copy-signin-logout-incomplete");
      const { RELAY_EMAIL: email, RELAY_PASSWORD: password, UCPATH_USERNAME: ucpathUsername, UCPATH_PASSWORD: ucpathPassword } = credentials();
      state = state.signUpRequired === true
        ? await dashboard.signUpProfile({ email, password, firstName: profile === "development" ? "Development" : "Staging", lastName: "Operator",
          ucpathUsername, ucpathPassword })
        : await dashboard.signInProfile({ email, password });
    }
    if (state.state === "onboarding") state = await finishOnboarding(dashboard, state);
    if (state.state === "refused") throw new CopySigninError(`copy-signin-dashboard-refused ${state.code}`);
    if (state.state !== "active" || state.duoState !== "ready") throw new CopySigninError("copy-signin-dashboard-refused");
    return "signed in";
  } catch (error) {
    if (error instanceof CopySigninError) throw error;
    throw new CopySigninError("copy-signin-dashboard-failed");
  }
}

export function formatCopyDuoScreens(screens: readonly CopyDuoScreen[]): string {
  return screens.map(({ stage, screen, frames, framesTruncated }) =>
    `duo ${stage}: ${screen} (frames: ${frames.join(", ") || "none"}${framesTruncated ? ", truncated" : ""})\n`).join("");
}

export function operatorCredentials(): SignInCredentials {
  return readCopySigninCredentials(join(homedir(), ".config", "relay", "operator-signin.env"));
}

async function runCopyBackend({ profile, fixtureWorkspace, skipQueuedRestore }: ReturnType<typeof parseCopySigninLaunch>): Promise<void> {
  if (process.send === undefined || !process.connected || runtimeProfile !== profile) throw new CopySigninError("copy-signin-profile-refused");
  if (fixtureWorkspace !== undefined) useCopySigninFixture(profile, fixtureWorkspace);
  assertCopySigninTarget(profile, applicationDataWorkspace(undefined, profile), rebuildRuntimeIsolation);
  const { captureBuildId } = await import("../../src/backend/runtime/build-id.js");
  captureBuildId();
  const { runSecureEnvironmentBootstrap } = await import("../../src/backend/app/bootstrap/secure-env-bootstrap.js");
  await runSecureEnvironmentBootstrap(["cli", "dashboard"], {
    copySignin: {
      profile,
      ...(skipQueuedRestore ? { skipQueuedRestore: true } : {}),
      credentials() {
        const { UCPATH_USERNAME: userId, UCPATH_PASSWORD: password } = operatorCredentials();
        return { userId, password };
      },
      phone() {
        writeSync(process.stdout.fd, "approve the Duo request on your phone\n");
        process.send?.({ type: "relay-copy-signin-phone" });
      },
      screens(screens) { process.send?.({ type: "relay-copy-signin-screens", screens }); },
    },
  });
}

export async function waitForFrontend(port: number, ownerNonce: string, signal: AbortSignal): Promise<void> {
  const deadline = systemClock.monotonicMs() + 30_000;
  while (!signal.aborted && systemClock.monotonicMs() < deadline) {
    const result = await probeOwnedViteServer({ port, ownerNonce, signal, clock: systemClock,
      deadlineMonotonicMs: Math.min(deadline, systemClock.monotonicMs() + 2000) });
    if (result.state === "owned") return;
    if (result.reason !== "probe-request-failed" && result.reason !== "probe-deadline-expired") break;
    await delay(100, undefined, { signal });
  }
  throw new CopySigninError("copy-signin-dashboard-not-owned");
}

export function copySigninLaunchOptions(headless: boolean) {
  return {
    headless, channel: "chromium" as const, acceptDownloads: false as const,
    args: ["--no-proxy-server", "--disable-features=PasswordManagerOnboarding,PasswordImport,PasswordManagerEnabled"],
    ...(headless ? {} : { viewport: null }),
  };
}

type BindableContext = { browser(): Pick<Browser, "bind" | "unbind"> | null };

export async function bindCopySigninBrowser(context: BindableContext, profile: string): Promise<string> {
  const browser = context.browser(), name = `relay-${profile}`;
  if (browser === null) throw new CopySigninError("copy-signin-bind-failed");
  const { endpoint } = await browser.bind(name, { host: "127.0.0.1", port: 0 });
  if (new URL(endpoint).hostname !== "127.0.0.1") {
    await browser.unbind();
    throw new CopySigninError("copy-signin-bind-failed");
  }
  process.stdout.write(`attach: playwright-cli attach ${name}\n`);
  return endpoint;
}

export async function handOverCopySignin(context: BrowserContext, page: Page,
  handover: Readonly<{ profile: string; origin: string; resumeProof: string; summary: string }>): Promise<string> {
  const { profile, origin, resumeProof, summary } = handover;
  await page.evaluate(({ origin, resumeKey, resumeProof }) => {
    if (location.origin !== origin) throw new Error("copy-signin-dashboard-not-owned");
    localStorage.setItem(resumeKey, resumeProof);
  }, { origin, resumeKey, resumeProof });
  await page.goto(origin);
  process.stdout.write(summary);
  return bindCopySigninBrowser(context, profile);
}

async function signInBrowser(context: BrowserContext, profile: CopyProfile, origin: string, session: { signal: AbortSignal; approvals: () => number; branch: CheckoutProfile["branch"] }) {
  const page = context.pages()[0] ?? await context.newPage();
  await page.goto(`${origin}${stateRoute}`);
  let proof = await page.evaluate(({ origin, resumeKey }) => {
    if (location.origin !== origin) throw new Error("copy-signin-dashboard-not-owned");
    return localStorage.getItem(resumeKey);
  }, { origin, resumeKey });
  const dashboard = createDashboardClient({ baseUrl: origin, async fetchImpl(input, init) {
    const url = new URL(input);
    if (url.origin !== origin || url.username || url.password) throw new CopySigninError("copy-signin-dashboard-not-owned");
    const headers = new Headers(init?.headers);
    if (proof !== null && (url.pathname === stateRoute || url.pathname === resumeRoute)) headers.set("x-relay-resume", proof);
    const response = await fetch(url, { ...init, headers, redirect: "error", signal: session.signal });
    if (response.ok) proof = response.headers.get("x-relay-resume") ?? proof;
    return response;
  } });
  const result = await driveCopySignin(profile, dashboard, operatorCredentials);
  await handOverCopySignin(context, page, { profile: session.branch?.binding.folder ?? profile, origin, resumeProof: z.string().min(1).parse(proof),
    summary: `${session.branch?.binding.branch ?? profile}: ${result} (${String(session.approvals())} Duo phone approvals)\n` });
}

async function openCopyDashboard({ profile, branch, fixtureWorkspace, skipQueuedRestore }: ReturnType<typeof parseCopySigninLaunch>): Promise<void> {
  if (fixtureWorkspace !== undefined) useCopySigninFixture(profile, fixtureWorkspace);
  const ports = branch?.binding ?? runtimeProfiles[profile], workspace = branch?.workspace ?? applicationDataWorkspace(undefined, profile);
  assertCopySigninTarget(profile, workspace, ports, branch);
  const origin = `http://127.0.0.1:${String(ports.frontendPort)}`;
  const ready = Promise.withResolvers<string>(), signals = new EventEmitter(), stop = new AbortController();
  let approvals = 0, context: BrowserContext | undefined, screens: readonly CopyDuoScreen[] = [];
  const finished = launchDashboard({ profile, branch, signals, copySignin: {
    backendEntry: fileURLToPath(import.meta.url),
    ...(fixtureWorkspace === undefined ? {} : { fixtureWorkspace }),
    ...(skipQueuedRestore ? { skipQueuedRestore: true } : {}),
    ready: ready.resolve,
    phone() { approvals = 1; },
    screens(seen) { screens = seen; },
  } }).finally(() => { stop.abort(); });
  const halt = () => { signals.emit("SIGTERM"); };
  process.on("SIGINT", halt);
  process.on("SIGTERM", halt);
  let dashboardStatus: number;
  try {
    const nonce = await Promise.race([ready.promise, finished.then(() => { throw new CopySigninError("copy-signin-dashboard-stopped"); })]);
    await waitForFrontend(ports.frontendPort, nonce, stop.signal);
    const browserDirectory = join(workspace, "copy-signin-browser");
    mkdirSync(browserDirectory, { mode: 0o700, recursive: true });
    statDirectory(browserDirectory, "copy sign-in browser", 0o700);
    const { chromium } = await import("playwright");
    context = await chromium.launchPersistentContext(browserDirectory, copySigninLaunchOptions(fixtureWorkspace !== undefined));
    const closed = new Promise<void>(resolve => { context?.once("close", () => { resolve(); }); });
    await signInBrowser(context, profile, origin, { signal: stop.signal, approvals: () => approvals, branch });
    await Promise.race([closed, finished]);
  } finally {
    try { await context?.close(); }
    finally {
      halt();
      dashboardStatus = await finished;
      process.removeListener("SIGINT", halt);
      process.removeListener("SIGTERM", halt);
      process.stdout.write(formatCopyDuoScreens(screens));
    }
  }
  if (dashboardStatus !== 0) throw new CopySigninError("copy-signin-dashboard-stopped");
}

const entryPath = process.argv[1];
if (entryPath !== undefined && pathToFileURL(entryPath).href === import.meta.url) {
  delete process.env.DEBUG;
  const args = process.argv.slice(2);
  try {
    const launch = parseCopySigninLaunch(args);
    if (launch.child) await runCopyBackend(launch);
    else await openCopyDashboard(launch);
  } catch (error) {
    process.stderr.write(`${error instanceof CopySigninError ? error.message : "copy-signin-failed"}\n`);
    if (args[0] === "--owned-backend") process.exit(1);
    process.exitCode = 1;
  }
}
