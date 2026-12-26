import { execFileSync, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, realpathSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { BrowserContext, Page } from "playwright";
import { applicationDataWorkspace, rebuildRuntimeIsolation } from "../../src/backend/app/config/runtime-isolation.js";
import { DEFAULT_BROWSER_LAUNCHER, type OwnedBrowserProcess } from "../../src/backend/runtime/browser/native-browser.js";
import { acquireEntrypointAdmission } from "../../src/backend/storage/admission/bootstrap-admission.js";
import { acquireRuntimeLifetimeLock } from "../../src/backend/storage/admission/lifetime-lock.js";
import { noSymlinkAncestry, statDirectory } from "../../src/backend/storage/configuration/credential-safe-file.js";
import { runtimeProfiles } from "../../src/models/config/define-runtime-isolation.js";
import { DEVELOPMENT_DEBUG_MIRROR_ENV, RUNTIME_PROFILE_ENV, workerBootstrapEnvironment } from "../../src/models/config/secrets.js";
import { DASHBOARD_LAUNCH_NONCE_ENV } from "../../src/models/dashboard/dashboard-frontend-owner.js";
import type { ProfileRegistryDocument } from "../../src/models/profiles/profile.js";
import { forceLauncherStop, leaveLauncherFiles, stopDeadline } from "../dev/launcher-stop.js";
import { checkedLocalAppData, onDevelopmentChildClose, spawnDevelopmentChild, stopDevelopmentChild } from "../dev/windows-launch.js";
import { branchEnvironment, resolveCheckoutProfile, type CheckoutProfile } from "../dev/checkout-profile.js";
import { assertCopySigninTarget, readCopyWorkspace, waitForFrontend } from "./copy-signin.js";
import { CopySigninError } from "./copy-signin-credentials.js";

const profile = "development";
const repository = fileURLToPath(new URL("../..", import.meta.url));

export function checkoutGit(checkout: string, args: readonly string[]): string {
  return execFileSync("git", ["-C", checkout, ...args], { env: workerBootstrapEnvironment(), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function developmentCopyCheckout(namedProfile: string | undefined) {
  if (namedProfile !== undefined && namedProfile !== profile && namedProfile !== "staging") {
    const selected = resolveCheckoutProfile(repository);
    if (selected.branch?.binding.branch !== namedProfile || checkoutGit(repository, ["status", "--porcelain"]) !== "") {
      throw new CopySigninError("copy-signin-profile-mismatch");
    }
    return { checkout: repository, branch: selected.branch };
  }
  return installedDevelopmentCheckout(namedProfile);
}

function installedDevelopmentCheckout(namedProfile: string | undefined) {
  const checkout = join(userInfo().homedir, "Projects", "hr-relay-dev");
  const commonDir = ["rev-parse", "--path-format=absolute", "--git-common-dir"];
  if (realpathSync(checkout) !== checkout || !lstatSync(join(checkout, ".git")).isFile()
    || checkoutGit(checkout, commonDir) !== checkoutGit(repository, commonDir)
    || checkoutGit(checkout, ["branch", "--show-current"]) !== ""
    || checkoutGit(checkout, ["status", "--porcelain"]) !== "") {
    throw new CopySigninError("copy-signin-headless-worktree-refused");
  }
  const { profile: branchProfile, branch } = resolveCheckoutProfile(checkout);
  if (branch !== undefined || branchProfile !== profile || namedProfile !== undefined && namedProfile !== branchProfile) {
    throw new CopySigninError(`copy-signin-profile-mismatch: ${checkout} is ${branchProfile}`);
  }
  return { checkout, branch };
}

type CopyTarget = Readonly<{ branch: CheckoutProfile["branch"]; ports: Readonly<{ backendPort: number; frontendPort: number; lockPort: number }>; workspace: string }>;

function copyTarget(branch: CheckoutProfile["branch"]): CopyTarget {
  if (branch === undefined) return { branch, ports: runtimeProfiles[profile], workspace: applicationDataWorkspace(undefined, profile) };
  return { branch, ports: branch.binding, workspace: branch.workspace };
}

export function headlessChildEnvironment(parent: NodeJS.ProcessEnv | undefined, branch: CheckoutProfile["branch"], nonce: string): NodeJS.ProcessEnv {
  const selected = workerBootstrapEnvironment(parent, { [RUNTIME_PROFILE_ENV]: profile, ...branchEnvironment(branch) });
  const root = process.platform === "win32" ? { LOCALAPPDATA: checkedLocalAppData(parent) } : {};
  return { ...selected, ...root, [DASHBOARD_LAUNCH_NONCE_ENV]: nonce, [DEVELOPMENT_DEBUG_MIRROR_ENV]: "1" };
}

function enrolledRow(registry: ProfileRegistryDocument) {
  const { profiles, activeProfileId, installationId } = registry;
  const row = profiles.length === 1 && (activeProfileId === null || profiles[0].profileId === activeProfileId) ? profiles[0] : undefined;
  if (row?.lifecycle !== "ready" || row.credentialState !== "saved" || row.duoState !== "ready" || (row.registration.onboardingCompletion === undefined && !row.registration.workspace)) {
    throw new CopySigninError("copy-signin-headless-enrollment-required");
  }
  return { row, installationId };
}

async function enrolledProfile({ branch, ports, workspace }: CopyTarget, beforeStart?: (profile: CopyProfile) => void) {
  assertCopySigninTarget(profile, workspace, ports, branch);
  const lock = await acquireRuntimeLifetimeLock(ports.lockPort);
  try {
    const admission = acquireEntrypointAdmission(workspace, "shared", lock);
    try {
      const { row, installationId } = enrolledRow(admission.readProfileRegistry());
      const machineRoot = join(workspace, rebuildRuntimeIsolation.stateRoot);
      const stateRoot = join(machineRoot, "profiles", row.profileId);
      if (admission.stateRoot !== machineRoot || !noSymlinkAncestry(stateRoot, new Map())) {
        throw new CopySigninError("copy-signin-headless-profile-root-refused");
      }
      const selected = { profileId: row.profileId, installationId, stateRoot };
      beforeStart?.(selected);
      return selected;
    } finally { admission.release(); }
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      const refused = new CopySigninError("copy-signin-headless-enrollment-required");
      refused.cause = error;
      throw refused;
    }
    throw error;
  } finally { await lock.close(); }
}

type CopyProfile = Readonly<{ profileId: string; installationId: string; stateRoot: string }>;

export interface HeadlessCopySession extends CopyProfile {
  readonly context: BrowserContext;
  readonly page: Page;
  readonly origin: string;
  readonly signal: AbortSignal;
}

export function dashboardProcesses(checkout: string, { branch, ports, workspace }: CopyTarget, parent?: AbortSignal) {
  const stop = new AbortController();
  const signal = parent === undefined ? stop.signal : AbortSignal.any([parent, stop.signal]);
  const nonce = randomBytes(32).toString("hex");
  const env = headlessChildEnvironment(undefined, branch, nonce);
  const children: { process: ChildProcess; ipc: boolean; closed: Promise<boolean>; fail: () => void }[] = [];
  return { checkout, ports, workspace, env, children, signal, stop, nonce, stopping: false, expired: false, closed: Promise.withResolvers<boolean>() };
}

type Processes = ReturnType<typeof dashboardProcesses>;

export function haltDashboard(processes: Processes) {
  const { children, closed } = processes;
  if (process.platform === "win32" && processes.stopping) return closed.promise;
  processes.stopping = true;
  for (const { process: child } of processes.children) {
    if (child.exitCode !== null || child.signalCode !== null) continue;
    stopDevelopmentChild(child, "SIGTERM", child.connected);
  }
  const completion = Promise.all(children.map(child => child.closed)).then(results => results.every(Boolean));
  if (process.platform !== "win32") return completion;
  const cancel = stopDeadline(process, interrupt => { void expireDashboard(processes, interrupt); });
  void completion.then(success => closed.resolve(!processes.expired && success));
  void closed.promise.then(cancel);
  return closed.promise;
}

async function expireDashboard(processes: Processes, interrupt: boolean) {
  const { children, workspace } = processes;
  processes.expired = true;
  const backend = children.find(child => child.ipc)?.process;
  const owned = children.map(child => child.process);
  const write = (message: string) => { process.stderr.write(`${message}\n`); };
  if (await forceLauncherStop(owned, backend, { workspace }, write) && !interrupt) return;
  await leaveLauncherFiles(owned, { workspace }, "profile files", write);
  for (const child of children) child.fail();
}

function stopped() {
  return new CopySigninError("copy-signin-headless-dashboard-stopped");
}

export function launch(processes: Processes, args: readonly string[], ipc = false) {
  const { checkout, env, stop, children } = processes;
  const child = spawnDevelopmentChild(process.execPath, args, { cwd: checkout, env, stdio: ipc ? ["inherit", "inherit", "inherit", "ipc"] : "inherit" });
  let failed = false;
  const { promise: closed, resolve } = Promise.withResolvers<boolean>();
  onDevelopmentChildClose(child, (code, childSignal) => {
    if (!processes.stopping) stop.abort(stopped());
    resolve(!processes.expired && !failed && (code === 0 || childSignal === "SIGTERM"));
  });
  if (process.platform === "win32") {
    child.on("error", () => {
      failed = true;
      stop.abort(stopped());
    });
  } else child.once("error", () => { stop.abort(stopped()); });
  children.push({ process: child, ipc, closed, fail: () => resolve(false) });
  return { child, closed };
}

async function startDashboard(processes: Processes, backendEntry: string, viteEntry: string, backendPreload?: URL) {
  const { signal, stop, nonce } = processes;
  signal.throwIfAborted();
  const preload = backendPreload === undefined ? [] : ["--import", backendPreload.href];
  const backend = launch(processes, ["--conditions=development", "--import", "tsx", ...preload, backendEntry, "--owned-backend", profile], true);
  const ready = Promise.withResolvers<void>();
  backend.child.on("message", (message: unknown) => {
    if (message === null || typeof message !== "object" || !("type" in message)) return;
    if (message.type === "hrauto-dashboard-ready") ready.resolve();
    if (message.type === "relay-copy-signin-phone") stop.abort(new CopySigninError("copy-signin-headless-enrollment-required"));
  });
  await Promise.race([ready.promise, backend.closed.then(() => { signal.throwIfAborted(); throw stopped(); })]);
  signal.throwIfAborted();
  launch(processes, [viteEntry, "--config", "vite.dashboard.config.ts"]);
  await waitForFrontend(processes.ports.frontendPort, nonce, signal);
}

async function openPage(context: BrowserContext, origin: string, selected: CopyProfile, { signal }: Processes) {
  await context.route("**/*", route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort("blockedbyclient"));
  await context.routeWebSocket(/.*/u, socket => {
    if (new URL(socket.url()).origin === origin.replace("http:", "ws:")) socket.connectToServer();
    else void socket.close({ code: 1008 });
  });
  const page = context.pages()[0] ?? await context.newPage();
  const state = await readCopyWorkspace(origin, signal);
  if (state.profileId !== selected.profileId || state.duoState !== "ready") throw new CopySigninError("copy-signin-headless-profile-changed");
  await page.goto(origin);
  if (new URL(page.url()).origin !== origin) throw new CopySigninError("copy-signin-headless-dashboard-refused");
  await page.getByRole("complementary", { name: "Workspace" }).waitFor({ timeout: 30_000 });
  return page;
}

function requireHead(checkout: string, head: string, expected: string) {
  if (head !== expected || checkoutGit(checkout, ["rev-parse", "HEAD"]) !== expected) {
    throw new CopySigninError("copy-signin-headless-sha-changed");
  }
}

function checkedCheckout(checkout: string, expectedSha?: string) {
  const head = checkoutGit(checkout, ["rev-parse", "HEAD"]);
  requireHead(checkout, head, expectedSha ?? head);
  const backendEntry = join(checkout, "scripts", "profiles", "copy-signin.ts");
  const viteEntry = join(checkout, "node_modules", "vite", "bin", "vite.js");
  if (realpathSync(backendEntry) !== backendEntry || realpathSync(viteEntry) !== viteEntry) throw new CopySigninError("copy-signin-headless-worktree-refused");
  return { backendEntry, viteEntry, head };
}

type HeadlessCopyOptions = {
  readonly signal?: AbortSignal;
  readonly beforeStart?: (profile: CopyProfile) => void;
  readonly expectedSha?: string;
  readonly backendPreload?: URL;
};

export async function withHeadlessCopySignin<T>(use: (session: HeadlessCopySession) => Promise<T>, options: HeadlessCopyOptions = {}, namedProfile?: string): Promise<T> {
  options.signal?.throwIfAborted();
  const { checkout, branch } = developmentCopyCheckout(namedProfile);
  const target = copyTarget(branch), { ports, workspace } = target;
  if (process.platform === "win32") checkedLocalAppData();
  const selected = await enrolledProfile(target, options.beforeStart);
  const { backendEntry, viteEntry, head } = checkedCheckout(checkout, options.expectedSha);
  const processes = dashboardProcesses(checkout, target, options.signal);
  const { signal, stop } = processes;
  const halt = () => { void haltDashboard(processes); };
  signal.addEventListener("abort", halt, { once: true });
  const interrupt = () => stop.abort(stopped());
  if (process.platform === "win32") process.once("SIGINT", interrupt);
  let browser: OwnedBrowserProcess | undefined;
  let context: BrowserContext | undefined;
  let result: T;
  let dashboardClosed: boolean;
  try {
    await startDashboard(processes, backendEntry, viteEntry, options.backendPreload);
    requireHead(checkout, head, head);
    const origin = `http://127.0.0.1:${String(ports.frontendPort)}`;
    const browserDirectory = join(workspace, "copy-signin-browser");
    mkdirSync(browserDirectory, { mode: 0o700, recursive: true });
    statDirectory(browserDirectory, "copy browser", 0o700);
    context = await DEFAULT_BROWSER_LAUNCHER.launch({
      profileDirectory: browserDirectory, headless: true, nativeOnly: true, disablePasswordManager: true,
      extensionDirectory: join(checkout, "fast-duo"), acceptDownloads: false, downloadsPath: browserDirectory,
      viewport: { width: 1280, height: 720 }, timeoutMs: 30_000, ownedProcess(child) { browser = child; },
    });
    context.once("close", () => { stop.abort(new CopySigninError("copy-signin-headless-browser-stopped")); });
    signal.throwIfAborted();
    const page = await openPage(context, origin, selected, processes);
    signal.throwIfAborted();
    result = await use({ context, page, origin, signal, ...selected });
    signal.throwIfAborted();
  } finally {
    signal.removeEventListener("abort", halt);
    try { await browser?.stop(30_000, context === undefined ? undefined : true); }
    finally {
      try { dashboardClosed = await haltDashboard(processes); }
      finally { process.off("SIGINT", interrupt); }
    }
  }
  if (!dashboardClosed) throw stopped();
  return result;
}
