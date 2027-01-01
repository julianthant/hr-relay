import type { RuntimeFlowNode, RuntimeScope } from "../../../models/workflow/graph.js";
import { FingerprintSchema } from "../../../rules/identity/ids.js";
import { TaskError } from "../../../workflow-kit/errors.js";
import { withBrowserActionNotes } from "../../systems/browser-shared/action-notes.js";
import { WorkerSessionClosureUnprovedError } from "../workers/worker-sessions.js";
import { BrowserSessionClosureUnprovedError } from "../../../workflow-kit/session.js";
import { DuoCeremonyReleaseFailedError } from "../gates/duo-ceremony-gate.js";
import { beginBoundedTask, RunnableTaskSchema, taskCtx, taskIndexOf } from "./bounded-task.js";
import { executeIdempotencyProbe, type ProbeReadDeps, type RuntimeProbeVerdict } from "./idempotency-probe.js";
import { UcpathReadTransactionFindings } from "../../../models/systems/ucpath/read-transaction-findings.js";
import { UcpathTerminationTargetSchema } from "../../../models/ui/ucpath-smart-hr-termination.js";
import { UcpathTransactionFindingsReadSchema } from "../../../models/ui/ucpath-transaction-findings.js";
import { deriveSchemaHash } from "../../../models/validation/schema-bound-value.js";
import { RecoveryActivityError, openActivity } from "./recovery-timeline.js";
import type { RecoveryReadInput } from "./recovery-timeline.js";

export { RecoveryActivityError };
export type { ProbeReadDeps, RecoveryReadInput, RuntimeProbeVerdict };

export function readRecoveryProbe(input: RecoveryReadInput, options: { parkedRecheck: boolean; transactionId?: string },
  prepare: (deps: ProbeReadDeps) => Promise<void>, settle: (activity: Activity["activity"], verdict: RuntimeProbeVerdict) => boolean) {
  return executeRecoveryRead<RuntimeProbeVerdict>(input, async (deps, read) => {
    await prepare(deps);
    return executeIdempotencyProbe(deps, { ...read, ...options, commitContract: input.node.commit.uses, commitInput: input.commitInput });
  }, settle);
}

function containsFailure(error: unknown, matches: (error: unknown) => boolean): boolean {
  if (matches(error)) return true;
  if (error instanceof AggregateError && error.errors.some(cause => containsFailure(cause, matches))) return true;
  return error instanceof Error && error.cause !== undefined && containsFailure(error.cause, matches);
}

type RecoveryReadOptions = Omit<Parameters<typeof executeIdempotencyProbe>[1], "commitContract" | "commitInput" | "screenshotOwner">
  & { readonly screenshotOwner: NonNullable<Parameters<typeof executeIdempotencyProbe>[1]["screenshotOwner"]> };

export async function executeRecoveryProbe(input: RecoveryReadInput) {
  return (await executeRecoveryRead(input, (deps, options) => executeIdempotencyProbe(deps, {
    ...options, commitContract: input.node.commit.uses, commitInput: input.commitInput,
  }))).output;
}

export async function executeRecoveryFindings(input: RecoveryReadInput) {
  const target = UcpathTerminationTargetSchema.parse(input.commitInput);
  const contract = UcpathReadTransactionFindings;
  const task = input.probe.stores.stores.flatMap(store => Object.values(store.tasks)).find(candidate => candidate.contract.id === contract.id);
  const need = task?.impl.sessions[0];
  if (task === undefined || task.contract.effect !== "read" || task.impl.sessions.length !== 1 || need?.access !== "read"
    || need.system !== "ucpath" || task.driver?.system !== "ucpath"
    || deriveSchemaHash(task.contract.input, "input") !== deriveSchemaHash(contract.input, "input")
    || deriveSchemaHash(task.contract.output, "output") !== deriveSchemaHash(contract.output, "output")) {
    throw new RecoveryActivityError(new Error("ucpath-findings-registered-read-unavailable"));
  }
  const parsed = contract.input.parse({ emplId: target.emplId, expectedName: target.expectedName });
  return await executeRecoveryRead(input, async (deps, options) => {
    return await deps.sessions.withDriver(need, options.instance, options.signal, { operation: async (driver, captureScreenshot) => {
      const invocation = beginBoundedTask(deps, contract.id, options.signal, { run: async (signal, recordData) => {
        options.onTaskSignal?.(signal);
        const raw: unknown = await Reflect.apply(task.impl.run, undefined, [{
          input: parsed, ctx: {
            driver, signal, recordData, log: deps.log,
            fail: (code: string, message: string, details?: Readonly<{ subject?: string; transient?: boolean; cause?: unknown }>): never => {
              throw new TaskError(contract.id, code, message, details);
            }
          }
        }]);
        return raw;
      } });
      deps.retainCallback?.(invocation.settlement);
      const result = await invocation.bounded;
      const output = UcpathTransactionFindingsReadSchema.parse(result.raw);
      await captureScreenshot();
      return output;
    }, screenshotOwner: { ...options.screenshotOwner, taskId: contract.id } });
  });
}

type RecoveryRead<Output> = (deps: ProbeReadDeps, options: RecoveryReadOptions) => Promise<Output>;
type Activity = ReturnType<typeof openActivity>;
interface ReadState {
  probeFailure?: Error;
  closureFailure?: unknown;
  taskSignal?: AbortSignal;
}

async function runRead<Output>(input: RecoveryReadInput, read: RecoveryRead<Output>, { activity, instance }: Activity, state: ReadState) {
  const { sessions, run, probe } = input;
  try { await sessions.closeAll("parked"); }
  catch (error) {
    state.closureFailure = error;
    throw error;
  }
  let resources: Readonly<{ taskDeadlineMs: number }> | undefined;
  try {
    resources = input.configureRun?.();
    sessions.bindRunConfigFingerprint(FingerprintSchema.parse(run.envelope.configFingerprint), run.envelope.browserMode,
      { runId: activity.runId, descriptorFingerprint: run.envelope.contractFingerprint });
  } catch (error) { throw new RecoveryActivityError(error); }
  let callbackSettlement: Promise<unknown> | undefined;
  let verdict: Output | undefined;
  try {
    verdict = await read({
      ...probe, sessions, taskDeadlineMs: resources?.taskDeadlineMs ?? probe.taskDeadlineMs,
      retainCallback: settlement => { callbackSettlement = settlement; probe.retainCallback?.(settlement); }
    }, {
      instance, signal: input.signal,
      onTaskSignal: signal => { state.taskSignal = signal; },
      screenshotOwner: { nodeId: activity.nodeId, attempt: activity.attempt, log: probe.log },
    });
  } catch (error) {
    state.probeFailure = error instanceof Error ? error : new Error("Recovery probe failed", { cause: error });
  }
  const cleanup: unknown[] = [];
  try { await sessions.closeAll("parked"); } catch (error) { state.closureFailure = error; cleanup.push(error); }
  try { await callbackSettlement; } catch (error) { cleanup.push(error); }
  try { sessions.releaseRunConfigFingerprint(); } catch (error) { state.closureFailure ??= error; cleanup.push(error); }
  requireCleanup(cleanup, state.probeFailure);
  return verdict!;
}

function requireCleanup(cleanup: unknown[], probeFailure: Error | undefined) {
  const custodyFailure = cleanup.find(custodyLost);
  if (custodyFailure !== undefined && cleanup.length === 1 && probeFailure === undefined) throw custodyFailure;
  if (cleanup.length > 0) throw new RecoveryActivityError(new AggregateError(
    probeFailure === undefined ? cleanup : [probeFailure, ...cleanup], "Recovery probe cleanup failed"));
  if (probeFailure !== undefined) throw probeFailure;
}

function custodyLost(error: unknown) {
  return error instanceof WorkerSessionClosureUnprovedError || error instanceof BrowserSessionClosureUnprovedError
    || error instanceof DuoCeremonyReleaseFailedError;
}

function requireResult(failure: Error | undefined, closureFailure: unknown, { noteFailure, endFailure }: ReturnType<Activity["close"]>) {
  const failures = [failure, noteFailure, endFailure].filter(error => error !== undefined);
  if (closureFailure !== undefined || failures.some(error => containsFailure(error, custodyLost))) {
    if (failures.length === 1 && failure === closureFailure
      && custodyLost(failure)) throw failure;
    throw new BrowserSessionClosureUnprovedError(failures, "Recovery probe resource closure is unproved");
  }
  if (endFailure !== undefined) throw new RecoveryActivityError(new AggregateError(failures, "Recovery activity close failed"));
  if (noteFailure !== undefined) throw noteFailure;
  if (containsFailure(failure, error => error instanceof TaskError && error.code === "BROWSER_SCREENSHOT_CAPTURE_FAILED")) {
    throw new RecoveryActivityError(failure);
  }
  if (failure !== undefined) throw failure;
}

async function executeRecoveryRead<Output>(input: RecoveryReadInput,
  read: (deps: ProbeReadDeps, options: RecoveryReadOptions) => Promise<Output>,
  settle?: (activity: Activity["activity"], output: Output) => boolean) {
  const timeline = openActivity(input);
  const state: ReadState = {};
  let outcome: Output | undefined;
  let failure: Error | undefined;
  try {
    outcome = await withBrowserActionNotes(input.probe.clock, () => runRead(input, read, timeline, state), timeline.drain, action => {
      if (state.probeFailure !== undefined) throw state.probeFailure;
      input.signal.throwIfAborted();
      state.taskSignal?.throwIfAborted();
      timeline.accept(action);
    });
  } catch (error) {
    failure = error instanceof Error ? error : new Error("Recovery probe failed", { cause: error });
  }
  if (failure === undefined && settle !== undefined && outcome !== undefined) {
    try {
      input.signal.throwIfAborted();
      if (settle(timeline.activity, outcome)) return { output: outcome, activityId: timeline.activity.activityId };
    } catch (error) {
      failure = error instanceof Error ? error : new Error("Recovery settlement failed", { cause: error });
    }
  }
  requireResult(failure, state.closureFailure, timeline.close());
  return { output: outcome!, activityId: timeline.activity.activityId };
}

export function endCancelledSaveRead(input: RecoveryReadInput) {
  const closed = openActivity(input).close();
  if (closed.endFailure !== undefined) throw new RecoveryActivityError(closed.endFailure);
}

export async function refreshPrerequisite(input: Pick<RecoveryReadInput, "signal" | "run">,
  node: Extract<RuntimeFlowNode, { kind: "task" }>, scope: RuntimeScope, deps: ProbeReadDeps) {
  const task = taskIndexOf(deps.stores).get(node.uses.id);
  if (node.dryRun !== undefined || task?.contract.effect !== "read" || task.impl.sessions.length > 1) throw new Error("cancelled-save-read-required");
  const parsed = node.uses.input.parse(node.bind(scope));
  const invoke = async (driver?: unknown) => {
    const invocation = beginBoundedTask(deps, node.uses.id, input.signal, { run: (signal, record) => RunnableTaskSchema.parse(task.impl.run)({
      input: parsed, ctx: { ...taskCtx(node.uses.id, signal, record, deps.log), driver },
    }) });
    deps.retainCallback?.(invocation.settlement);
    const { raw } = await invocation.bounded;
    await invocation.settlement;
    return node.uses.output.parse(raw);
  };
  const need = task.impl.sessions[0];
  if (need === undefined) return await invoke();
  const instance = input.run.envelope.resolvedInstance[need.system];
  if (need.access !== "read" || instance === undefined || task.driver?.system !== need.system) throw new Error("cancelled-save-read-session-required");
  return await deps.sessions.withDriver(need, instance, input.signal, { operation: async driver => await invoke(driver) });
}
