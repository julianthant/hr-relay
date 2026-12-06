import { randomUUID } from "node:crypto";
import { chromium, type ConnectOverCDPTransport } from "playwright";
import type { BrowserPresentationMode } from "../../../models/run/envelope.js";
import type { BrowserSystemId, Fingerprint } from "../../../rules/identity/ids.js";
import type { DuoCeremonyLeaseToken } from "../../../workflow-kit/duo-ceremony-lease.js";
import { BrowserSessionClosureUnprovedError } from "../../../workflow-kit/session.js";
import { withDuoAdmission } from "../../systems/browser-shared/authenticated-application.js";
import { installNativeSsoGuard } from "../../systems/browser-shared/ucsd-sso-guard.js";
import type { IpcRouter } from "../workers/worker-ipc-router.js";
import { workerCdpCommand } from "./shared-cdp-pipe.js";
import { BrowserHostResponse, WORKFLOW_BROWSER_PREFIX, type BrowserHostOperation, type BrowserHostRequest } from "./workflow-browser-messages.js";

type Receipt = Extract<BrowserHostResponse, { kind: "workflow-browser-done" | "workflow-browser-response" | "workflow-browser-profile-discarded" }>;

class WorkflowBrowserConnection {
  #transmit: ((value: BrowserHostRequest) => void) | undefined;
  #lost: (() => void) | undefined;
  readonly #pending = new Map<string, { resolve(receipt: Receipt): void; reject(error: unknown): void; waiting?: () => void }>();
  readonly #attachments = new Map<string, ConnectOverCDPTransport>();

  #send(value: BrowserHostRequest): void {
    if (this.#transmit === undefined) throw new Error("Shared browser worker IPC is unavailable");
    this.#transmit(value);
  }

  #receive(raw: unknown): void {
    const response = BrowserHostResponse.parse(raw);
    if (response.kind === "workflow-browser-message" || response.kind === "workflow-browser-disconnected") {
      const connection = this.#attachments.get(response.attachment);
      if (response.kind === "workflow-browser-message") connection?.onmessage?.(response.message);
      else if (connection !== undefined) { connection.onclose?.("Shared Chromium disconnected"); this.#lost?.(); }
      return;
    }
    const request = this.#pending.get(response.id);
    if (request === undefined) throw new Error("Unexpected shared browser response");
    if (response.kind === "workflow-browser-waiting") { request.waiting?.(); return; }
    this.#pending.delete(response.id);
    if (response.kind === "workflow-browser-refused") request.reject(responseError(response.reason));
    else request.resolve(response);
  }

  #request(operation: BrowserHostOperation, id = randomUUID(), signal?: AbortSignal, waiting?: () => void): Promise<Receipt> {
    signal?.throwIfAborted();
    const abort = () => { if (this.#pending.has(id)) this.#send({ kind: "workflow-browser-cancel", id }); };
    return new Promise<Receipt>((resolve, reject) => {
      this.#pending.set(id, { resolve, reject, ...(waiting === undefined ? {} : { waiting }) });
      try { this.#send({ kind: "workflow-browser-request", id, operation }); }
      catch (error) {
        this.#pending.delete(id);
        reject(error instanceof Error ? error : new Error("Shared browser worker IPC send failed", { cause: error }));
      }
      signal?.addEventListener("abort", abort, { once: true });
    }).finally(() => signal?.removeEventListener("abort", abort));
  }

  disconnect(error: unknown): void {
    this.#transmit = undefined;
    for (const request of this.#pending.values()) request.reject(error);
    this.#pending.clear();
    for (const connection of this.#attachments.values()) connection.onclose?.("Shared browser worker IPC disconnected");
    this.#attachments.clear();
  }

  async discard(profileDirectory: string, system: BrowserSystemId): Promise<string> {
    const receipt = await this.#request({ type: "discard", profileDirectory, system });
    if (receipt.kind !== "workflow-browser-profile-discarded") throw new Error("Workflow browser missing profile discard receipt");
    return receipt.profileDirectory;
  }
  async probe(profileDirectory: string, signal: AbortSignal): Promise<void> {
    await this.#request({ type: "probe", profileDirectory }, undefined, signal);
  }

  bind(router: IpcRouter, write: (value: BrowserHostRequest) => void,
    callbacks: Readonly<{ browserLost(): void; fault(error: unknown): void }>): void {
    if (this.#transmit !== undefined) throw new Error("Shared browser worker IPC already bound");
    this.#transmit = write;
    this.#lost = callbacks.browserLost;
    router.register(WORKFLOW_BROWSER_PREFIX, raw => {
      try { this.#receive(raw); } catch (error) { callbacks.fault(error); }
    });
  }
  async open(input: Readonly<{ system: BrowserSystemId; fingerprint: Fingerprint; browserMode: BrowserPresentationMode;
    profileDirectory: string; signal: AbortSignal; timeoutMs: number; waiting?: () => void }>) {
    const id = randomUUID();
    const { signal, timeoutMs, waiting, ...data } = input;
    const transport: ConnectOverCDPTransport = {
      send: command => this.#send({ kind: "workflow-browser-send", attachment: id, command: workerCdpCommand(command) }),
      close: () => { if (this.#attachments.delete(id)) transport.onclose?.(); },
    };
    this.#attachments.set(id, transport);
    return await attachBrowser({ id, signal, timeoutMs, transport, request: this.#request.bind(this), data, ...(waiting === undefined ? {} : { waiting }) });
  }
}

export function createWorkflowBrowserClient() {
  return new WorkflowBrowserConnection();
}

function responseError(reason: "unavailable" | "closing-unproved" | "cancelled"): Error {
  if (reason === "closing-unproved") return new BrowserSessionClosureUnprovedError([], "Shared browser closure is unproved");
  return new Error(reason === "cancelled" ? "Shared browser acquisition was cancelled" : "Shared browser is unavailable");
}

async function attachBrowser(input: Readonly<{
  id: ReturnType<typeof randomUUID>;
  signal: AbortSignal;
  timeoutMs: number;
  transport: ConnectOverCDPTransport;
  request: (operation: BrowserHostOperation, id?: ReturnType<typeof randomUUID>, signal?: AbortSignal, waiting?: () => void) => Promise<Receipt>;
  waiting?: () => void;
  data: Readonly<{ system: BrowserSystemId; fingerprint: Fingerprint; browserMode: BrowserPresentationMode; profileDirectory: string }>;
}>) {
  const { id, signal, timeoutMs, transport, request } = input;
  let opened = false;
  try {
    const receipt = await request({ type: "open", ...input.data }, id, signal, input.waiting);
    if (receipt.kind !== "workflow-browser-response") throw new Error("Shared browser missing attachment receipt");
    opened = true;
    signal.throwIfAborted();
    const browser = await chromium.connectOverCDP(transport, { noDefaults: true, timeout: timeoutMs });
    const context = browser.contexts()[0], page = context?.pages()[0];
    if (context === undefined || page === undefined || browser.contexts().length !== 1 || context.pages().length !== 1) {
      throw new Error("Shared browser attachment does not identify one tab");
    }
    await installNativeSsoGuard(context);
    return Object.freeze({
      page, revision: receipt.revision, profileDirectory: receipt.profileDirectory,
      async close(closeTab: boolean) {
        await request({ type: "release", attachment: id, closeTab });
        await browser.close();
      },
      async acquireLogin(signal: AbortSignal) {
        const receipt = await request({ type: "acquire-login", attachment: id }, undefined, signal);
        if (receipt.kind !== "workflow-browser-done") throw new Error("Shared browser missing login lock receipt");
        return async () => { await request({ type: "release-login", login: receipt.id }); };
      },
      async withDuo<Result>(token: DuoCeremonyLeaseToken, run: () => Promise<Result>): Promise<Result> {
        await request({ type: "start-duo", attachment: id, generation: token.generation });
        try { return await withDuoAdmission(page, async () => { await request({ type: "admit-duo", attachment: id }); }, run); }
        finally { await request({ type: "stop-duo", attachment: id }); }
      },
    });
  } catch (error) {
    try {
      if (opened) await request({ type: "release", attachment: id, closeTab: true });
    } catch (close) {
      throw new BrowserSessionClosureUnprovedError([error, close], "Shared browser attachment setup and closure failed");
    } finally { transport.close(); }
    throw error;
  }
}

export type WorkflowBrowserClient = ReturnType<typeof createWorkflowBrowserClient>;
