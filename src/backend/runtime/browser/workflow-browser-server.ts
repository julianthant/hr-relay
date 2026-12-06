import type { z } from "zod";
import type { Config } from "../../../models/config/schema.js";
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
import type { BrowserDeadlineScheduler } from "./native-browser.js";
import type { WorkerCdpCommandSchema } from "./shared-cdp-pipe.js";
import { createSharedBrowserHost } from "./shared-browser-host.js";
import { BROWSER_SYSTEM_BINDINGS } from "./system-bindings.js";
import { workflowChromium } from "./workflow-browser-chromium.js";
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
  close(): Promise<void>;
}
/** The shared Chromium the server hands tabs from; `workflowChromium` in production. */
export interface WorkflowBrowserChromium<Tab extends HostTab> {
  readonly profileDirectory: string;
  launch(mode: BrowserPresentationMode): Promise<Readonly<{ openTab(): Promise<Tab>; close(): Promise<void>; onDisconnect(callback: () => void): void }>>;
  attach(tab: Tab, input: Readonly<{ deliver(message: object): void; disconnected(): void }>): Promise<TabConnection>;
  startDuo(tab: Tab, assertScope: () => void): Promise<Readonly<{ stop(): Promise<void> }>>;
  discard(): Promise<void>;
  closeTab(tab: Tab, closeMain: boolean): Promise<void>;
}

type Host<Tab extends HostTab> = ReturnType<typeof createSharedBrowserHost<Tab>>;
type Attachment<Tab extends HostTab> = Readonly<{
  system: Extract<BrowserHostOperation, { type: "open" }>["system"];
  lease: Awaited<ReturnType<Host<Tab>["acquire"]>>;
  connection: TabConnection;
}> & {
  duo?: Promise<Readonly<{ stop(): Promise<void> }>>;
  closing?: Promise<void>;
};

type Options<Tab extends HostTab> = Readonly<{
  chrome: WorkflowBrowserChromium<Tab>;
  admission: Pick<RuntimeAdmission, "assertProfileRuntime">;
  config: Readonly<{ browser: Pick<Config["browser"], "closeProofMs">; timeouts: Pick<Config["timeouts"], "sessionAcquireMs"> }>;
  clock: Clock;
  scheduler: BrowserDeadlineScheduler;
  leases: Pick<DuoCeremonyLeaseRepository, "get">;
  duo: Pick<DuoSigningSource, "identity">;
  onFault(error: unknown): void;
}>;

export function createWorkflowBrowserServer(options: Parameters<typeof workflowChromium>[0] & Omit<Options<HostTab>, "chrome">) {
  return serveWorkflowBrowser({ ...options, chrome: workflowChromium(options) });
}

/** Each peer's release settles only after its tabs are detached and closed, and rejects when that is unproved. */
export function serveWorkflowBrowser<Tab extends HostTab>(options: Options<Tab>) {
  const { chrome } = options;
  const host: Host<Tab> = createSharedBrowserHost<Tab>({ clock: options.clock, scheduler: options.scheduler, onFault: options.onFault,
    launch: mode => chrome.launch(mode), closeTab: (tab, closeMain) => chrome.closeTab(tab, closeMain) });
  const peers = new Set<() => Promise<void>>();
  const failures: unknown[] = [];
  let closing: Promise<void> | undefined;

  return Object.freeze({
    attach(peer: Peer): () => Promise<void> {
      if (closing !== undefined) throw new Error("Shared browser server is stopping");
      const connection = new WorkerBrowserPeer<Tab>({ peer, host, options });
      let released: Promise<void> | undefined;
      const release = () => released ??= connection.close()
        .catch((error: unknown) => { failures.push(error); options.onFault(error); throw error; })
        .finally(() => { peers.delete(release); });
      peers.add(release);
      return release;
    },
    close(): Promise<void> {
      return closing ??= Promise.resolve().then(async () => {
        try { await Promise.allSettled([...peers].map(release => release())); }
        finally { await host.close(); }
        if (failures.length > 0) throw new BrowserSessionClosureUnprovedError(failures, "Shared browser worker handoff failed");
      });
    },
  });
}

type WorkerChild = Readonly<{ connected: boolean; send(message: BrowserHostResponse, callback: (error: Error | null) => void): unknown;
  once(event: "close", listener: () => void): unknown }>;

/** Returns the peer's release; worker exit settlement awaits it before releasing the worker's leases. */
export function connectWorkflowBrowserChild(server: Pick<ReturnType<typeof serveWorkflowBrowser>, "attach">,
  child: WorkerChild, workerId: unknown, channel: Pick<Peer, "router" | "fail">): () => Promise<void> {
  const release = server.attach({ ...channel, workerId: WorkerIdSchema.parse(workerId),
    send(message) {
      if (child.connected) child.send(message, error => {
        if (error !== null && !isWorkerIpcChannelClosed(error)) channel.fail(error);
      });
    },
  });
  // The server already reported a failed release; exit settlement awaits the same rejection.
  child.once("close", () => { release().catch(() => undefined); });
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
  #disconnected = false;
  #cleanup: Promise<void> | undefined;

  constructor(services: PeerServices<Tab>) {
    this.#services = services;
    services.peer.router.register(WORKFLOW_BROWSER_PREFIX, value => this.#receive(value));
  }

  #assertProfile(path: string): void {
    this.#services.options.admission.assertProfileRuntime();
    if (path !== this.#services.options.chrome.profileDirectory) throw new Error("Shared browser profile does not match worker configuration");
  }
  #send(value: unknown): void { if (!this.#disconnected) this.#services.peer.send(BrowserHostResponse.parse(value)); }
  #get(id: string): Attachment<Tab> {
    const attachment = this.#owned.get(id);
    if (attachment === undefined) throw new Error("Unknown shared browser attachment");
    return attachment;
  }

  #release(id: string, closeTab: boolean): Promise<void> {
    const entry = this.#get(id);
    return entry.closing ??= closeProved(entry, closeTab, this.#services.options).then(() => { this.#owned.delete(id); });
  }

  async #open(id: string, operation: Extract<BrowserHostOperation, { type: "open" }>, signal: AbortSignal) {
    this.#assertProfile(operation.profileDirectory);
    const lease = await this.#services.host.acquire({ ...operation, signal });
    try {
      signal.throwIfAborted();
      const connection = await boundedAttach(this.#services.options, signal, this.#services.options.chrome.attach(lease.tab, {
        deliver: message => this.#send({ kind: "workflow-browser-message", attachment: id, message }),
        disconnected: () => this.#send({ kind: "workflow-browser-disconnected", attachment: id }),
      }));
      this.#owned.set(id, { lease, connection, system: operation.system });
      if (signal.aborted) { await this.#release(id, true); signal.throwIfAborted(); }
      return BrowserHostResponse.parse({ kind: "workflow-browser-response", id, outcome: "opened", revision: connection.revision });
    } catch (error) {
      if (!this.#owned.has(id)) {
        try { await withinCloseProof(this.#services.options, lease.release({ closeTab: true })); }
        catch (close) { throw new BrowserSessionClosureUnprovedError([error, close], "Shared browser refused attachment without closure proof"); }
      }
      throw error;
    }
  }

  async #operate(id: string, operation: BrowserHostOperation, signal: AbortSignal): Promise<BrowserHostResponse> {
    if (operation.type === "open") return await this.#open(id, operation, signal);
    if (operation.type === "probe") this.#assertProfile(operation.profileDirectory);
    else if (operation.type === "discard") {
      this.#assertProfile(operation.profileDirectory);
      await this.#services.host.discard(() => this.#services.options.chrome.discard());
    } else if (operation.type === "release") await this.#release(operation.attachment, operation.closeTab);
    else {
      const entry = this.#get(operation.attachment);
      if (entry.closing !== undefined) throw new Error("Shared browser attachment is closing");
      if (operation.type === "start-duo") await startCeremony(this.#services, entry, operation.generation);
      else await stopCeremony(entry);
    }
    return { kind: "workflow-browser-done", id };
  }

  #receive(raw: unknown): void {
    if (this.#disconnected) return;
    try {
      const request = BrowserHostRequest.parse(raw);
      if (request.kind === "workflow-browser-send") {
        const entry = this.#get(request.attachment);
        if (entry.closing === undefined) entry.connection.send(request.command);
        return;
      }
      if (request.kind === "workflow-browser-cancel") { this.#pending.get(request.id)?.abort(); return; }
      if (this.#pending.has(request.id) || this.#owned.has(request.id)) throw new Error("Repeated shared browser request");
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
      await Promise.allSettled(this.#work);
      const results = await Promise.allSettled([...this.#owned.keys()].map(id => this.#release(id, true)));
      const failures: unknown[] = [];
      for (const result of results) if (result.status === "rejected") { const reason: unknown = result.reason; failures.push(reason); }
      if (failures.length > 0) throw new BrowserSessionClosureUnprovedError(failures, "Worker exited without a shared tab detachment proof");
    });
  }
}

async function startCeremony<Tab extends HostTab>({ peer, options }: PeerServices<Tab>, entry: Attachment<Tab>, generation: number): Promise<void> {
  if (entry.duo !== undefined) throw new Error("Shared browser Duo ceremony already attached");
  const assertScope = () => {
    entry.lease.assertCurrent();
    options.admission.assertProfileRuntime();
    const lease = options.leases.get(options.duo.identity());
    if (lease === undefined || lease.generation !== generation || lease.holder.workerId !== peer.workerId
      || lease.holder.system !== entry.system || !isDuoCeremonyLeaseLive(lease, options.clock.nowMs())) {
      throw new Error("Shared browser Duo ceremony ownership is unavailable");
    }
  };
  assertScope();
  entry.duo = options.chrome.startDuo(entry.lease.tab, assertScope);
  try { await entry.duo; } catch (error) { delete entry.duo; throw error; }
  assertScope();
}

async function stopCeremony(entry: Attachment<HostTab>): Promise<void> {
  await (await entry.duo)?.stop();
  delete entry.duo;
}

function closeProved(entry: Attachment<HostTab>, closeTab: boolean, options: Options<HostTab>): Promise<void> {
  return withinCloseProof(options, releaseAttachment(entry, closeTab));
}

async function withinDeadline<Value>(options: Options<HostTab>, input: Readonly<{ work: Promise<Value>; deadlineMs: number;
  signal?: AbortSignal; failure(): Error }>): Promise<Value> {
  let stop: (() => void) | undefined;
  const refused = new Promise<never>((_resolve, reject) => {
    const abort = () => { reject(new Error("Shared browser attachment was cancelled")); };
    const scheduled = options.scheduler.schedule(options.clock.monotonicMs() + input.deadlineMs, () => { reject(input.failure()); });
    input.signal?.addEventListener("abort", abort, { once: true });
    stop = () => { scheduled.cancel(); input.signal?.removeEventListener("abort", abort); };
    if (input.signal?.aborted === true) abort();
  });
  try { return await Promise.race([input.work, refused]); } finally { stop?.(); }
}

function withinCloseProof(options: Options<HostTab>, work: Promise<void>): Promise<void> {
  return withinDeadline(options, { work, deadlineMs: options.config.browser.closeProofMs,
    failure: () => new BrowserSessionClosureUnprovedError([], "Shared browser tab close proof exceeded its deadline") });
}

/** Attachment observes the open's cancellation and the acquire deadline; a late connection is closed when it arrives. */
async function boundedAttach(options: Options<HostTab>, signal: AbortSignal, work: Promise<TabConnection>): Promise<TabConnection> {
  let settled = false;
  try {
    const connection = await withinDeadline(options, { work, signal, deadlineMs: options.config.timeouts.sessionAcquireMs,
      failure: () => new Error("Shared browser attachment exceeded its deadline") });
    settled = true;
    return connection;
  } finally {
    if (!settled) void work.then(late => late.close().catch((error: unknown) => { options.onFault(error); }), () => undefined);
  }
}

async function releaseAttachment(entry: Attachment<HostTab>, closeTab: boolean): Promise<void> {
  try {
    await stopCeremony(entry);
    await entry.connection.close();
    await entry.lease.release({ closeTab: closeTab || BROWSER_SYSTEM_BINDINGS[entry.system]?.exclusive === true });
  } catch (error) {
    throw new BrowserSessionClosureUnprovedError([error], "Shared browser tab closure is unproved");
  }
}
