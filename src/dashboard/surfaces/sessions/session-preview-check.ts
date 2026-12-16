import { CommandResultSchema, type DashboardCommandRequest } from "../../../rules/commands/commands.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { commandAttemptView } from "../../app/commands/command-outcome.js";
import { READBACK_READ_DEADLINE_MS } from "../../app/commands/command-readback.js";
import { readWithDeadline } from "../../client/read-deadline.js";
import { attemptResult, attemptValid, executionOptions, readAttempt, requireBinding, scopeMatches, uncertainResult, type NativeAttempt, type PortContext, type RetainedAttempt } from "./session-preview-attempt.js";
import type { SessionCommandBinding, SessionPreviewRequest, SessionPreviewResult } from "./session-preview-contract.js";

type CheckScope = Readonly<{ ctx: PortContext; binding: SessionCommandBinding; attempt: NativeAttempt; signal?: AbortSignal | undefined }>;
type ReplyParse = ReturnType<typeof CommandResultSchema.safeParse>;

const intent = ({ requestedAt: _at, requestedBy: _by, source: _source, ...rest }: DashboardCommandRequest) => canonicalJsonStringify(rest);
const sameIntent = (recorded: DashboardCommandRequest, sent: DashboardCommandRequest) => intent(recorded) === intent(sent);

async function observeRecorded(scope: CheckScope, reply: ReplyParse, sent: DashboardCommandRequest) {
  if (reply.success && (reply.data.state === "applied" || reply.data.state === "already-applied")) return reply.data;
  const { binding, signal } = scope;
  const record = await readWithDeadline(requestSignal => binding.client.workerCommandResult(sent.commandId, requestSignal), "READBACK_DEADLINE", READBACK_READ_DEADLINE_MS, signal);
  return record.state === "recorded" && sameIntent(record.request, sent) ? record.result : undefined;
}

async function settledOutcome(scope: CheckScope, commandId: string, retained: RetainedAttempt) {
  const outcome = retained.outcome;
  if (outcome === undefined || commandAttemptView(outcome).view !== "unknown") return outcome;
  const { ctx, binding, attempt, signal } = scope;
  const reply = CommandResultSchema.safeParse(outcome.reply);
  return binding.executor.check(commandId, { ...executionOptions(ctx, attempt, binding, signal),
    observe: sent => observeRecorded(scope, reply, sent) });
}

async function commandVerdict(scope: CheckScope, request: SessionPreviewRequest, commandId: string): Promise<SessionPreviewResult | undefined> {
  const { binding } = scope;
  const retained = binding.executor.retainedAttempts().find(entry => entry.request.commandId === commandId);
  if (retained === undefined) return undefined;
  if (!scopeMatches(binding, retained)) return uncertainResult(request);
  const settled = await settledOutcome(scope, commandId, retained);
  if (settled?.kind === "refused" && settled.reason === undefined) return { id: request.id, state: "refused", message: settled.feedback.text, code: settled.feedback.code };
  return settled?.kind === "confirmed" ? undefined : uncertainResult(request);
}

async function verifyAttempt(scope: CheckScope, request: SessionPreviewRequest): Promise<SessionPreviewResult> {
  const { ctx, binding, attempt, signal } = scope;
  for (const command of attempt.commands) {
    const verdict = await commandVerdict(scope, request, command.commandId);
    if (verdict !== undefined) return verdict;
  }
  await readAttempt(ctx, attempt, binding, signal);
  if (!attemptValid(ctx, attempt, binding)) return uncertainResult(request);
  return attemptResult(ctx, request, attempt);
}

export async function checkCommand(ctx: PortContext, request: SessionPreviewRequest, signal?: AbortSignal): Promise<SessionPreviewResult> {
  const binding = requireBinding(ctx);
  const attempt = ctx.attempts.get(request.id);
  if (attempt === undefined || attempt.body !== JSON.stringify(request) || !attemptValid(ctx, attempt, binding)) return uncertainResult(request);
  try {
    return await verifyAttempt({ ctx, binding, attempt, signal }, request);
  } catch (cause) {
    attempt.cause = cause;
    return uncertainResult(request);
  } finally { attempt.snapshot = undefined; }
}
