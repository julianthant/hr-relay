import type { TaskId } from "../../../rules/identity/ids.js";
import { TaskError, taskErrorCause } from "../../../workflow-kit/errors.js";
import type { TaskCtxCommon } from "../../../workflow-kit/task.js";
import { WorkerLogChannelError } from "../../storage/events/log-mutations.js";
import { RunContinuationRefusedError } from "../../storage/sqlite/run-continuation.js";
import { browserLoginFailure } from "../../systems/browser-shared/login-contract.js";
import { RunAbandonedError } from "./run-execution-outcome.js";

export function recognizedTaskFailure(taskId: TaskId, error: unknown): TaskError | undefined {
  if (error instanceof WorkerLogChannelError || error instanceof RunAbandonedError || error instanceof RunContinuationRefusedError) throw error;
  if (error instanceof TaskError) return error;
  const nested = taskErrorCause(error);
  if (nested?.code === "BROWSER_SCREENSHOT_CAPTURE_FAILED") {
    return new TaskError(taskId, nested.code, "The browser screenshot could not be captured or saved.", { cause: error });
  }
  const login = browserLoginFailure(error);
  if (login !== undefined) return new TaskError(taskId, login.code, login.message, { cause: error });
  return undefined;
}

export function runtimeTaskFailer(taskId: TaskId): TaskCtxCommon<readonly string[]>["fail"] {
  return (code, message, options) => {
    if (options !== undefined && "privateCause" in options) {
      if (recognizedTaskFailure(taskId, options.privateCause) !== undefined) throw options.privateCause;
      throw new TaskError(taskId, code, message);
    }
    throw new TaskError(taskId, code, message, options);
  };
}
