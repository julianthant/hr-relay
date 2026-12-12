import type { DashboardApp } from "./routes/api.js";
import type { DashboardHttpMount, DashboardHttpObservation, DashboardHttpServerDeps, Transfer } from "./http-server.js";

export type Mount = { app: DashboardApp; accepts: (request: Request) => boolean; state: "open" | "closing" | "closed" | "failed";
  failures: unknown[]; closing?: Promise<void>; observation?: DashboardHttpObservation };

export function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

export function primaryFirstAggregate(primary: unknown, cleanup: unknown, message: string): AggregateError {
  return new AggregateError([primary, cleanup], message, { cause: primary });
}

export class HttpTransfers {
  readonly active = new Set<Transfer>();
  readonly unownedFailures: unknown[] = [];
  selected: Mount | undefined;
  closing = false;
  readonly deps: DashboardHttpServerDeps;

  constructor(deps: DashboardHttpServerDeps) {
    this.deps = deps;
  }

  shutDown(transfers: readonly Transfer[]): void {
    for (const transfer of transfers) {
      transfer.reason ??= "shutdown";
      transfer.response.destroy();
    }
  }

  mount(app: DashboardApp, accepts: (request: Request) => boolean, observation?: DashboardHttpObservation): DashboardHttpMount {
    if (this.closing || this.selected !== undefined) throw new Error("dashboard HTTP mount unavailable");
    const mount: Mount = { app, accepts, state: "open", failures: [], ...(observation === undefined ? {} : { observation }) };
    this.selected = mount;
    return Object.freeze({ close: (): Promise<void> => {
      if (mount.closing !== undefined) return mount.closing;
      mount.state = "closing";
      const owned = [...this.active].filter((transfer) => transfer.mount === mount);
      this.shutDown(owned);
      mount.closing = (async () => {
        await Promise.all(owned.map((transfer) => transfer.done));
        if (mount.failures.length > 0) {
          mount.state = "failed";
          throw new AggregateError([...mount.failures], "dashboard HTTP mount closure is unproved");
        }
        mount.state = "closed";
        this.selected = undefined;
      })();
      return mount.closing;
    } });
  }

  #retain(transfer: Transfer, failure: unknown): void {
    (transfer.mount?.failures ?? this.unownedFailures).push(failure);
  }

  settleFailure(transfer: Transfer, failure: Error, retainAfterObservation: "mount" | "owner" | "never" = "mount"): void {
    if (this.deps.onTransferError === undefined) {
      if (retainAfterObservation !== "never") this.#retain(transfer, new AggregateError([failure], "dashboard transfer failure had no local observer", { cause: failure }));
      return;
    }
    try {
      this.deps.onTransferError(failure);
    } catch (observerFailure: unknown) {
      this.#retain(transfer, primaryFirstAggregate(failure, observerFailure, "dashboard transfer and local failure observation both failed"));
      return;
    }
    if (retainAfterObservation === "owner" || (retainAfterObservation === "mount" && transfer.mount !== undefined)) this.#retain(transfer, failure);
  }

  async #cancel(transfer: Transfer, source: ReadableStreamDefaultReader<Uint8Array>, reason: unknown, settle: () => void): Promise<void> {
    const closed = new Error("dashboard response closed before finish");
    try {
      await source.cancel(reason);
    } catch (cleanup: unknown) {
      if (transfer.reason === "shutdown") this.#retain(transfer, cleanup);
      else this.settleFailure(transfer, primaryFirstAggregate(closed, cleanup, "dashboard response transfer and cancellation both failed"), "owner");
      return settle();
    }
    if (transfer.reason === "client") this.settleFailure(transfer, closed, "never");
    settle();
  }

  ownBody(response: Response, transfer: Transfer, request: Request, settle: () => void): Response {
    const source = (response.body as ReadableStream<Uint8Array>).getReader();
    let cancelling: Promise<void> | undefined;
    const cancel = (reason: unknown): Promise<void> => {
      transfer.reason ??= "client";
      if (cancelling === undefined) {
        transfer.response.off("close", onClose);
        cancelling = this.#cancel(transfer, source, reason ?? request.signal.reason, settle);
      }
      return cancelling;
    };
    const onClose = (): void => {
      if (!transfer.response.writableFinished) void cancel(undefined);
    };
    transfer.response.once("close", onClose);
    const finish = (): void => {
      transfer.response.off("close", onClose);
      settle();
    };
    const pull = async (controller: ReadableStreamDefaultController<Uint8Array>): Promise<void> => {
      try {
        const chunk = await source.read();
        if (cancelling === undefined) {
          if (chunk.done) {
            finish();
            controller.close();
          } else controller.enqueue(chunk.value);
          return;
        }
      } catch (error: unknown) {
        if (cancelling === undefined) {
          this.settleFailure(transfer, asError(error));
          finish();
          if (!transfer.response.headersSent) transfer.response.destroy();
          controller.error(error);
          return;
        }
      }
      try { controller.close(); } catch { return; }
    };
    const body = new ReadableStream<Uint8Array>({ pull, cancel }, { highWaterMark: 0 });
    return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
  }
}
