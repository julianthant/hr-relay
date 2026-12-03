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

/** Today's geocode-owner lifecycle. Pacing stays on the machine clock; closure follows the service clock. */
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

/** The pipe router's registration port; the router itself lives in the worker runtime. */
type IpcFamilyRegistry = Readonly<{ register(family: string, handler: (message: Readonly<{ kind: string }>, handle: unknown) => void): void }>;

export function createNominatimService(input: Readonly<{
  adapter: (fetchFn: typeof fetch) => ProviderAdapter<"geocode.nominatim">;
  fetchFn?: typeof fetch;
  clock?: Clock;
}>) {
  const clock = input.clock ?? systemClock;
  const waiting = new Map<AbortController, () => Promise<void>>();
  const detachments = new Set<() => void>();
  let nextStart: number | undefined;
  let active: { controller: AbortController; done: Promise<void> } | undefined;
  let state: OwnerState = { phase: "running" };
  let adapter: ProviderAdapter<"geocode.nominatim"> | undefined;
  const requestQueued = (): boolean => {
    const cell = transitionNominatimOwner(state.phase, { type: "request" });
    return "state" in cell && cell.state === "running";
  };
  function startNext(): void {
    if (active || !requestQueued()) return;
    const next = waiting.entries().next();
    if (next.done) return;
    const [controller, run] = next.value;
    waiting.delete(controller);
    // Shutdown must still wait for an active fetch after its caller has left.
    active = { controller, done: Promise.resolve().then(run) };
  }

  async function invoke(requestInput: unknown, options: ProviderCallOptions): Promise<ProviderAdapterOutcome> {
    const request = ProviderRequestEnvelopeSchema.parse(requestInput);
    if (request.capability !== "geocode.nominatim") throw new Error("nominatim-capability-mismatch");
    if (!requestQueued() || options.signal.aborted) return unavailable(clock, requestQueued() ? "aborted" : "adapter-unavailable");
    const remaining = options.deadlineMonotonicMs - clock.monotonicMs();
    if (remaining <= 0 || remaining > 2_147_483_647) return unavailable(clock, "timeout");
    const controller = new AbortController();
    const abort = () => controller.abort();
    options.signal.addEventListener("abort", abort, { once: true });
    const timer = setTimeout(abort, remaining);
    const cancelled = () => unavailable(clock, requestQueued() ? (options.signal.aborted ? "aborted" : "timeout") : "adapter-unavailable");
    const work = async (): Promise<ProviderAdapterOutcome> => {
      for (;;) {
        if (controller.signal.aborted || !requestQueued() || clock.monotonicMs() >= options.deadlineMonotonicMs) return cancelled();
        nextStart ??= machineMonotonicMs() + 1000;
        const waitMs = nextStart - machineMonotonicMs();
        if (waitMs <= 0) break;
        await new Promise<void>(done => {
          const wake = () => { clearTimeout(wait); done(); };
          const wait = setTimeout(() => { controller.signal.removeEventListener("abort", wake); done(); }, Math.ceil(waitMs));
          controller.signal.addEventListener("abort", wake, { once: true });
        });
      }
      try {
        adapter ??= input.adapter((...args) => {
          try { return (input.fetchFn ?? fetch)(...args); }
          finally { nextStart = machineMonotonicMs() + 1000; }
        });
        return ProviderAdapterOutcomeSchema.parse(await adapter.invoke(request, { ...options, signal: controller.signal }));
      } catch { return unavailable(clock, controller.signal.aborted ? (options.signal.aborted ? "aborted" : "timeout") : "adapter-unavailable"); }
    };
    const { promise, resolve, reject } = Promise.withResolvers<ProviderAdapterOutcome>();
    const cancel = () => {
      waiting.delete(controller);
      resolve(cancelled());
    };
    controller.signal.addEventListener("abort", cancel, { once: true });
    waiting.set(controller, () => work().finally(() => {
      active = undefined;
      startNext();
    }).then(resolve, reject));
    try {
      if (options.signal.aborted) abort();
      startNext();
      return await promise;
    } finally {
      controller.signal.removeEventListener("abort", cancel);
      clearTimeout(timer);
      options.signal.removeEventListener("abort", abort);
    }
  }

  /** The child pipe's router owns the `message` listener; this family answers `nominatim-request` and `nominatim-cancel`. */
  function attach(child: ChildProcess, router: IpcFamilyRegistry): void {
    const attached = transitionNominatimOwner(state.phase, { type: "attach" });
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
      void invoke(message.request, { requestId: message.requestId, signal: controller.signal,
        deadlineMonotonicMs: clock.monotonicMs() + message.deadlineMs - machineMonotonicMs() }).then(outcome => {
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
      detachments.delete(disconnect);
    };
    router.register("nominatim-", receive);
    child.once("disconnect", disconnect);
    child.once("exit", disconnect);
    detachments.add(disconnect);
  }

  return Object.freeze({ invoke, attach,
    stop(): Promise<void> {
      const cell = transitionNominatimOwner(state.phase, { type: "stop" });
      if ("refused" in cell) throw new Error(`nominatim-owner-${cell.refused}`);
      if (cell.state === state.phase && state.phase !== "running") return state.done;
      if (cell.state !== "stopping" || state.phase !== "running") throw new Error("nominatim-owner-not-stopping");
      let resolveDone: () => void = () => {};
      let rejectDone: (error: Error) => void = () => {};
      const done = new Promise<void>((resolve, reject) => { resolveDone = resolve; rejectDone = reject; });
      state = { phase: "stopping", done };
      const fail = (error: Error) => {
        const failure = state.phase === "stop-failed" ? state.error : error;
        state = { phase: "stop-failed", done, error: failure };
        rejectDone(failure);
      };
      void (async () => {
        try {
          active?.controller.abort();
          for (const controller of waiting.keys()) controller.abort();
          const deadline = clock.monotonicMs() + 5000;
          let drained = false;
          void (active?.done ?? Promise.resolve()).then(() => { drained = true; });
          while (!drained) {
            if (clock.monotonicMs() >= deadline) {
              const timeout = transitionNominatimOwner(state.phase, { type: "drain-timeout" });
              if (!("state" in timeout) || timeout.state !== "stop-failed") throw new Error("nominatim-owner-not-stopping");
              const error = new Error("nominatim-owner-closure-unproven");
              state = { phase: "stop-failed", done, error };
              throw error;
            }
            await new Promise<void>(wake => setTimeout(wake, 1));
          }
          const drainedCell = transitionNominatimOwner(state.phase, { type: "drained" });
          if (!("state" in drainedCell) || drainedCell.state !== "stopped") throw new Error("nominatim-owner-not-stopping");
          state = { phase: "stopped", done };
          for (const detach of detachments) detach();
          resolveDone();
        } catch (caught) {
          fail(caught instanceof Error ? caught : new Error("nominatim-owner-closure-unproven"));
        }
      })();
      return done;
    },
  });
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
    /** Registers the reply family on the child's router; without it every request is unavailable. */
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
