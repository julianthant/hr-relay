import type { ChildProcess } from "node:child_process";
import { z } from "zod";
import { systemClock, machineMonotonicMs, type Clock } from "../../../rules/time/clock.js";
import { ProviderAdapterOutcomeSchema, ProviderRequestEnvelopeSchema, type ProviderAdapterOutcome } from "../../../models/providers/providers.js";
import { deepFreeze } from "../../../rules/validation/immutability.js";
import type { ProviderAdapter, ProviderCallOptions } from "../../../workflow-kit/providers.js";

const RequestSchema = z.strictObject({ kind: z.literal("nominatim-request"), requestId: z.uuid(), deadlineMs: z.number().positive(), request: ProviderRequestEnvelopeSchema });
const CancelSchema = z.strictObject({ kind: z.literal("nominatim-cancel"), requestId: z.uuid() });
const ReplySchema = z.strictObject({ kind: z.literal("nominatim-reply"), requestId: z.uuid(), outcome: ProviderAdapterOutcomeSchema });

class NominatimReplySendError extends Error {
  constructor(cause: unknown) {
    super("nominatim-reply-send-failed", { cause });
    this.name = "NominatimReplySendError";
  }
}

const NOMINATIM_OWNER_STATES = deepFreeze(["running", "stopping", "stopped", "stop-failed"] as const);
export type NominatimOwnerState = (typeof NOMINATIM_OWNER_STATES)[number];
export type NominatimOwnerEvent =
  | { readonly type: "request" }
  | { readonly type: "attach" }
  | { readonly type: "stop" }
  | { readonly type: "drained" }
  | { readonly type: "drain-timeout" };
type NominatimOwnerRefusal = "not-stopping" | "adapter-unavailable" | "channel-unavailable";
type NominatimOwnerTransition = { readonly state: NominatimOwnerState } | { readonly refused: NominatimOwnerRefusal };
type OwnerState =
  | { phase: "running" }
  | { phase: "stopping"; done: Promise<void> }
  | { phase: "stopped"; done: Promise<void> }
  | { phase: "stop-failed"; done: Promise<void>; error: Error };

const NOT_STOPPING = { refused: "not-stopping" } as const;
const UNAVAILABLE = { refused: "adapter-unavailable" } as const;
const CHANNEL = { refused: "channel-unavailable" } as const;
const NOMINATIM_OWNER_TRANSITIONS = deepFreeze({
  running: { request: { state: "running" }, attach: { state: "running" }, stop: { state: "stopping" }, drained: NOT_STOPPING, "drain-timeout": NOT_STOPPING },
  stopping: { request: UNAVAILABLE, attach: CHANNEL, stop: { state: "stopping" }, drained: { state: "stopped" }, "drain-timeout": { state: "stop-failed" } },
  stopped: { request: UNAVAILABLE, attach: CHANNEL, stop: { state: "stopped" }, drained: NOT_STOPPING, "drain-timeout": NOT_STOPPING },
  "stop-failed": { request: UNAVAILABLE, attach: CHANNEL, stop: { state: "stop-failed" }, drained: NOT_STOPPING, "drain-timeout": NOT_STOPPING },
} as const satisfies Record<NominatimOwnerState, Record<NominatimOwnerEvent["type"], NominatimOwnerTransition>>);

function transitionNominatimOwner(phase: NominatimOwnerState, event: NominatimOwnerEvent): NominatimOwnerTransition {
  return NOMINATIM_OWNER_TRANSITIONS[phase][event.type];
}

for (const phase of NOMINATIM_OWNER_STATES) {
  if (NOMINATIM_OWNER_TRANSITIONS[phase] === undefined) throw new Error(`nominatim-owner-table-incomplete:${phase}`);
}

function unavailable(clock: Clock, code: "aborted" | "timeout" | "adapter-unavailable"): ProviderAdapterOutcome {
  const messages = { aborted: "Nominatim request was cancelled.", timeout: "Nominatim request deadline elapsed.", "adapter-unavailable": "Nominatim parent is unavailable; the request was not retried." };
  return ProviderAdapterOutcomeSchema.parse({ response: { state: "unavailable", reason: { code, message: messages[code] } }, evidence: { summary: messages[code], capturedAt: clock.now().toISOString() } });
}

type IpcFamilyRegistry = Readonly<{ register(family: string, handler: (message: Readonly<{ kind: string }>, handle: unknown) => void): void }>;

type OwnerInput = Readonly<{
  adapter: (fetchFn: typeof fetch) => ProviderAdapter<"geocode.nominatim">;
  fetchFn?: typeof fetch;
  clock?: Clock;
}>;

class NominatimOwner {
  private readonly clock: Clock;
  private readonly waiting = new Map<AbortController, () => Promise<void>>();
  private readonly detachments = new Set<() => void>();
  private nextStart: number | undefined;
  private active: { controller: AbortController; done: Promise<void> } | undefined;
  private state: OwnerState = { phase: "running" };
  private adapter: ProviderAdapter<"geocode.nominatim"> | undefined;

  constructor(private readonly input: OwnerInput) {
    this.clock = input.clock ?? systemClock;
  }

  private requestQueued(): boolean {
    const cell = transitionNominatimOwner(this.state.phase, { type: "request" });
    return "state" in cell && cell.state === "running";
  }
  private startNext(): void {
    if (this.active || !this.requestQueued()) return;
    const next = this.waiting.entries().next();
    if (next.done) return;
    const [controller, run] = next.value;
    this.waiting.delete(controller);
    this.active = { controller, done: Promise.resolve().then(run) };
  }


  private async work(request: z.infer<typeof ProviderRequestEnvelopeSchema>, options: ProviderCallOptions,
    controller: AbortController, cancelled: () => ProviderAdapterOutcome): Promise<ProviderAdapterOutcome> {
    for (;;) {
      if (controller.signal.aborted || !this.requestQueued() || this.clock.monotonicMs() >= options.deadlineMonotonicMs) return cancelled();
      this.nextStart ??= machineMonotonicMs() + 1000;
      const waitMs = this.nextStart - machineMonotonicMs();
      if (waitMs <= 0) break;
      await new Promise<void>(done => {
        const wake = () => { clearTimeout(wait); done(); };
        const wait = setTimeout(() => { controller.signal.removeEventListener("abort", wake); done(); }, Math.ceil(waitMs));
        controller.signal.addEventListener("abort", wake, { once: true });
      });
    }
    try {
      this.adapter ??= this.input.adapter((...args) => {
        try { return (this.input.fetchFn ?? fetch)(...args); }
        finally { this.nextStart = machineMonotonicMs() + 1000; }
      });
      return ProviderAdapterOutcomeSchema.parse(await this.adapter.invoke(request, { ...options, signal: controller.signal }));
    } catch { return unavailable(this.clock, controller.signal.aborted ? (options.signal.aborted ? "aborted" : "timeout") : "adapter-unavailable"); }
  }

  async invoke(requestInput: unknown, options: ProviderCallOptions): Promise<ProviderAdapterOutcome> {
    const request = ProviderRequestEnvelopeSchema.parse(requestInput);
    if (request.capability !== "geocode.nominatim") throw new Error("nominatim-capability-mismatch");
    if (!this.requestQueued() || options.signal.aborted) return unavailable(this.clock, this.requestQueued() ? "aborted" : "adapter-unavailable");
    const remaining = options.deadlineMonotonicMs - this.clock.monotonicMs();
    if (remaining <= 0 || remaining > 2_147_483_647) return unavailable(this.clock, "timeout");
    const controller = new AbortController();
    const abort = () => controller.abort();
    options.signal.addEventListener("abort", abort, { once: true });
    const timer = setTimeout(abort, remaining);
    const cancelled = () => unavailable(this.clock, this.requestQueued() ? (options.signal.aborted ? "aborted" : "timeout") : "adapter-unavailable");
    const work = () => this.work(request, options, controller, cancelled);
    const { promise, resolve, reject } = Promise.withResolvers<ProviderAdapterOutcome>();
    const cancel = () => {
      this.waiting.delete(controller);
      resolve(cancelled());
    };
    controller.signal.addEventListener("abort", cancel, { once: true });
    this.waiting.set(controller, () => work().finally(() => {
      this.active = undefined;
      this.startNext();
    }).then(resolve, reject));
    try {
      if (options.signal.aborted) abort();
      this.startNext();
      return await promise;
    } finally {
      controller.signal.removeEventListener("abort", cancel);
      clearTimeout(timer);
      options.signal.removeEventListener("abort", abort);
    }
  }

  attach(child: ChildProcess, router: IpcFamilyRegistry): void {
    const attached = transitionNominatimOwner(this.state.phase, { type: "attach" });
    if (!("state" in attached) || attached.state !== "running" || !child.connected) throw new Error("nominatim-parent-channel-unavailable");
    const requests = new Map<string, AbortController>();
    const failChannel = (error: Error): void => {
      try { child.emit("error", error); }
      finally { if (child.connected) child.disconnect(); }
    };
    const replyFailed = (cause: unknown): void => failChannel(new NominatimReplySendError(cause));
    const receive = (value: unknown) => {
      const cancellation = CancelSchema.safeParse(value);
      if (cancellation.success) { requests.get(cancellation.data.requestId)?.abort(); return; }
      const parsed = RequestSchema.safeParse(value);
      if (!parsed.success || parsed.data.request.capability !== "geocode.nominatim" || requests.has(parsed.data.requestId)) { disconnect(); return; }
      const message = parsed.data;
      const controller = new AbortController();
      requests.set(message.requestId, controller);
      void this.invoke(message.request, { requestId: message.requestId, signal: controller.signal,
        deadlineMonotonicMs: this.clock.monotonicMs() + message.deadlineMs - machineMonotonicMs() }).then(outcome => {
        if (!child.connected || controller.signal.aborted) return;
        try {
          child.send({ kind: "nominatim-reply", requestId: message.requestId, outcome }, error => {
            if (error) replyFailed(error);
          });
        } catch (error) { replyFailed(error); }
      }).finally(() => requests.delete(message.requestId)).catch((cause: unknown) => {
        failChannel(cause instanceof Error ? cause : new Error("nominatim-invoke-failed", { cause }));
      });
    };
    const disconnect = () => {
      child.removeListener("disconnect", disconnect);
      child.removeListener("exit", disconnect);
      for (const controller of requests.values()) controller.abort();
      requests.clear();
      this.detachments.delete(disconnect);
    };
    router.register("nominatim-", receive);
    child.once("disconnect", disconnect);
    child.once("exit", disconnect);
    this.detachments.add(disconnect);
  }

  stop(): Promise<void> {
    const cell = transitionNominatimOwner(this.state.phase, { type: "stop" });
    if ("refused" in cell) throw new Error(`nominatim-owner-${cell.refused}`);
    if (cell.state === this.state.phase && this.state.phase !== "running") return this.state.done;
    if (cell.state !== "stopping" || this.state.phase !== "running") throw new Error("nominatim-owner-not-stopping");
    let resolveDone: () => void = () => {};
    let rejectDone: (error: Error) => void = () => {};
    const done = new Promise<void>((resolve, reject) => { resolveDone = resolve; rejectDone = reject; });
    this.state = { phase: "stopping", done };
    const fail = (error: Error) => {
      const failure = this.state.phase === "stop-failed" ? this.state.error : error;
      this.state = { phase: "stop-failed", done, error: failure };
      rejectDone(failure);
    };
    void (async () => {
      try {
        this.active?.controller.abort();
        for (const controller of this.waiting.keys()) controller.abort();
        const deadline = this.clock.monotonicMs() + 5000;
        let drained = false;
        void (this.active?.done ?? Promise.resolve()).then(() => { drained = true; });
        while (!drained) {
          if (this.clock.monotonicMs() >= deadline) {
            const timeout = transitionNominatimOwner(this.state.phase, { type: "drain-timeout" });
            this.assertTimeout(timeout);
            const error = new Error("nominatim-owner-closure-unproven");
            this.state = { phase: "stop-failed", done, error };
            throw error;
          }
          await new Promise<void>(wake => setTimeout(wake, 1));
        }
        const drainedCell = transitionNominatimOwner(this.state.phase, { type: "drained" });
        if (!("state" in drainedCell) || drainedCell.state !== "stopped") throw new Error("nominatim-owner-not-stopping");
        this.state = { phase: "stopped", done };
        for (const detach of this.detachments) detach();
        resolveDone();
      } catch (caught) {
        fail(caught instanceof Error ? caught : new Error("nominatim-owner-closure-unproven"));
      }
    })();
    return done;
  }

  private assertTimeout(timeout: NominatimOwnerTransition) {
    if (!("state" in timeout) || timeout.state !== "stop-failed") throw new Error("nominatim-owner-not-stopping");
  }
}

export function createNominatimService(input: OwnerInput) {
  const owner = new NominatimOwner(input);
  return Object.freeze({ invoke: owner.invoke.bind(owner), attach: owner.attach.bind(owner), stop: owner.stop.bind(owner) });
}

export function createNominatimWorkerAdapter(clock: Clock = systemClock) {
  const pending = new Map<string, (outcome: ProviderAdapterOutcome) => void>();
  let stopped = false;
  let routed = false;
  const disconnect = () => { stopped = true; for (const finish of [...pending.values()]) finish(unavailable(clock, "adapter-unavailable")); };
  const receive = (value: unknown) => {
    const reply = ReplySchema.safeParse(value);
    if (reply.success) pending.get(reply.data.requestId)?.(reply.data.outcome); else disconnect();
  };
  let listening = false;
  return Object.freeze({ capability: "geocode.nominatim" as const,
    attach(router: IpcFamilyRegistry): void { router.register("nominatim-", receive); routed = true; },
    async invoke(requestInput: unknown, options: ProviderCallOptions): Promise<ProviderAdapterOutcome> {
      const request = ProviderRequestEnvelopeSchema.parse(requestInput);
      if (request.capability !== "geocode.nominatim") throw new Error("nominatim-capability-mismatch");
      if (stopped || !routed || !process.connected || process.send === undefined) return unavailable(clock, "adapter-unavailable");
      if (!listening) { process.once("disconnect", disconnect); listening = true; }
      if (options.signal.aborted) return unavailable(clock, "aborted");
      const remaining = options.deadlineMonotonicMs - clock.monotonicMs();
      if (remaining <= 0 || remaining > 2_147_483_647) return unavailable(clock, "timeout");
      if (pending.has(options.requestId)) throw new Error("nominatim-request-already-pending");
      return new Promise<ProviderAdapterOutcome>(done => {
        const cancel = (code: "aborted" | "timeout") => {
          if (process.connected) process.send?.({ kind: "nominatim-cancel", requestId: options.requestId }, () => {});
          finish(unavailable(clock, code));
        };
        const abort = () => cancel("aborted");
        const timer = setTimeout(() => cancel("timeout"), remaining);
        const finish = (outcome: ProviderAdapterOutcome) => {
          if (!pending.delete(options.requestId)) return;
          clearTimeout(timer);
          options.signal.removeEventListener("abort", abort);
          done(outcome);
        };
        pending.set(options.requestId, finish);
        options.signal.addEventListener("abort", abort, { once: true });
        process.send?.({ kind: "nominatim-request", requestId: options.requestId, deadlineMs: machineMonotonicMs() + remaining, request }, error => {
          if (error !== null) finish(unavailable(clock, "adapter-unavailable"));
        });
        if (options.signal.aborted) abort();
      });
    },
    async stop(): Promise<void> {
      for (const requestId of pending.keys()) if (process.connected) process.send?.({ kind: "nominatim-cancel", requestId }, () => {});
      disconnect();
      process.removeListener("disconnect", disconnect);
    },
  });
}
