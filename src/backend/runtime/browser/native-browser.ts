import { observeProcessIdentity } from "../../storage/admission/process-identity.js";
import { browserOwnerArgument } from "./browser-owner.js";
import type { BrowserProfileProbeFactory, BrowserProfileProbeOptions } from "../../storage/browser-roots.js";
import { createTimeoutDeadlineScheduler } from "../scheduling/timeout-deadline-scheduler.js";
import { z } from "zod";
import { createWindowsJob, spawnInWindowsJob, WindowsBrowserContainmentError } from "../windows-job.js";
import { spawn } from "node:child_process";
import { Readable, Writable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import type { BrowserContext, ConnectOverCDPTransport } from "playwright";
import type { Clock } from "../../../rules/time/clock.js";
import { BrowserSessionClosureUnprovedError, BrowserProfileStillClosingError, type BrowserSessionCloseReason } from "../../../workflow-kit/session.js";
import { ERROR_CATALOG } from "../../../models/failures/error-catalog.js";
import { AuthoritySourceClosureUnprovedError, createBrowserSourceRecovery, retainAuthoritySourceClosure } from "../../storage/source-closure.js";
import { installNativeSsoGuard } from "../../systems/browser-shared/ucsd-sso-guard.js";
import { fitNativeWindow } from "./native-viewport.js";
import { createSharedCdpPipe } from "./shared-cdp-pipe.js";

export class BrowserLaunchUncertainError extends BrowserSessionClosureUnprovedError {
  constructor(errors: readonly unknown[], message: string, options?: ErrorOptions) {
    super(errors, message, options); this.name = "BrowserLaunchUncertainError";
  }
}

export function hasUncertainBrowserLaunch(error: unknown): boolean {
  const pending = [error], seen = new Set<unknown>();
  while (pending.length > 0) {
    const value = pending.pop(); if (seen.has(value)) continue; seen.add(value);
    if (value instanceof BrowserLaunchUncertainError) return true;
    if (value instanceof Error) pending.push(value.cause);
    if (value instanceof AggregateError) { const errors: readonly unknown[] = value.errors; pending.push(...errors); }
  }
  return false;
}

export class NativeBrowserClosureUnprovedError extends AuthoritySourceClosureUnprovedError {
  readonly code = "BROWSER_CLOSURE_UNPROVED";
  constructor(errors: readonly unknown[]) { super(errors); this.name = "NativeBrowserClosureUnprovedError"; this.message = ERROR_CATALOG.BROWSER_CLOSURE_UNPROVED.text; }
}

export interface BrowserDeadlineScheduler {
  schedule(deadlineMonotonicMs: number, onDeadline: () => void): { cancel: () => void };
}

export interface PersistentContextLauncher {
  launch(input: Readonly<{
    profileDirectory: string;
    headless: boolean;
    extensionDirectory: string;
    acceptDownloads: boolean;
    downloadsPath: string;
    viewport: Readonly<{ width: number; height: number }> | null;
    timeoutMs?: number;
    nativeOnly?: true;
    disablePasswordManager?: true;
    ownedProcess?: (process: OwnedBrowserProcess) => void;
    sharedPipe?: (pipe: ReturnType<typeof createSharedCdpPipe>) => void;
  }>): Promise<BrowserContext>;
}

export interface OwnedBrowserProcess {
  exited(): boolean;
  onExit(callback: () => void): void;
  stop(timeoutMs: number, graceful?: true): Promise<void>;
}

const PROFILE_IN_USE_MESSAGES = ["Failed to create a ProcessSingleton for your profile directory.", "Opening in existing browser session."] as const;
const BROWSER_CLOSE_MESSAGE_ID = -(2 ** 31);

export class ChromiumSpawnRefusedError extends Error {
  constructor(cause: unknown) {
    super("DUO_SETUP_OPEN_FAILED", { cause }); this.name = "ChromiumSpawnRefusedError";
  }
}

function ownerArguments(directory: string) {
  if (process.platform !== "darwin" && process.platform !== "linux") return [];
  const owner = observeProcessIdentity(process.pid);
  if (owner.state !== "alive") throw new NativeBrowserClosureUnprovedError([]);
  return [browserOwnerArgument(process.pid, owner.identity.startToken, directory)];
}

export function spawnBrowserProcess(command: string, args: string[], shared: boolean) {
  const launch = () => spawn(command, args,
    { stdio: ["ignore", "ignore", "pipe", "pipe", "pipe"], windowsHide: false, detached: process.platform !== "win32" });
  const job = process.platform === "win32" && shared ? spawnInWindowsJob(createWindowsJob(), launch, "browser") : undefined;
  return { child: job?.child ?? launch(), job };
}

function spawnOwnedChromium(input: Parameters<PersistentContextLauncher["launch"]>[0], chromium: typeof import("playwright").chromium) {
  try {
    const timeoutMs = z.number().positive().parse(input.timeoutMs);
    const browser = spawnBrowserProcess(chromium.executablePath(), ["--remote-debugging-pipe", ...ownerArguments(input.profileDirectory),
      `--user-data-dir=${input.profileDirectory}`, "--no-first-run", "--no-default-browser-check", "--no-sandbox",
      "--enable-automation", "--enable-unsafe-extension-debugging", "--disable-dev-shm-usage",
      "--disable-background-networking", "--disable-component-update", "--disable-component-extensions-with-background-pages", "--disable-breakpad", "--disable-sync", "--disable-default-apps",
      "--no-service-autorun", "--password-store=basic", "--use-mock-keychain",
      "--disable-features=PasswordManagerOnboarding,PasswordImport,PasswordManagerEnabled",
      ...(input.nativeOnly ? ["--disable-extensions"] : [`--disable-extensions-except=${input.extensionDirectory}`, `--load-extension=${input.extensionDirectory}`]),
      ...(input.headless ? ["--headless=new", "--no-startup-window"] : ["--no-startup-window"])],
      input.sharedPipe !== undefined);
    return { ...browser, timeoutMs };
  } catch (error) {
    if (error instanceof WindowsBrowserContainmentError) throw new BrowserLaunchUncertainError([error], error.message, { cause: error });
    throw new ChromiumSpawnRefusedError(error);
  }
}

type OwnedLaunch = Parameters<PersistentContextLauncher["launch"]>[0];

function registerProcess(input: OwnedLaunch,
  { exit, startup, child, job }: { exit: Promise<void>; startup: { connecting?: Promise<BrowserContext> } } & Pick<ReturnType<typeof spawnOwnedChromium>, "child" | "job">,
  state: { exited: () => boolean; birthFailure: () => Error | undefined; processFailure: () => Error | undefined },
  prepareClose: (reject: (error: Error) => void) => ConnectOverCDPTransport) {
  input.ownedProcess?.(Object.freeze({ exited: () => state.exited() && (!job || job.closed()),
    onExit(callback: () => void) { void exit.then(callback); },
    async stop(deadlineMs: number, graceful?: true) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([(async () => {
          if (!state.exited() && state.birthFailure() === undefined) {
            if (graceful) {
              const context = await startup.connecting, browser = context?.browser();
              if (!browser) throw new Error("DUO_SETUP_STOP_FAILED");
              if (browser.isConnected()) {
                const refused = Promise.withResolvers<never>();
                prepareClose(refused.reject).send({ id: BROWSER_CLOSE_MESSAGE_ID, method: "Browser.close" });
                await Promise.race([exit, refused.promise]);
              }
            } else if (!child.kill("SIGKILL")) throw new Error("DUO_SETUP_STOP_FAILED", state.processFailure() === undefined ? undefined : { cause: state.processFailure() });
          }
          await exit;
          job?.reconcileExit();
          await Promise.allSettled([startup.connecting]);
        })(), new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error("DUO_SETUP_STOP_FAILED")), deadlineMs); })]);
      } finally { clearTimeout(timer); }
    } }));
}

function wireTransport(input: OwnedLaunch, transport: ConnectOverCDPTransport,
  { readPipe, writePipe }: { readPipe: Readable; writePipe: Writable }, refuseClose: () => void) {
  const decoder = new StringDecoder("utf8");
  const scoped = input.sharedPipe === undefined ? undefined : createSharedCdpPipe(transport);
  if (scoped !== undefined) input.sharedPipe?.(scoped);
  let pending = "";
  const disconnect = () => { setImmediate(() => transport.onclose?.("DUO_SETUP_TRANSPORT_CLOSED")); };
  writePipe.on("error", disconnect); readPipe.on("error", disconnect); readPipe.on("close", disconnect);
  readPipe.on("data", (data: Buffer) => {
    pending += decoder.write(data);
    for (let end = pending.indexOf("\0"); end !== -1; end = pending.indexOf("\0")) {
      const raw = pending.slice(0, end); pending = pending.slice(end + 1);
      let value: unknown;
      try { value = JSON.parse(raw); }
      catch { transport.close(); disconnect(); return; }
      if (typeof value !== "object" || value === null || Array.isArray(value)) { transport.close(); disconnect(); return; }
      if ("id" in value && value.id === BROWSER_CLOSE_MESSAGE_ID) {
        if ("error" in value) refuseClose();
        continue;
      }
      const message = value;
      setImmediate(() => transport.onmessage?.(message));
    }
  });
  return scoped;
}

async function connectContext(chromium: typeof import("playwright").chromium, transport: ConnectOverCDPTransport, timeoutMs: number, native: boolean) {
  const browser = await chromium.connectOverCDP(transport, { timeout: timeoutMs, noDefaults: true });
  const context = browser.contexts()[0];
  if (!context || browser.contexts().length !== 1) throw new Error("DUO_SETUP_OPEN_FAILED");
  const pipe = await browser.newBrowserCDPSession();
  await pipe.send("Browser.setDownloadBehavior", { behavior: "deny" });
  await pipe.detach();
  if (native) await installNativeSsoGuard(context);
  return context;
}

function chromiumTransport(writePipe: Writable, readPipe: Readable, failure: () => Error | undefined): ConnectOverCDPTransport {
  return {
    send(message) {
      const birthFailure = failure();
      if (birthFailure !== undefined) throw new Error("DUO_SETUP_OPEN_FAILED", { cause: birthFailure });
      writePipe.write(JSON.stringify(message) + "\0");
    },
    close() {
      writePipe.end();
      readPipe.destroy();
    },
  };
}

async function launchOwnedChromium(input: Parameters<PersistentContextLauncher["launch"]>[0]): Promise<BrowserContext> {
  const { chromium } = await import("playwright").catch((cause: unknown) => { throw new ChromiumSpawnRefusedError(cause); });
  const { child, timeoutMs, job } = spawnOwnedChromium(input, chromium);
  let exited = false, spawned = false, profileInUse = false, diagnosticTail = "";
  const closed = new Promise<void>(resolve => { child.once("close", () => resolve()); });
  child.stderr?.on("data", (data: Buffer) => {
    diagnosticTail = (diagnosticTail + data.toString("utf8")).slice(-512);
    if (PROFILE_IN_USE_MESSAGES.some(message => diagnosticTail.includes(message))) profileInUse = true;
  });
  let birthFailure: Error | undefined, processFailure: Error | undefined, closeRefused: ((error: Error) => void) | undefined;
  child.once("spawn", () => { spawned = true; });
  const startup: { connecting?: Promise<BrowserContext> } = {};
  const exit = new Promise<void>(resolve => {
    child.on("error", error => { if (!spawned && child.pid === undefined) birthFailure = error; else processFailure = error; });
    child.once("exit", () => { exited = true; resolve(); });
    child.once("close", () => { if (birthFailure !== undefined) { exited = true; resolve(); } });
  });
  registerProcess(input, { exit, startup, child, job }, { exited: () => exited, birthFailure: () => birthFailure, processFailure: () => processFailure },
    reject => {
      closeRefused = reject;
      return transport;
    });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = () => new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error("DUO_SETUP_OPEN_FAILED")), timeoutMs); });
  const stopped = () => exit.then(async () => { await closed; throw new Error(profileInUse ? PROFILE_IN_USE_MESSAGES[0] : "DUO_SETUP_OPEN_FAILED", birthFailure === undefined ? undefined : { cause: birthFailure }); });
  const writePipe = child.stdio?.[3], readPipe = child.stdio?.[4];
  if (!(writePipe instanceof Writable) || !(readPipe instanceof Readable)) {
    if (child.pid !== undefined) throw new Error("DUO_SETUP_OPEN_FAILED");
    return await Promise.race([stopped(), timeout()]).finally(() => clearTimeout(timer));
  }
  const transport = chromiumTransport(writePipe, readPipe, () => birthFailure);
  const scoped = wireTransport(input, transport, { readPipe, writePipe }, () => closeRefused?.(new Error("DUO_SETUP_STOP_FAILED")));
  startup.connecting = connectContext(chromium, scoped?.host ?? transport, timeoutMs, scoped === undefined);
  const timedOut = timeout();
  try {
    return await Promise.race([startup.connecting, stopped(), timedOut]);
  } catch (error) {
    try { await Promise.race([closed, timedOut]); }
    catch (closure) { throw new BrowserLaunchUncertainError([error, closure], "owned browser launch closure unproved", { cause: error }); }
    if (exited && profileInUse) throw new Error(PROFILE_IN_USE_MESSAGES[0], { cause: error });
    throw error;
  } finally { clearTimeout(timer); }
}

export const DEFAULT_BROWSER_LAUNCHER: PersistentContextLauncher = {
  async launch(input) {
    if (input.ownedProcess !== undefined) return launchOwnedChromium(input);
    const { chromium } = await import("playwright");
    const context = await chromium.launchPersistentContext(input.profileDirectory, {
      handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false,
      channel: "chromium",
      headless: input.headless,
      ...(input.timeoutMs === undefined ? {} : { timeout: input.timeoutMs }),
      acceptDownloads: input.acceptDownloads,
      downloadsPath: input.downloadsPath,
      viewport: input.viewport,
      args: [
        ...ownerArguments(input.profileDirectory),
        ...(input.nativeOnly === true ? ["--disable-extensions"] : [`--disable-extensions-except=${input.extensionDirectory}`, `--load-extension=${input.extensionDirectory}`]),
        ...(input.disablePasswordManager === true ? ["--disable-features=PasswordManagerOnboarding,PasswordImport,PasswordManagerEnabled"] : []),
      ],
    });
    if (!input.headless && input.viewport === null) {
      try { await fitNativeWindow(context.pages()[0] ?? await context.newPage()); }
      catch (error) {
        try { await context.close(); }
        catch (closure) { throw new BrowserLaunchUncertainError([error, closure], "visible browser launch closure unproved", { cause: error }); }
        throw error;
      }
    }
    await installNativeSsoGuard(context);
    return context;
  },
};

export interface ContextLifecycle {
  readonly closed: () => boolean;
  readonly closure?: Promise<void>;
}

export function observeContextLifecycle(context: BrowserContext): ContextLifecycle {
  let closed = false;
  const closure = new Promise<void>(resolve => { context.on("close", () => { closed = true; resolve(); }); });
  return { closed: () => closed, closure };
}

export async function closeContextWithProof(
  options: Readonly<{ clock: Clock; scheduler: BrowserDeadlineScheduler; closeProofMs: number }>,
  context: BrowserContext, lifecycle: ContextLifecycle,
  { system, reason }: Readonly<{ system: string; reason: BrowserSessionCloseReason }>
): Promise<void> {
  const { clock, scheduler, closeProofMs } = options;
  const deadline = clock.monotonicMs() + closeProofMs;
  let expire = (): void => undefined;
  const timedOut = new Promise<never>((_resolve, reject) => {
    const handle = scheduler.schedule(deadline, () => {
      reject(new Error(
        `${system} browser session close (${reason}) did not complete within its ${String(closeProofMs)}ms proof deadline`,
      ));
    });
    expire = (): void => handle.cancel();
  });
  const pages = context.pages();
  const failures: unknown[] = [];
  const attempt = (closing: Promise<void>): Promise<void> => closing.catch((error: unknown) => { failures.push(error); });
  try {
    await Promise.race([
      Promise.all([...pages.map((page) => attempt(page.close({ runBeforeUnload: false }))), attempt(context.close())]),
      timedOut,
    ]);
  } catch (timeout) {
    failures.push(timeout);
  } finally {
    expire();
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new AggregateError(failures, `${system} browser session close (${reason}) failed`);
  const openPages = pages.filter((page) => !page.isClosed());
  if (openPages.length > 0) {
    throw new Error(
      `${system} browser session close (${reason}) left ${String(openPages.length)} page(s) open; closure cannot be proven`,
    );
  }
  if (context.pages().length > 0) {
    throw new Error(
      `${system} browser session close (${reason}) left new pages open; closure cannot be proven`,
    );
  }
  if (!lifecycle.closed()) {
    throw new Error(
      `${system} browser session close (${reason}) never emitted its context close event; closure cannot be proven`,
    );
  }
}

export interface NativeBrowserProbeInput {
  profileRoot: string;
  launch: Omit<Parameters<PersistentContextLauncher["launch"]>[0], "headless" | "acceptDownloads">;
  clock: Clock; scheduler: BrowserDeadlineScheduler; closeProofMs: number; signal: AbortSignal;
  launcher?: PersistentContextLauncher;
}
export function chromiumProfileInUse(error: unknown): boolean {
  return error instanceof Error && PROFILE_IN_USE_MESSAGES.some(message => error.message.includes(message));
}

type NativeRecovery = { directory: string; prove(assertCurrent: () => void): Promise<void> };

export async function runNativeContextProbe(input: NativeBrowserProbeInput, retainRecovery?: (failure: NativeBrowserClosureUnprovedError, recovery: NativeRecovery) => void): Promise<void> {
  input.signal.throwIfAborted();
  let context: BrowserContext | undefined, lifecycle: ContextLifecycle | undefined, process: OwnedBrowserProcess | undefined;
  const close = async (assertCurrent: () => void, force = false) => {
    assertCurrent();
    if (process) {
      const deadline = input.clock.monotonicMs() + input.closeProofMs;
      await process.stop(Math.max(1, deadline - input.clock.monotonicMs()), force ? undefined : true); assertCurrent();
      if (lifecycle && !lifecycle.closed()) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try { await Promise.race([lifecycle.closure, new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error("native-browser-stop-unproved")), Math.max(0, deadline - input.clock.monotonicMs())); })]); }
        finally { clearTimeout(timer); }
      }
      if (!process.exited() || context && (!lifecycle?.closed() || context.pages().some(page => !page.isClosed()))) throw new Error("native-browser-stop-unproved");
    } else {
      if (!context || !lifecycle) throw new Error("native-browser-owner-unavailable");
      await closeContextWithProof(input, context, lifecycle, { system: "native profile probe", reason: "profile-reset" });
    }
    assertCurrent();
  };
  try {
    context = await (input.launcher ?? DEFAULT_BROWSER_LAUNCHER).launch({ ...input.launch, headless: true, acceptDownloads: false, nativeOnly: true,
      ownedProcess: owned => { if (process) throw new Error("native-browser-owner-replaced"); process = owned; } });
    lifecycle = observeContextLifecycle(context);
    await close(() => input.signal.throwIfAborted());
  } catch (error) {
    if (chromiumProfileInUse(error) && (process === undefined || process.exited())) throw new BrowserProfileStillClosingError(error);
    const failure = context === undefined ? new BrowserLaunchUncertainError([error], "native browser launch is uncertain", { cause: error }) : error;
    const source = retainAuthoritySourceClosure([failure], { directory: { context, process, profileDirectory: input.launch.profileDirectory } });
    const retained = new NativeBrowserClosureUnprovedError([source]), recovery = createBrowserSourceRecovery();
    recovery.retain(source); recovery.retain(retained);
    retainRecovery?.(retained, { directory: input.launch.profileDirectory, async prove(assertCurrent) { await recovery.prove(() => close(assertCurrent, true)); } });
    throw retained;
  }
  input.signal.throwIfAborted();
}

export function createNativeBrowserProbe(input: Parameters<BrowserProfileProbeFactory>[0] & Readonly<{
  scheduler?: BrowserDeadlineScheduler; launcher?: PersistentContextLauncher;
}>): BrowserProfileProbeOptions {
  const nativeRecoveries = new WeakMap<NativeBrowserClosureUnprovedError, NativeRecovery>();
  return Object.freeze({ signal: input.signal,
    async recoverOwned(error: unknown, directory: string, assertCurrent: () => void): Promise<void> {
      const pending = [error], seen = new Set<unknown>();
      while (pending.length) {
        const value = pending.pop(); if (seen.has(value)) continue; seen.add(value);
        if (value instanceof NativeBrowserClosureUnprovedError) {
          const recovery = nativeRecoveries.get(value);
          if (recovery?.directory === directory) await recovery.prove(assertCurrent);
        }
        if (value instanceof AggregateError) { const errors: readonly unknown[] = value.errors; pending.push(...errors); }
        if (value instanceof Error) pending.push(value.cause);
      }
    },
    async probe(profileRoot: string, profileDirectory: string): Promise<void> {
      z.number().positive().finite().parse(input.closeProofMs);
      await runNativeContextProbe({ ...input, profileRoot, scheduler: input.scheduler ?? createTimeoutDeadlineScheduler(input.clock),
        launch: { profileDirectory, extensionDirectory: "", downloadsPath: profileDirectory,
          viewport: { width: 800, height: 600 }, timeoutMs: input.launchTimeoutMs } }, (failure, recovery) => { nativeRecoveries.set(failure, recovery); });
    },
  });
}
