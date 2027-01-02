import { SavedWriteAnswerRequestSchema } from "../../../rules/commands/commands.js";
import { parsedCommand, ready, refused, sameServed, type ComposeInput } from "./command-compose.js";
import type { ComposedCommand } from "./command-dispatch.js";

export function composeReferenceRowChoice({ action, target, context, envelope }: ComposeInput): ComposedCommand {
  const choice = context.workbookReferenceChoice?.resolution, answer = context.workbookReferenceAnswer;
  if (choice?.state !== "available" || answer === undefined || !sameServed(choice.action, action)
    || action.referenceTarget?.runId !== target.runId || action.referenceTarget.expectedVersion !== target.expectedVersion
    || !choice.candidates.some(candidate => candidate.sheetId === answer.sheetId && candidate.rowId === answer.rowId
      && candidate.referenceDigest === answer.referenceDigest && candidate.workbookVersion === answer.workbookVersion)) {
    return refused("The roster row choice changed. Reload before choosing.");
  }
  return parsedCommand({ ...envelope, family: "run", type: "resolve-workbook-reference-row", target: action.referenceTarget, payload: answer },
    "The roster row choice is unavailable.");
}

export function composeWorkbookRowChoice({ action, target, context, envelope }: ComposeInput): ComposedCommand {
  const choice = context.workbookWrite?.resolution, answer = context.workbookAnswer;
  if (choice?.state !== "available" || answer === undefined || !sameServed(choice.action, action)
    || action.workbookTarget?.runId !== target.runId || action.workbookTarget.expectedVersion !== target.expectedVersion
    || !choice.candidates.some(candidate => candidate.sheetId === answer.sheetId && candidate.rowId === answer.rowId)) {
    return refused("The workbook row choice changed. Reload before choosing.");
  }
  return parsedCommand({ ...envelope, family: "run", type: "resolve-workbook-row", target: action.workbookTarget, payload: answer },
    "The workbook row choice is unavailable.");
}

export function composeParkedCheck({ action, target, context, envelope }: ComposeInput): ComposedCommand {
  const write = context.parkedWrite, checkTarget = action.checkTarget;
  const served = write?.actions.find(candidate => candidate.key === action.key);
  if (write?.check?.state !== "available" || checkTarget === undefined || context.transactionId !== undefined
    || write.runId !== target.runId || target.expectedVersion !== action.expectedVersion || checkTarget.runVersion !== action.expectedVersion
    || !sameServed(checkTarget, write.check.target) || !sameServed(served, action)) {
    return refused("The held check target changed. Reload before checking.");
  }
  return parsedCommand({ ...envelope, family: "worker-browser", type: "check-parked-write", target: checkTarget }, "The held check is unavailable.");
}

function transactionAccepted({ action, context }: ComposeInput): boolean {
  return context.transactionId === undefined || action.command === "recheck-write" && context.parkedWrite?.acceptsTransactionId === true;
}

function parseSavedAnswer(request: unknown, reason: string): ComposedCommand {
  const answer = SavedWriteAnswerRequestSchema.safeParse(request);
  return answer.success ? ready(answer.data) : refused(reason);
}

function typedAnswer(taskId: string, typed: string | undefined) {
  if (typed === undefined) return {};
  return taskId === "servicenow/submit-inquiry" ? { ticketNumber: typed } : { transactionId: typed.trim() };
}

export function composeWriteDecision(input: ComposeInput): ComposedCommand {
  const { action, target, context, envelope } = input;
  const parked = context.parkedWrite, write = action.writeTarget;
  const served = parked?.actions.find(candidate => candidate.key === action.key);
  if (parked === undefined || parked.runId !== target.runId || target.expectedVersion !== action.expectedVersion
    || served === undefined || !sameServed(served, action)
    || write === undefined || write.writeIntentId !== parked.writeIntentId || write.intentGeneration !== parked.generation
    || !transactionAccepted(input)) {
    return refused("The parked write or its served action has changed. Reload before deciding.");
  }
  const { occurrenceKeyDigest, ...writeTarget } = write;
  const saved = action.confirmsSaved === true;
  const request = {
    ...envelope, family: "run", type: saved ? "answer-parked-write" : action.command,
    target: { runId: target.runId, expectedVersion: action.expectedVersion, ...writeTarget },
    payload: { occurrenceKeyDigest, ...(saved ? { choice: "saved" } : {}), ...typedAnswer(parked.taskId, context.transactionId) },
  };
  const reason = "The parked-write answer is invalid. Check the transaction number.";
  return saved ? parseSavedAnswer(request, reason) : parsedCommand(request, reason);
}
