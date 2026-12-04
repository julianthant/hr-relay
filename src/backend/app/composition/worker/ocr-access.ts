import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { RuntimeProfile } from "../../../../models/config/define-runtime-isolation.js";
import { AssistantAccessModeSchema } from "../../../../models/dashboard/chatgpt-account.js";
import type { Clock } from "../../../../rules/time/clock.js";
import type { ContentAddressedArtifactWriter } from "../../../../workflow-kit/artifacts.js";
import type { createAssistantApiKeyAccount } from "../../../accounts/assistant-api-key-account.js";
import type { createChatGptAccountService, ChatGptAccountService } from "../../../accounts/chatgpt-account-service.js";
import { CHATGPT_OCR_PROVIDER_POLICY } from "../../../processing/providers/chatgpt-ocr-policy.js";
import type { IpcRouter } from "../../../runtime/workers/worker-ipc-router.js";
import { hasUnprovedSourceClosure } from "../../../storage/source-closure.js";
import type { WorkerOcrAdapter } from "./run-resources.js";

const ModeRequest = z.strictObject({ kind: z.literal("ocr-access-request"), requestId: z.uuid() });
const ModeReply = z.strictObject({ kind: z.literal("ocr-access-reply"), requestId: z.uuid(), mode: AssistantAccessModeSchema.nullable() });
type Mode = z.infer<typeof AssistantAccessModeSchema>;
type Send<Message> = (message: Message, done: (error: Error | null) => void) => void;

export function attachWorkerOcrMode(router: IpcRouter, send: Send<z.infer<typeof ModeReply>>, read: () => Mode): void {
  router.register(ModeRequest.shape.kind.value, raw => {
    const request = ModeRequest.safeParse(raw);
    if (!request.success) return;
    let mode: Mode | null;
    try { mode = read(); } catch { mode = null; }
    send({ kind: "ocr-access-reply", requestId: request.data.requestId, mode }, () => {});
  });
}

export function createWorkerOcrModeReader(router: IpcRouter, send: Send<z.infer<typeof ModeRequest>>) {
  const pending = new Map<string, (value: Mode | null) => void>();
  router.register(ModeReply.shape.kind.value, raw => {
    const reply = ModeReply.safeParse(raw);
    if (reply.success) pending.get(reply.data.requestId)?.(reply.data.mode);
  });
  return async (caller?: AbortSignal): Promise<Mode | undefined> => {
    const deadline = AbortSignal.timeout(5_000);
    const signal = caller === undefined ? deadline : AbortSignal.any([caller, deadline]);
    const requestId = randomUUID();
    const { promise, resolve } = Promise.withResolvers<Mode | null>();
    const fail = () => resolve(null);
    pending.set(requestId, resolve);
    signal.addEventListener("abort", fail, { once: true });
    try {
      if (signal.aborted) fail();
      else send({ kind: "ocr-access-request", requestId }, error => { if (error !== null) fail(); });
      const mode = await promise;
      return signal.aborted ? undefined : mode ?? undefined;
    } finally {
      signal.removeEventListener("abort", fail);
      pending.delete(requestId);
    }
  };
}

type Subscription = Pick<ChatGptAccountService, "withOcrOperation" | "close">;

interface WorkerOcrInput {
  readonly profile: RuntimeProfile;
  readonly clock: Clock;
  readonly artifacts: Pick<ContentAddressedArtifactWriter, "open">;
  readonly readMode: (signal?: AbortSignal) => Promise<Mode | undefined>;
  readonly createSubscription: (factory: typeof createChatGptAccountService) => Subscription;
  readonly keyOptions?: Parameters<typeof createAssistantApiKeyAccount>[0];
  assertCurrent(): void;
}

function createWorkerOcrAccount(input: WorkerOcrInput) {
  let subscription: Subscription | undefined;
  let keyAccount: ReturnType<typeof createAssistantApiKeyAccount>;
  let closureFailure: { readonly error: unknown } | undefined;
  const retainClosure = (error: unknown) => { closureFailure ??= { error }; };
  const account: Pick<Subscription, "withOcrOperation"> = {
    async withOcrOperation(readPage, signal, check) {
      const { ChatGptAccountError, ChatGptResourceClosureUnprovedError, createChatGptAccountService } = await import("../../../accounts/chatgpt-account-service.js");
      const assertCurrent = () => {
        if (closureFailure !== undefined) throw new ChatGptResourceClosureUnprovedError(closureFailure.error);
        if (signal?.aborted === true) throw new ChatGptAccountError("CHATGPT_OCR_CANCELLED");
        check?.();
      };
      assertCurrent();
      const mode = input.profile === "production" ? "subscription" : await input.readMode(signal);
      assertCurrent();
      if (mode === "subscription") {
        subscription ??= input.createSubscription(createChatGptAccountService);
        return subscription.withOcrOperation(readPage, signal, check);
      }
      if (mode !== "api-key") throw new ChatGptAccountError("CHATGPT_AUTH_UNAVAILABLE");
      if (keyAccount === undefined) {
        const { createAssistantApiKeyAccount } = await import("../../../accounts/assistant-api-key-account.js");
        assertCurrent();
        try { keyAccount ??= createAssistantApiKeyAccount({ ...input.keyOptions, retainOcrClosure: retainClosure }); }
        catch (error) {
          if (!hasUnprovedSourceClosure(error)) throw error;
          retainClosure(error);
          throw new ChatGptResourceClosureUnprovedError(error);
        }
      }
      if (keyAccount === undefined) throw new ChatGptAccountError("CHATGPT_AUTH_UNAVAILABLE");
      return keyAccount.withOcrOperation(readPage, signal, check);
    },
  };
  return { account, async close() {
    await subscription?.close();
    if (closureFailure !== undefined) throw closureFailure.error;
  } };
}

export function composeWorkerOcr(input: WorkerOcrInput) {
  const { account, close } = createWorkerOcrAccount(input);
  const stop = new AbortController();
  const inFlight = new Set<ReturnType<WorkerOcrAdapter["invoke"]>>();
  let adapter: WorkerOcrAdapter | undefined;
  const invoke: WorkerOcrAdapter["invoke"] = async (request, options) => {
    if (adapter === undefined) {
      const { createChatGptOcrAdapter, CHATGPT_OCR_MODEL } = await import("../../../processing/providers/chatgpt-ocr-adapter.js");
      options.signal.throwIfAborted();
      input.assertCurrent();
      adapter ??= createChatGptOcrAdapter({ artifacts: input.artifacts, clock: input.clock, model: CHATGPT_OCR_MODEL,
        assertCurrent: input.assertCurrent, account });
    }
    return adapter.invoke(request, options);
  };
  const ocr = Object.freeze<WorkerOcrAdapter>({
    capability: "ocr.extract", policy: CHATGPT_OCR_PROVIDER_POLICY,
    invoke(request, options) {
      const operation = invoke(request, { ...options, signal: AbortSignal.any([options.signal, stop.signal]) });
      inFlight.add(operation);
      const settled = () => { inFlight.delete(operation); };
      void operation.then(settled, settled);
      return operation;
    },
  });
  return Object.freeze({ adapter: ocr, async close() {
    stop.abort();
    await Promise.allSettled(inFlight);
    await close();
  } });
}
