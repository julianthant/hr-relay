import type { z } from "zod";
import type { DebugEventSchema } from "../../models/events/timeline.js";
import type { AssistantModelCatalog } from "../../models/dashboard/assistant.js";
import type { ChatGptAccountStatus } from "../../models/dashboard/chatgpt-account.js";
import { type ChatGptCredentialRecord, createChatGptCredentialRepository, type ChatGptCredentialTransaction, forgotten } from "../storage/configuration/chatgpt-credential-repository.js";
import { hasUnprovedSourceClosure } from "../storage/source-closure.js";
import type { ChatGptAccountServiceOptions } from "./chatgpt-account-service.js";
import { type ChatGptLifecycle, type ChatGptAccountAuthority } from "./chatgpt-lifecycle.js";
import type { StatusCheck } from "./chatgpt-status.js";

export function createAccountContext(options: ChatGptAccountServiceOptions, resolveTransport: () => {
  transport: NonNullable<ChatGptAccountServiceOptions["fetch"]>;
  transportSource: () => "native" | "injected";
}) {
  const credentialRepository = createChatGptCredentialRepository({ admission: options.admission, stateRoot: options.stateRoot, ...options.credentialHooks });
  const { transport, transportSource } = resolveTransport(), clock = options.clock;
  const requests = new Set<AbortController>();
  const accesses = new Set<Promise<ChatGptCredentialRecord>>();
  const inferenceLifetimes = new Set<Promise<void>>();
  const closureFailures = new Map<Error, readonly unknown[]>();
  function retainResourceClosure(error: Error, ...owners: readonly unknown[]): void {
    closureFailures.set(error, [...(closureFailures.get(error) ?? []), ...owners]);
  }
  function retainCredentialClosure(error: unknown): void {
    if (error instanceof Error && hasUnprovedSourceClosure(error)) retainResourceClosure(error, credentialRepository, options.admission);
  }
  const repository = {
    read(): ChatGptCredentialRecord | undefined {
      try { return credentialRepository.read(); }
      catch (error) { retainCredentialClosure(error); throw error; }
    },
    async withLock<T>(operation: (transaction: ChatGptCredentialTransaction, clearedSignIn: boolean) => Promise<T>): Promise<T> {
      try {
        return await credentialRepository.withLock(transaction => {
          const current = transaction.read();
          const lapsed = current !== undefined && current.registration !== null && current.session === null;
          if (lapsed) transaction.replace(forgotten(current), current.revision);
          return operation(transaction, lapsed);
        });
      }
      catch (error) { retainCredentialClosure(error); throw error; }
    },
  };
  const writtenAuthorities = new WeakMap<Error, ChatGptAccountAuthority>();
  const authorityViews = new WeakSet<ChatGptAccountAuthority>();
  const mutable: {
    debugEvents: { emit(event: Omit<z.input<typeof DebugEventSchema>, "build" | "pid">): void } | undefined;
    lifecycle: ChatGptLifecycle;
    rejectedSessionToken: string | undefined;
    planFailureToken: string | undefined;
    observedCatalog: { readonly catalog: AssistantModelCatalog; readonly epoch: number; readonly clientId: string | null } | undefined;
    cachedStatus: { key: string; value: ChatGptAccountStatus; modelSlugs: readonly string[] } | undefined;
    statusCheck: StatusCheck | undefined;
  } = { debugEvents: undefined, lifecycle: { phase: "idle", epoch: 0 }, rejectedSessionToken: undefined, planFailureToken: undefined, observedCatalog: undefined, cachedStatus: undefined, statusCheck: undefined };
  const ctx = { options, credentialRepository, transport, transportSource, clock, requests, accesses, inferenceLifetimes, closureFailures, retainResourceClosure, retainCredentialClosure, repository, writtenAuthorities, authorityViews, ...mutable };
  return ctx;
}

export type AccountContext = ReturnType<typeof createAccountContext>;
