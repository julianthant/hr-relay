import { ErrorCatalogCodeSchema } from "../../../models/failures/error-catalog.js";
import { signInPage } from "../../../models/trust/failure.js";
import type { TaskId } from "../../../rules/identity/ids.js";
import { TaskError, taskErrorCause } from "../../../workflow-kit/errors.js";
import type { TaskCtxCommon } from "../../../workflow-kit/task.js";
import { WorkerLogChannelError } from "../../storage/events/log-mutations.js";
import { RunContinuationRefusedError } from "../../storage/sqlite/run-continuation.js";
import { BrowserLoginError, browserLoginFailure } from "../../systems/browser-shared/login-contract.js";
import { RunAbandonedError } from "./run-execution-outcome.js";

function propagateControlFailure(error: unknown) {
  if (error instanceof WorkerLogChannelError || error instanceof RunAbandonedError || error instanceof RunContinuationRefusedError) throw error;
}

export function recognizedTaskFailure(taskId: TaskId, error: unknown): TaskError | undefined {
  propagateControlFailure(error);
  if (error instanceof TaskError) return error;
  const nested = taskErrorCause(error);
  if (nested?.code === "BROWSER_SCREENSHOT_CAPTURE_FAILED") {
    return new TaskError(taskId, nested.code, "The browser screenshot could not be captured or saved.", { cause: error });
  }
  const login = browserLoginFailure(error);
  if (login !== undefined) return new TaskError(taskId, login.code, login.message, { cause: error });
  return undefined;
}

function loginMetadata(login: ReturnType<typeof browserLoginFailure>) {
  if (login === undefined) return undefined;
  return {
    system: login.system,
    step: login.step,
    ...(login.check === undefined ? {} : { check: login.check }),
    ...signInPage(login.observedUrl),
  };
}

const privateTaskCodes = new Set(ErrorCatalogCodeSchema.options.flatMap(code => [
  code, code.toLowerCase().replaceAll("_", "-"),
]));

class PrivateTaskError extends TaskError {
  readonly signInRefusal;

  constructor(taskId: TaskId, code: string, message: string, error: unknown) {
    const nested = taskErrorCause(error);
    const login = browserLoginFailure(error);
    const task = error instanceof TaskError || nested?.code === "BROWSER_SCREENSHOT_CAPTURE_FAILED" || login === undefined
      ? nested : undefined;
    const candidate = task?.code ?? login?.code;
    super(taskId, candidate !== undefined && privateTaskCodes.has(candidate) ? candidate : code, message, {
      transient: task?.transient ?? false,
      ...(task?.earlierWriteIntentId === undefined ? {} : { earlierWriteIntentId: task.earlierWriteIntentId }),
    });
    this.signInRefusal = loginMetadata(login);
    this.stack = this.message;
  }
}

export function signInRefusalFrom(error: Error) {
  const seen = new Set<Error>();
  let current: unknown = error;
  while (current instanceof Error && !seen.has(current)) {
    if (current instanceof PrivateTaskError) return current.signInRefusal;
    if (current instanceof BrowserLoginError) return loginMetadata(current);
    seen.add(current);
    current = current.cause;
  }
  return undefined;
}

export function runtimeTaskFailer(taskId: TaskId): TaskCtxCommon<readonly string[]>["fail"] {
  return (code, message, options) => {
    if (options !== undefined && "privateCause" in options) {
      propagateControlFailure(options.privateCause);
      throw new PrivateTaskError(taskId, code, message, options.privateCause);
    }
    throw new TaskError(taskId, code, message, options);
  };
}
