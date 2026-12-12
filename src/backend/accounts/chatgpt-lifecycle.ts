import { type ErrorCatalogCode, ERROR_CATALOG } from "../../models/failures/error-catalog.js";
import { type ChatGptAccountState, type ChatGptSignedOut, ChatGptImageMediaTypeSchema } from "../../models/dashboard/chatgpt-account.js";
import { z } from "zod";
import { ResponsesModelSchema } from "./chatgpt-responses-decoder.js";
import type { ChatGptCredentialRecord } from "../storage/configuration/chatgpt-credential-repository.js";
import { randomUUID } from "node:crypto";

export const AUTH = "https://auth.openai.com", RESOURCE = "https://api.openai.com/v1";

export const MODEL_CATALOG_MAX_BYTES = 2 * 1024 * 1024;

export const PLAN_SCOPES = ["offline_access", "resource.invoke", "chatgpt.tokens.use.direct"];

export type ChatGptAccountCode = Exclude<Extract<ErrorCatalogCode, `CHATGPT_${string}`>, `CHATGPT_CREDENTIAL_${string}`>;

export class ChatGptAccountError extends Error {
  constructor(readonly code: ChatGptAccountCode, readonly resetAtSeconds?: number, options?: ErrorOptions) { super(ERROR_CATALOG[code].text, options); this.name = "ChatGptAccountError"; }
}

export class ChatGptResourceClosureUnprovedError extends ChatGptAccountError {
  constructor(cause: unknown) { super("CHATGPT_RESOURCE_CLOSURE_UNPROVED"); this.name = "ChatGptResourceClosureUnprovedError"; this.cause = cause; }
}

export class ChatGptDeliveryUncertainError extends ChatGptAccountError {
  constructor(code: ChatGptAccountCode, options?: ErrorOptions) { super(code, undefined, options); }
}

export const fault = (code: ChatGptAccountCode) => new ChatGptAccountError(code);

export interface ChatGptAuthorization {
  readonly authorizationUrl: string;
  readonly expiresAt: string;
  readonly completion: Promise<ChatGptAccountState>;
  readonly signingIn: boolean;
  readonly held: boolean;
  cancel(): Promise<void>;
}

export type ChatGptAttemptStep = "starting" | "listening" | "exchanging" | "stored" | "settling";

export type ChatGptAttemptEvent = "listening" | "callback-accepted" | "session-stored" | "settle-ok" | "expire" | "cancel" | "callback-error" | "startup-failed";

export interface ChatGptAttempt { readonly generation: number; step: ChatGptAttemptStep; readonly cancel: () => Promise<void> }

export type ChatGptLifecycle =
  | { readonly phase: "idle"; readonly epoch: number }
  | { readonly phase: "signing-in"; readonly epoch: number; readonly attempt: ChatGptAttempt }
  | { readonly phase: "signing-out"; readonly epoch: number; readonly attempt: ChatGptAttempt | undefined; readonly lifetime: Promise<PromiseSettledResult<ChatGptSignedOut>> }
  | { readonly phase: "closed"; readonly epoch: number; readonly attempt: ChatGptAttempt | undefined; readonly lifetime: Promise<PromiseSettledResult<ChatGptSignedOut>> | undefined };

export type ChatGptLifecycleEvent =
  | { readonly kind: "sign-in" | "release" | "cancel"; readonly attempt: ChatGptAttempt }
  | { readonly kind: "sign-out" | "sign-out-done"; readonly lifetime: Promise<PromiseSettledResult<ChatGptSignedOut>> }
  | { readonly kind: "close" };

export function nextChatGptAttemptStep(step: ChatGptAttemptStep, event: ChatGptAttemptEvent): ChatGptAttemptStep | { readonly refused: "already-settling" | "out-of-order" | "session-stored" } {
  if (step === "settling") return { refused: "already-settling" };
  switch (event) {
    case "listening": return step === "starting" ? "listening" : { refused: "out-of-order" };
    case "callback-accepted": return step === "listening" ? "exchanging" : { refused: "out-of-order" };
    case "session-stored": return step === "exchanging" ? "stored" : { refused: "out-of-order" };
    case "expire": return step === "stored" ? { refused: "session-stored" } : "settling";
    case "settle-ok":
    case "cancel":
    case "callback-error":
    case "startup-failed": return "settling";
  }
}

export function nextChatGptLifecycle(state: ChatGptLifecycle, event: ChatGptLifecycleEvent): ChatGptLifecycle {
  switch (event.kind) {
    case "sign-in": case "release": case "cancel": return updateAttempt(state, event);
    case "sign-out": case "sign-out-done": return updateSignOut(state, event);
    case "close": return { phase: "closed", epoch: state.epoch + 1, attempt: "attempt" in state ? state.attempt : undefined, lifetime: "lifetime" in state ? state.lifetime : undefined };
  }
}

export const ChatGptOcrRequestSchema = z.strictObject({
  model: ResponsesModelSchema, instruction: z.string().min(1).max(100_000),
  input: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("image"), mediaType: ChatGptImageMediaTypeSchema, base64: z.string().min(1).max(28_000_000) }),
    z.strictObject({ kind: z.literal("pdf"), filename: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9 ._-]{0,127}\.pdf$/u), base64: z.string().min(1).max(28_000_000) }),
  ]),
});

export type ChatGptOcrRequest = z.infer<typeof ChatGptOcrRequestSchema>;

export interface ChatGptAccountAuthority {
  readonly revision: number | null;
  readonly attemptGeneration: number;
  readonly availability: "available" | "signed-out" | "expired" | "pending" | "closed" | "unavailable" | "disabled" | "limit-reached";
}

export function forgotten(record: ChatGptCredentialRecord): ChatGptCredentialRecord {
  return { ...record, revision: record.revision + 1, hostId: `urn:uuid:${randomUUID()}`, clientId: null, registration: null, session: null };
}

function updateAttempt(state: ChatGptLifecycle, event: Extract<ChatGptLifecycleEvent, { attempt: ChatGptAttempt }>): ChatGptLifecycle {
  switch (event.kind) {
    case "sign-in":
      if (state.phase === "closed") throw fault("CHATGPT_SERVICE_CLOSED");
      if (state.phase !== "idle") throw fault("CHATGPT_AUTH_BUSY");
      return { phase: "signing-in", epoch: state.epoch + 1, attempt: event.attempt };
    case "release":
      if (state.phase === "signing-in" && state.attempt === event.attempt) return { phase: "idle", epoch: state.epoch };
      if (state.phase === "signing-out" && state.attempt === event.attempt) return { ...state, attempt: undefined };
      return state;
    case "cancel": return (state.phase === "idle" || state.phase === "signing-in") && event.attempt.generation === state.epoch ? { ...state, epoch: state.epoch + 1 } : state;
  }
}

function updateSignOut(state: ChatGptLifecycle, event: Extract<ChatGptLifecycleEvent, { kind: "sign-out" | "sign-out-done" }>): ChatGptLifecycle {
  switch (event.kind) {
    case "sign-out":
      if (state.phase === "closed") return state;
      if (state.phase === "signing-out") throw fault("CHATGPT_AUTH_BUSY");
      return { phase: "signing-out", epoch: state.epoch + 1, attempt: state.phase === "signing-in" ? state.attempt : undefined, lifetime: event.lifetime };
    case "sign-out-done":
      if (state.phase !== "signing-out" || state.lifetime !== event.lifetime) return state;
      return state.attempt === undefined ? { phase: "idle", epoch: state.epoch } : { phase: "signing-in", epoch: state.epoch, attempt: state.attempt };
  }
}
