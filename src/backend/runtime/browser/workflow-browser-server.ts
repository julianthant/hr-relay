import type { z } from "zod";
import type { Config } from "../../../models/config/schema.js";
import type { BrowserSystemId } from "../../../rules/identity/ids.js";
import type { BrowserPresentationMode } from "../../../models/run/envelope.js";
import { WorkerIdSchema, type WorkerId } from "../../../rules/identity/ids.js";
import { isDuoCeremonyLeaseLive } from "../../../rules/sessions/duo-ceremony-lease.js";
import type { Clock } from "../../../rules/time/clock.js";
import { BrowserSessionClosureUnprovedError } from "../../../workflow-kit/session.js";
import type { RuntimeAdmission } from "../../storage/admission/admission.js";
import type { DuoSigningSource } from "../../storage/configuration/duo-signing.js";
import type { DuoCeremonyLeaseRepository } from "../../storage/sqlite/authority-repositories.js";
import { hasUnprovedSourceClosure } from "../../storage/source-closure.js";
import { isWorkerIpcChannelClosed, type IpcRouter } from "../workers/worker-ipc-router.js";
import type { WorkerStopReason } from "../workers/worker-messages.js";
import { requireStoppedPool, type WorkerMemberView } from "../workers/worker-pool.js";
import type { BrowserDeadlineScheduler } from "./native-browser.js";
import type { createParentLoginMutex } from "./parent-login-mutex.js";
import type { WorkerCdpCommandSchema } from "./shared-cdp-pipe.js";
import { CloseProofDeadline, createSharedBrowserHost, refuseUnprovedSource, withinCloseProof, withinDeadline, type BrowserHostProfile, type BrowserTabLease } from "./shared-browser-host.js";
import { BROWSER_SYSTEM_BINDINGS } from "./system-bindings.js";
import { workflowChromium } from "./workflow-browser-chromium.js";
import { startWorkflowDuoCeremony, type DuoCeremonyScope } from "./workflow-duo-provider.js";
import { BrowserHostRequest, BrowserHostResponse, WORKFLOW_BROWSER_PREFIX, type BrowserHostOperation } from "./workflow-browser-messages.js";

interface Peer {
  readonly workerId: WorkerId;
  readonly router: IpcRouter;
  send(message: BrowserHostResponse): void;
  fail(error: unknown): void;
}
interface HostTab {
  isClosed(): boolean;
  close(options: { runBeforeUnload: false }): Promise<void>;
}
interface TabConnection {
  readonly revision: number;
  send(command: z.output<typeof WorkerCdpCommandSchema>): void;
  close(): Promise<"detached" | "browser-lost">;
}
export interface WorkflowBrowserChromium<Tab extends HostTab> {
  profileDirectory(profile: BrowserHostProfile): string;
  signIn(config: Config): string;
  launch(mode: BrowserPresentationMode, config: Config, profile: BrowserHostProfile): Promise<Readonly<{ openTab(capture: (tab: Tab) => void): Promise<Tab>; clearDuoState(): Promise<void>; close(recover?: true): Promise<void>; onDisconnect(callback: () => void): void }>>;
  attach(tab: Tab, input: Readonly<{ deliver(message: object): void; disconnected(): void }>): Promise<TabConnection>;
  startDuo(tab: Tab, config: Config, scope: DuoCeremonyScope): Promise<Readonly<{ stop(): Promise<void> }>>;
  discard(profile: BrowserHostProfile): Promise<void>;
  closeTab(tab: Tab, closeMain: boolean): Promise<void>;
}

type Host<Tab extends HostTab> = ReturnType<typeof createSharedBrowserHost<Tab, Config>>;
type Attachment<Tab extends HostTab> = {
  system: Extract<BrowserHostOperation, { type: "open" }>["system"];
  config: Config;
  acquiring?: Promise<unknown>;
  lease?: BrowserTabLease & { tab?: Tab };
  attaching?: Promise<TabConnection>;
  connection?: TabConnection;
  duo?: ReturnType<typeof startWorkflowDuoCeremony>;
  closing?: Promise<void>;
  releaseWork?: Promise<void>;
  released?: true;
  retiring?: "retiring";
  recover?: CloseProofDeadline;
};

type Options<Tab extends HostTab> = Readonly<{
  chrome: WorkflowBrowserChromium<Tab>;
  admission: Pick<RuntimeAdmission, "assertProfileRuntime">;
  config: Readonly<{ browser: Pick<Config["browser"], "closeProofMs">; timeouts: Pick<Config["timeouts"], "sessionAcquireMs">;
    concurrency: Config["concurrency"] }>;
  clock: Clock;
  scheduler: BrowserDeadlineScheduler;
  acquireLogin: ReturnType<typeof createParentLoginMutex>;
  leases: Pick<DuoCeremonyLeaseRepository, "get">;
  duo: Pick<DuoSigningSource, "identity">;
  authorize(workerId: WorkerId, system: BrowserSystemId | undefined): Readonly<{ config: Config; identity: string }>;
  onFault(error: unknown): void;
}>;

export function createWorkflowBrowserServer(options: Parameters<typeof workflowChromium>[0] & Omit<Options<HostTab>, "chrome">) {
  return serveWorkflowBrowser({ ...options, chrome: workflowChromium(options) });
}

export function serveWorkflowBrowser<Tab extends HostTab>(options: Options<Tab>) {
  const { chrome } = options;
  const host: Host<Tab> = createSharedBrowserHost<Tab, Config>({ clock: options.clock, scheduler: options.scheduler, onFault: options.onFault,
    launch: async (mode, config, profile) => {
      const browser = await chrome.launch(mode, config, profile);
      return { ...browser, clearDuoState: () => withinDeadline(options, { work: browser.clearDuoState(), deadlineMs: options.config.browser.closeProofMs,
        failure: () => new BrowserSessionClosureUnprovedError([], "Shared browser Duo state removal exceeded its deadline") }) };
    },
    closeTab: (tab, closeMain) => chrome.closeTab(tab, closeMain), secondUcpathProfile: options.config.concurrency.defaultWorkers > 1 });
  const peers = new Set<() => Promise<void>>();
  let closing: Promise<void> | undefined, stopping = false;

  return Object.freeze({
    attach(peer: Peer): () => Promise<void> {
      if (stopping) throw new Error("Shared browser server is stopping");
      const connection = new WorkerBrowserPeer<Tab>({ peer, host, options });
      let released: Promise<void> | undefined;
      const release = () => released ??= connection.close().then(() => { peers.delete(release); },
        (error: unknown) => { released = undefined; options.onFault(error); throw error; });
      peers.add(release);
      return release;
    },
    close(): Promise<void> {
      stopping = true;
      return closing ??= Promise.resolve().then(async () => {
        const results = await Promise.allSettled([...peers].map(async release => release()));
        const failures = results.flatMap(result => { if (result.status === "fulfilled") return []; const reason: unknown = result.reason; return [reason]; });
        try { await host.close(); }
        catch (error) { if (failures.length === 0) throw error; failures.push(error); }
        if (failures.length > 0) throw new BrowserSessionClosureUnprovedError(failures, "Shared browser worker handoff failed");
      }).then(undefined, (error: unknown) => { closing = undefined; throw error; });
    },
  });
}

type WorkerChild = Readonly<{ connected: boolean; send(message: BrowserHostResponse, callback: (error: Error | null) => void): unknown }>;

export function closingSharedBrowser<Pool extends Readonly<{ stopAll(reason: WorkerStopReason): Promise<readonly WorkerMemberView[]> }>>(
  pool: Pool, browser: Pick<ReturnType<typeof serveWorkflowBrowser>, "close">): Omit<Pool, "stopAll"> & Readonly<{ stopAll(reason: WorkerStopReason): Promise<readonly WorkerMemberView[]> }> {
  return Object.freeze({ ...pool, async stopAll(reason: WorkerStopReason) {
    const failures: unknown[] = [];
    let views: readonly WorkerMemberView[] = [];
    try { views = await pool.stopAll(reason); requireStoppedPool(views); } catch (error) { failures.push(error); }
    try { await browser.close(); } catch (error) { failures.push(error); }
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) throw new AggregateError(failures, "Worker settlement and shared browser closure both failed");
    return views;
  } });
}

export function connectWorkflowBrowserChild(server: Pick<ReturnType<typeof serveWorkflowBrowser>, "attach">,
  child: WorkerChild, workerId: unknown, channel: Pick<Peer, "router" | "fail">): () => Promise<void> {
  const release = server.attach({ ...channel, workerId: WorkerIdSchema.parse(workerId),
    send(message) {
      if (child.connected) child.send(message, error => {
        if (error !== null && !isWorkerIpcChannelClosed(error)) channel.fail(error);
      });
    },
  });
  return release;
}

interface PeerServices<Tab extends HostTab> {
  readonly peer: Peer;
  readonly host: Host<Tab>;
  readonly options: Options<Tab>;
}

class WorkerBrowserPeer<Tab extends HostTab> {
  readonly #services: PeerServices<Tab>;
  readonly #pending = new Map<string, AbortController>();
  readonly #work = new Set<Promise<void>>();
  readonly #owned = new Map<string, Attachment<Tab>>();
  #ucpathProfile: Readonly<{ profile: BrowserHostProfile; identity: string }> | undefined;
  #ucpathRecovery: Readonly<{ profile: BrowserHostProfile; identity: string }> | undefined;
  #login: Readonly<{ id: string; system: BrowserSystemId; identity: string; release(): void }> | undefined;
  #disconnected = false;
  #cleanup: Promise<void> | undefined;

  constructor(services: PeerServices<Tab>) {
    this.#services = services;
    services.peer.router.register(WORKFLOW_BROWSER_PREFIX, value => this.#receive(value));
  }

  #assertProfile(path: string): void {
    this.#services.options.admission.assertProfileRuntime();
    if (path !== this.#services.options.chrome.profileDirectory("shared")) throw new Error("Shared browser profile does not match worker configuration");
  }
  #send(value: unknown): void { if (!this.#disconnected) this.#services.peer.send(BrowserHostResponse.parse(value)); }
  #get(id: string): Attachment<Tab> {
    const attachment = this.#owned.get(id);
    if (attachment === undefined) throw new Error("Unknown shared browser attachment");
    return attachment;
  }

  #release(id: string, closeTab: boolean): Promise<void> {
    const entry = this.#get(id);
    entry.retiring = "retiring";
    return entry.closing ??= closeProved(entry, closeTab, this.#services.options)
      .then(() => { this.#owned.delete(id); }, (error: unknown) => { delete entry.closing; throw error; });
  }

  async #acquireLogin(id: string, attachment: string, signal: AbortSignal): Promise<void> {
    const { options, peer } = this.#services, entry = this.#get(attachment);
    const identity = options.authorize(peer.workerId, entry.system).identity;
    const release = await options.acquireLogin(signal);
    try {
      signal.throwIfAborted();
      options.admission.assertProfileRuntime();
      entry.lease?.assertCurrent();
      if (entry.connection === undefined || entry.retiring === "retiring" || options.authorize(peer.workerId, entry.system).identity !== identity) {
        throw new Error("Shared browser login claim changed while waiting");
      }
      this.#login = { id, system: entry.system, identity, release };
    } catch (error) { release(); throw error; }
  }

  #releaseLogin(id: string): void {
    const login = this.#login;
    if (login?.id !== id) throw new Error("Unknown shared browser login");
    if ([...this.#owned.values()].some(entry => entry.system === login.system && (entry.retiring === "retiring" || entry.duo !== undefined))) {
      throw new BrowserSessionClosureUnprovedError([], "Shared browser login activity remains");
    }
    this.#login = undefined;
    login.release();
  }

  async #open(id: string, operation: Extract<BrowserHostOperation, { type: "open" }>, signal: AbortSignal) {
    this.#assertProfile(operation.profileDirectory);
    const { authorize } = this.#services.options, workerId = this.#services.peer.workerId;
    const { config, identity } = authorize(workerId, operation.system);
    const recovery = operation.system === "ucpath" && this.#ucpathRecovery?.identity === identity ? this.#ucpathRecovery.profile : undefined;
    if (operation.system === "ucpath") this.#ucpathRecovery = undefined;
    const entry: Attachment<Tab> = { config, system: operation.system };
    this.#owned.set(id, entry);
    try {
      const { chrome } = this.#services.options;
      const acquiring = entry.acquiring = this.#services.host.acquire({ ...operation, config, signal, owner: workerId, ...(recovery === undefined ? {} : { profile: recovery }),
        signIn: chrome.signIn(config), acquireMs: config.timeouts.sessionAcquireMs,
        waiting: () => { this.#send({ kind: "workflow-browser-waiting", id }); } }, lease => { entry.lease = lease; });
      const lease = await acquiring;
      entry.lease = lease;
      signal.throwIfAborted();
      if (entry.retiring === "retiring") throw new Error("Shared browser attachment is closing");
      if (authorize(workerId, operation.system).identity !== identity) throw new Error("Shared browser claim changed while waiting for its tab");
      entry.attaching = chrome.attach(lease.tab, {
        deliver: message => { if (entry.retiring !== "retiring") this.#send({ kind: "workflow-browser-message", attachment: id, message }); },
        disconnected: () => this.#send({ kind: "workflow-browser-disconnected", attachment: id }),
      });
      entry.connection = await withinDeadline(this.#services.options, { work: entry.attaching, signal, deadlineMs: this.#services.options.config.timeouts.sessionAcquireMs,
        failure: () => new Error("Shared browser attachment exceeded its deadline") });
      signal.throwIfAborted();
      lease.assertCurrent();
      if (operation.system === "ucpath") this.#ucpathProfile = { identity, profile: lease.profile };
      return BrowserHostResponse.parse({ kind: "workflow-browser-response", id, outcome: "opened", revision: entry.connection.revision,
        profileDirectory: chrome.profileDirectory(lease.profile) });
    } catch (error) {
      entry.retiring = "retiring";
      const release = () => this.#owned.get(id) === entry ? this.#release(id, true) : undefined;
      if (entry.attaching !== undefined && entry.connection === undefined) {
        void entry.attaching.then(release, release).catch(this.#services.options.onFault);
      } else {
        try { await release(); }
        catch (close) { throw new BrowserSessionClosureUnprovedError([error, close], "Shared browser refused attachment without closure proof"); }
      }
      throw error;
    }
  }

  async #discard(operation: Extract<BrowserHostOperation, { type: "discard" }>): Promise<string> {
    const { peer, options, host } = this.#services;
    this.#assertProfile(operation.profileDirectory);
    const { identity } = options.authorize(peer.workerId, operation.system);
    const ucpath = operation.system === "ucpath" ? this.#ucpathProfile : undefined;
    if (operation.system === "ucpath" && ucpath?.identity !== identity) throw new Error("UCPath profile was not attached to this browser claim");
    const profile = ucpath?.profile ?? "shared";
    await host.discard(() => options.chrome.discard(profile), profile);
    if (ucpath !== undefined) this.#ucpathRecovery = { identity, profile };
    return options.chrome.profileDirectory(profile);
  }

  async #operate(id: string, operation: BrowserHostOperation, signal: AbortSignal): Promise<BrowserHostResponse> {
    if (operation.type === "open") return await this.#open(id, operation, signal);
    if (operation.type === "acquire-login") await this.#acquireLogin(id, operation.attachment, signal);
    else if (operation.type === "release-login") this.#releaseLogin(operation.login);
    else if (operation.type === "probe") this.#assertProfile(operation.profileDirectory);
    else if (operation.type === "discard") return { kind: "workflow-browser-profile-discarded", id, profileDirectory: await this.#discard(operation) };
    else if (operation.type === "release") await this.#release(operation.attachment, operation.closeTab);
    else {
      const entry = this.#get(operation.attachment);
      if (entry.retiring === "retiring" || entry.connection === undefined) throw new Error("Shared browser attachment is unavailable");
      if (operation.type === "start-duo") {
        const { options, peer } = this.#services;
        if (this.#login?.system !== entry.system || this.#login.identity !== options.authorize(peer.workerId, entry.system).identity) {
          throw new Error("Shared browser Duo ceremony has no parent login lock");
        }
        await startCeremony(this.#services, entry, operation.generation, signal);
      }
      else if (operation.type === "admit-duo") {
        if (entry.duo === undefined) throw new Error("Shared browser Duo ceremony is not open");
        entry.duo.admit();
      } else await closeStep(entry, this.#services.options, stopCeremony(entry));
    }
    return { kind: "workflow-browser-done", id };
  }

  #receive(raw: unknown): void {
    if (this.#disconnected) return;
    try {
      const request = BrowserHostRequest.parse(raw);
      if (request.kind === "workflow-browser-send") {
        const entry = this.#get(request.attachment);
        if (entry.retiring !== "retiring" && entry.connection !== undefined) { entry.lease?.assertCurrent(); entry.connection.send(request.command); }
        return;
      }
      if (request.kind === "workflow-browser-cancel") { this.#pending.get(request.id)?.abort(); return; }
      if (this.#pending.has(request.id) || this.#owned.has(request.id) || this.#login?.id === request.id) throw new Error("Repeated shared browser request");
      const controller = new AbortController();
      this.#pending.set(request.id, controller);
      const active = this.#operate(request.id, request.operation, controller.signal).then(value => this.#send(value), error => {
        if (hasUnprovedSourceClosure(error) || error instanceof BrowserSessionClosureUnprovedError) {
          this.#services.options.onFault(error);
          this.#send({ kind: "workflow-browser-refused", id: request.id, reason: "closing-unproved" });
        } else this.#send({ kind: "workflow-browser-refused", id: request.id, reason: controller.signal.aborted ? "cancelled" : "unavailable" });
      });
      this.#work.add(active);
      const settled = () => { this.#pending.delete(request.id); this.#work.delete(active); };
      void active.then(settled, error => { settled(); this.#services.peer.fail(error); });
    } catch (error) { this.#services.peer.fail(error); }
  }

  close(): Promise<void> {
    return this.#cleanup ??= Promise.resolve().then(async () => {
      this.#disconnected = true;
      for (const controller of this.#pending.values()) controller.abort();
      await withinCloseProof(this.#services.options, Promise.allSettled(this.#work).then(() => undefined));
      const results = await Promise.allSettled([...this.#owned.keys()].map(id => this.#release(id, true)));
      const failures: unknown[] = [];
      for (const result of results) if (result.status === "rejected") { const reason: unknown = result.reason; failures.push(reason); }
      if (failures.length > 0) throw new BrowserSessionClosureUnprovedError(failures, "Worker exited without a shared tab detachment proof", { cause: failures[0] });
      this.#login?.release();
      this.#login = undefined;
    }).then(undefined, (error: unknown) => { this.#cleanup = undefined; throw error; });
  }
}

async function startCeremony<Tab extends HostTab>({ peer, options }: PeerServices<Tab>, entry: Attachment<Tab>, generation: number, signal: AbortSignal): Promise<void> {
  if (entry.duo !== undefined) throw new Error("Shared browser Duo ceremony already attached");
  const lease = entry.lease;
  if (lease?.tab === undefined) throw new Error("Shared browser tab is unavailable");
  const tab = lease.tab;
  const assertOwner = () => {
    lease.assertCurrent();
    if (entry.retiring === "retiring") throw new Error("Shared browser attachment is closing");
    options.admission.assertProfileRuntime();
    const ceremonyLease = options.leases.get(options.duo.identity());
    if (ceremonyLease === undefined || ceremonyLease.generation !== generation || ceremonyLease.holder.workerId !== peer.workerId
      || ceremonyLease.holder.system !== entry.system || !isDuoCeremonyLeaseLive(ceremonyLease, options.clock.nowMs())) {
      throw new Error("Shared browser Duo ceremony ownership is unavailable");
    }
  };
  assertOwner();
  const ceremony = entry.duo = startWorkflowDuoCeremony(assertOwner, scope => options.chrome.startDuo(tab, entry.config, scope));
  try {
    await withinDeadline(options, { work: ceremony.started, signal, deadlineMs: entry.config.timeouts.navigationMs,
      failure: () => new Error("Shared browser Duo broker installation exceeded its deadline") });
    assertOwner();
  } catch (error) {
    void closeStep(entry, options, stopCeremony(entry)).catch(options.onFault);
    throw error;
  }
}

async function stopCeremony(entry: Attachment<HostTab>): Promise<void> {
  const ceremony = entry.duo;
  await ceremony?.stop();
  if (entry.duo === ceremony) delete entry.duo;
}

async function closeProved(entry: Attachment<HostTab>, closeTab: boolean, options: Options<HostTab>): Promise<void> {
  if (entry.released === true) return;
  entry.duo?.revoke();
  if (entry.recover !== undefined && entry.lease !== undefined && (entry.releaseWork !== undefined || entry.duo !== undefined)) {
    await withinDeadline(options, { work: entry.lease.recover(), deadlineMs: options.config.timeouts.sessionAcquireMs + 4 * options.config.browser.closeProofMs,
      failure: () => new CloseProofDeadline([], "Shared browser native close proof exceeded its deadline") });
    return await closeStep(entry, options, releaseAttachment(entry, closeTab));
  }
  entry.releaseWork ??= releaseAttachment(entry, closeTab).then(undefined, (error: unknown) => { delete entry.releaseWork; throw error; });
  await closeStep(entry, options, entry.releaseWork);
}

async function closeStep(entry: Attachment<HostTab>, options: Options<HostTab>, work: Promise<void>): Promise<void> {
  try { await withinCloseProof(options, work); }
  catch (error) {
    if (error instanceof CloseProofDeadline) { entry.recover = error; entry.retiring = "retiring"; }
    throw error;
  }
}

async function releaseAttachment(entry: Attachment<HostTab>, closeTab: boolean): Promise<void> {
  try {
    if (entry.lease === undefined) await entry.acquiring?.then(() => undefined, refuseUnprovedSource);
    const lease = entry.lease;
    if (lease === undefined) { entry.released = true; return; }
    const detach = async () => {
      await stopCeremony(entry);
      const connection = await entry.attaching?.then(value => value, refuseUnprovedSource);
      return await connection?.close() === "browser-lost";
    };
    const browserLost = await Promise.race([detach(), lease.nativeClosed.then(() => true)]);
    await entry.duo?.proveSource();
    await lease.release({ closeTab: closeTab || BROWSER_SYSTEM_BINDINGS[entry.system]?.exclusive === true, browserLost });
    entry.released = true;
  } catch (error) {
    throw new BrowserSessionClosureUnprovedError([error], "Shared browser tab closure is unproved");
  }
}
