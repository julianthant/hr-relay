import { ERROR_CATALOG, type ErrorCatalogCode } from "../../../models/failures/error-catalog.js";
import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";
import type { RunExecutionOutcome } from "../execution/run-execution-outcome.js";
import { WorkerPoolError } from "./worker-pool.js";

type SignInHoldCode = Extract<ErrorCatalogCode, `${string}_SIGN_IN_FAILED`
  | "DUO_PROMPT_STALLED" | "DUO_TERMINAL_REFUSAL" | "BROWSER_SESSION_ACQUISITION_TIMEOUT">;

export type SignInHoldFailures = Readonly<{ authority: Pick<AuthorityRepositories, "failures"> }>;

const HOLD_CODES: ReadonlySet<string> = new Set([
  ...Object.keys(ERROR_CATALOG).filter(code => code.endsWith("_SIGN_IN_FAILED")),
  "DUO_PROMPT_STALLED", "DUO_TERMINAL_REFUSAL", "BROWSER_SESSION_ACQUISITION_TIMEOUT",
]);

export function isSignInHoldCode(code: string | undefined): code is SignInHoldCode {
  return code !== undefined && HOLD_CODES.has(code);
}

export class WorkerSignInHoldError extends WorkerPoolError {
  constructor(override readonly code: SignInHoldCode, readonly runId: string) {
    super(code, { detail: { field: "sign-in" } });
    this.name = "WorkerSignInHoldError";
  }
}

export function assertNoSignInHold(failures: Pick<AuthorityRepositories["failures"], "get">, outcome: RunExecutionOutcome): void {
  if (outcome.state !== "failed") return;
  const failure = failures.get(outcome.failureId);
  if (failure === undefined) throw new WorkerPoolError("RUN_READ_UNAVAILABLE", { detail: { field: "run-failure" } });
  if (isSignInHoldCode(failure.code)) throw new WorkerSignInHoldError(failure.code, outcome.runId);
}
