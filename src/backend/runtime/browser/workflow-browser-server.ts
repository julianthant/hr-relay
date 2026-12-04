import type { ChildProcess } from "node:child_process";
import type { Page } from "playwright";
import { WorkerIdSchema, type WorkerId } from "../../../rules/identity/ids.js";
import { isDuoCeremonyLeaseLive } from "../../../rules/sessions/duo-ceremony-lease.js";
import { BrowserSessionClosureUnprovedError } from "../../../workflow-kit/session.js";
import type { DuoCeremonyLeaseRepository } from "../../storage/sqlite/authority-repositories.js";
import { hasUnprovedSourceClosure } from "../../storage/source-closure.js";
import { isWorkerIpcChannelClosed, type IpcRouter } from "../workers/worker-ipc-router.js";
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

type Chromium = ReturnType<typeof workflowChromium>;
type Host = ReturnType<typeof createSharedBrowserHost<Page>>;
type Attachment = Readonly<{
  system: Extract<BrowserHostOperation, { type: "open" }>["system"];
  lease: Awaited<ReturnType<Host["acquire"]>>;
  connection: Awaited<ReturnType<Chromium["attach"]>>;
}> & {
  duo?: ReturnType<Chromium["startDuo"]>;
  closing?: Promise<void>;
};

type Options = Parameters<typeof workflowChromium>[0] & {
  readonly leases: DuoCeremonyLeaseRepository;
  onFault(error: unknown): void;
};

export function createWorkflowBrowserServer(options: Options) {
  const chrome = workflowChromium(options);
  const host: Host = createSharedBrowserHost({ ...options, launch: mode => chrome.launch(mode), closeTab: (tab, closeMain) => chrome.closeTab(tab, closeMain) });
  const peers = new Set<() => Promise<void>>();
  const failures: unknown[] = [];
  let closing: Promise<void> | undefined;

  return Object.freeze({
    attach(peer: Peer) {
      if (closing !== undefined) throw new Error("Shared browser server is stopping");
      const connection = new WorkerBrowserPeer({ peer, chrome, host, options });
      const cleanup = async () => {
        try { await connection.close(); }
        catch (error) { failures.push(error); options.onFault(error); }
        finally { peers.delete(cleanup); }
      };
      peers.add(cleanup);
      return cleanup;
    },
    close(): Promise<void> {
      return closing ??= Promise.resolve().then(async () => {
        await Promise.all([...peers].map(close => close()));
        await host.close();
        if (failures.length > 0) throw new BrowserSessionClosureUnprovedError(failures, "Shared browser worker handoff failed");
      });
    },
  });
}

export function connectWorkflowBrowserChild(server: ReturnType<typeof createWorkflowBrowserServer>, child: ChildProcess,
  workerId: unknown, channel: Pick<Peer, "router" | "fail">): void {
  const release = server.attach({ ...channel, workerId: WorkerIdSchema.parse(workerId),
    send(message) {
      if (child.connected) child.send(message, error => {
        if (error !== null && !isWorkerIpcChannelClosed(error)) channel.fail(error);
      });
    },
  });
  child.once("close", () => { void release(); });
}

interface PeerServices {
  readonly peer: Peer;
  readonly chrome: Chromium;
  readonly host: Host;
  readonly options: Options;
}

class WorkerBrowserPeer {
  readonly #services: PeerServices;
  readonly #pending = new Map<string, AbortController>();
  readonly #work = new Set<Promise<void>>();
  readonly #owned = new Map<string, Attachment>();
  #disconnected = false;
  #cleanup: Promise<void> | undefined;

  constructor(services: PeerServices) {
    this.#services = services;
    services.peer.router.register(WORKFLOW_BROWSER_PREFIX, value => this.#receive(value));
  }

  #assertProfile(path: string): void {
    this.#services.options.admission.assertProfileRuntime();
    if (path !== this.#services.chrome.profileDirectory) throw new Error("Shared browser profile does not match worker configuration");
  }
  #send(value: unknown): void { if (!this.#disconnected) this.#services.peer.send(BrowserHostResponse.parse(value)); }
  #get(id: string): Attachment {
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
      const connection = await this.#services.chrome.attach(lease.tab, {
        deliver: message => this.#send({ kind: "workflow-browser-message", attachment: id, message }),
        disconnected: () => this.#send({ kind: "workflow-browser-disconnected", attachment: id }),
      });
      this.#owned.set(id, { lease, connection, system: operation.system });
      if (signal.aborted) { await this.#release(id, true); signal.throwIfAborted(); }
      return BrowserHostResponse.parse({ kind: "workflow-browser-response", id, outcome: "opened", revision: connection.revision });
    } catch (error) {
      if (!this.#owned.has(id)) {
        try { await lease.release({ closeTab: true }); }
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
      await this.#services.host.discard(() => this.#services.chrome.discard());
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

async function startCeremony({ peer, chrome, options }: PeerServices, entry: Attachment, generation: number): Promise<void> {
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
  entry.duo = chrome.startDuo(entry.lease.tab, assertScope);
  try { await entry.duo; } catch (error) { delete entry.duo; throw error; }
  assertScope();
}

async function stopCeremony(entry: Attachment): Promise<void> {
  await (await entry.duo)?.stop();
  delete entry.duo;
}

async function closeProved(entry: Attachment, closeTab: boolean, options: Options): Promise<void> {
  const deadline = options.clock.monotonicMs() + options.config.browser.closeProofMs;
  let cancel: (() => void) | undefined;
  try {
    await Promise.race([releaseAttachment(entry, closeTab), new Promise<never>((_resolve, reject) => {
      const scheduled = options.scheduler.schedule(deadline, () =>
        reject(new BrowserSessionClosureUnprovedError([], "Shared browser tab close proof exceeded its deadline")));
      cancel = () => scheduled.cancel();
    })]);
  } finally { cancel?.(); }
}

async function releaseAttachment(entry: Attachment, closeTab: boolean): Promise<void> {
  try {
    await stopCeremony(entry);
    await entry.connection.close();
    await entry.lease.release({ closeTab: closeTab || BROWSER_SYSTEM_BINDINGS[entry.system]?.exclusive === true });
  } catch (error) {
    throw new BrowserSessionClosureUnprovedError([error], "Shared browser tab closure is unproved");
  }
}
