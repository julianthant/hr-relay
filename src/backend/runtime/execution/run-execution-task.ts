import { browserLoginFailure } from "../../systems/browser-shared/login-contract.js";
import { shouldRetryTaskFailure } from "../policies/task-retry.js";
import { RunContinuationRefusedError } from "../../storage/sqlite/run-continuation.js";
import { WorkerLogChannelError } from "../../storage/events/log-mutations.js";
import { flushSettlementDiagnostics } from "./settlement-diagnostics.js";
import type { Attempt, AttemptSteps } from "./task-attempts.js";
import { OcrApprovalReadResultSchema } from "../../../models/processing/ocr/approved-snapshot.js";
import { retainedRunProtectedBindings } from "../../../models/write-safety/protected-input.js";
import { z } from "zod";
import type { ContentAddressedArtifactWriter } from "../../../workflow-kit/artifacts.js";
import { TaskError, taskErrorCause, wrapUnhandledTaskError } from "../../../workflow-kit/errors.js";
import type { ProviderClient } from "../../../workflow-kit/providers.js";
import type { AnyTask, TaskLogger } from "../../../workflow-kit/task.js";
import { JsonValueSchema } from "../../../rules/validation/canonical-json.js";
import type { AnyReadTaskContract } from "../../../models/task/task-contract.js";
import { withBrowserActionNotes } from "../../systems/browser-shared/action-notes.js";
import { ProviderCapabilityIdSchema, type ProviderCapabilityId } from "../../../rules/identity/ids.js";
import type { SessionNeed } from "../../../models/sessions/session.js";
import { RunCheckpointRecordSchema } from "../../../models/workflow/checkpoint.js";
import type { RuntimeScope } from "../../../models/workflow/graph.js";
import { deriveSchemaHash, schemaBoundValueSchema } from "../../../models/validation/schema-bound-value.js";
import { createProviderClient, type ProviderAdapterRegistry, type ProviderClientDependencies, type ProviderRequestIdFactory } from "../../processing/providers/provider-client.js";
import { followingFailureCause, type FailureEvidenceCause } from "./run-failure.js";
import type { RunExecutionContext, TaskRuntimeNode } from "./run-execution-contract.js";
import type { RunExecutionPlan } from "./run-execution-plan.js";
import { RunAbandonedError } from "./run-execution-outcome.js";
import { type TaskEnvironment, taskCollector, taskLogFor, taskCheckpoint } from "./task-evidence.js";

export interface RunProviderWiring {
  readonly adapters: ProviderAdapterRegistry;
  readonly configSnapshots: Readonly<{ get(snapshotId: string): unknown }>;
  readonly idFactory: ProviderRequestIdFactory;
}

export type ProviderInvocationContext = Readonly<{
  wiring: RunProviderWiring;
  storedSnapshot: unknown;
}>;

export type TaskCapabilityWiring = Readonly<{
  providers?: ProviderInvocationContext;
  artifacts?: ContentAddressedArtifactWriter;
}>;

function admittedClientFor(capability: ProviderCapabilityId, dependencies: ProviderClientDependencies): ProviderClient<ProviderCapabilityId> {
  switch (capability) {
    case "ocr.extract": return createProviderClient(capability, dependencies);
    case "ocr.review": return createProviderClient(capability, dependencies);
    case "geocode.census": return createProviderClient(capability, dependencies);
    case "geocode.nominatim": return createProviderClient(capability, dependencies);
    case "workbooks.library": return createProviderClient(capability, dependencies);
    case "ocr.approved-snapshot": return createProviderClient(capability, dependencies);
  }
}

const RunnableTaskSchema = z.custom<(args: {
  input: unknown;
  ctx: Readonly<Record<string, unknown>>;
}) => Promise<unknown>>((value) => typeof value === "function", "task implementation requires run");

function observeRaceLoser(error: unknown): void { void error; }

async function raceAbortable<Result>(
  operation: Promise<Result>,
  signal: AbortSignal,
  label: string,
  retain?: (operation: Promise<unknown>) => void,
): Promise<Result> {
  retain?.(operation);
  operation.catch(observeRaceLoser);
  if (signal.aborted) {
    throw signal.reason instanceof Error ? signal.reason : new Error(`${label} was aborted before it started`);
  }
  let removeAbort = (): void => undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    const listener = (): void => {
      reject(signal.reason instanceof Error ? signal.reason : new Error(`${label} was aborted`));
    };
    signal.addEventListener("abort", listener, { once: true });
    removeAbort = (): void => signal.removeEventListener("abort", listener);
  });
  try {
    return await Promise.race([operation, aborted]);
  } finally {
    removeAbort();
  }
}

type Invocation = {
  node: TaskRuntimeNode;
  task: AnyTask;
  scope: RuntimeScope;
  need: SessionNeed | undefined;
  capabilityWiring: TaskCapabilityWiring;
  spanPath: string;
  failureCauses: FailureEvidenceCause[];
  contract: AnyReadTaskContract;
};

async function waitForBackoff(env: TaskEnvironment, ms: number) {
  const { deps, input, clock, runId } = env.context;
  if (ms <= 0) return;
  await new Promise<void>((resolve, reject) => {
    const handle = deps.scheduler.schedule(clock.monotonicMs() + ms, () => {
      input.signal.removeEventListener("abort", onAbort);
      resolve();
    });
    const onAbort = (): void => {
      handle.cancel();
      reject(new RunAbandonedError(`run ${runId} was aborted during retry backoff`));
    };
    input.signal.addEventListener("abort", onAbort, { once: true });
  });
}

function retainedClient(client: ProviderClient<ProviderCapabilityId>, memberRetry: NonNullable<RunExecutionPlan["memberRetry"]>,
  contract: AnyReadTaskContract, initial: RunExecutionContext["initial"]) {
  return Object.freeze({ ...client, async call(payload: Parameters<typeof client.call>[0]) {
    const response = await client.call(payload);
    if (response.state === "produced") {
      const result = schemaBoundValueSchema(OcrApprovalReadResultSchema, deriveSchemaHash(OcrApprovalReadResultSchema, "output"))
        .parse(response.value).value;
      if (result.state === "record") memberRetry.assertRetained(RunCheckpointRecordSchema.shape.output.parse({ schemaHash: deriveSchemaHash(contract.output, "output"),
        value: JsonValueSchema.parse(contract.output.parse({ record: result.record })),
        ...(retainedRunProtectedBindings(initial).length === 0 ? {} : { protectedBindings: retainedRunProtectedBindings(initial) }) }));
    }
    return response;
  } });
}

function clientsFor(env: TaskEnvironment, details: Invocation, controller: AbortController, taskLogger: TaskLogger) {
  const { deps, initial, clock, envelope, runId } = env.context;
  const { memberRetry } = env.preparedPlan;
  const { contract, capabilityWiring, node } = details;
  const declaredProviders = contract.providers ?? [];
  if (declaredProviders.length === 0) return undefined;
  const provider = capabilityWiring.providers;
  if (provider === undefined) {
    throw new Error(
      `${contract.id} requires provider capabilities but reached invocation without wiring; `
      + "executeTaskNode must refuse before invoking",
    );
  }
  const clients: Record<string, ProviderClient<ProviderCapabilityId>> = {};
  for (const declared of declaredProviders) {
    const capability = ProviderCapabilityIdSchema.parse(declared);
    const client = admittedClientFor(capability, {
      execution: {
        runId,
        attempt: envelope.attempt,
        nodeId: String(node.id),
        taskId: contract.id,
      },
      configSnapshotId: envelope.configSnapshotId,
      configFingerprint: envelope.configFingerprint,
      configSnapshot: provider.storedSnapshot,
      runSignal: controller.signal,
      adapters: provider.wiring.adapters,
      observe: event => {
        if (event.capability === "ocr.extract" && event.state === "adapter-unavailable" && event.requestId === undefined) {
          details.failureCauses.push({ code: "PROVIDER_UNAVAILABLE", ocrDispatch: "adapter-absent", summary: "No OCR adapter was connected before invocation." });
        }
        taskLogger.debug("provider request", { ...(event.requestId === undefined ? {} : { requestId: event.requestId }),
          capability: event.capability, state: event.state, nodeId: String(node.id), taskId: contract.id });
        if (event.state !== "produced") deps.debugEvents?.emit({ category: "worker", phase: "failed", area: "provider",
          code: "PROVIDER_CALL_FAILED", correlationId: event.requestId ?? runId,
          reason: event.state === "timeout" ? "provider-timeout" : event.state === "aborted" ? "provider-aborted"
            : event.state === "invalid-response" ? "provider-response-invalid" : "provider-unavailable" }, { kind: "run", runId }, envelope.workflow);
      },
      clock,
      idFactory: provider.wiring.idFactory,
      deadlineScheduler: deps.scheduler,
    });
    clients[capability] = memberRetry !== undefined && memberRetry.nodeId === node.id && capability === "ocr.approved-snapshot"
      ? retainedClient(client, memberRetry, contract, initial) : client;
  }
  return Object.freeze(clients);
}

function captureState(taskLogger: TaskLogger, failureCauses: FailureEvidenceCause[]) {
  const captureRefusals: Readonly<{ reason: string; detail?: string }>[] = [];
  const screenshotLog: Pick<TaskLogger, "warn"> = { warn: (message, fields) => {
    if (fields?.code === "BROWSER_SCREENSHOT_CAPTURE_FAILED" && typeof fields.reason === "string") {
      const detail = fields.captureFailure;
      captureRefusals.push(typeof detail === "string" && detail !== fields.reason ? { reason: fields.reason, detail } : { reason: fields.reason });
    }
    taskLogger.warn(message, fields);
  } };

  const failureCapture: { state: "pending" | "settled" } = { state: "pending" };
  const failureCaptureRefused = (refusal: Readonly<{ reason: string; detail?: string }>): void => {
    if (failureCapture.state === "settled") return;
    failureCapture.state = "settled";
    failureCauses.push({ code: "BROWSER_SCREENSHOT_CAPTURE_FAILED", summary: `Failure screenshot not taken: ${refusal.reason}` });
    if (refusal.detail !== undefined) failureCauses.push({ code: "BROWSER_SCREENSHOT_CAPTURE_FAILED", summary: `Screenshot capture stopped at ${refusal.detail}` });
  };
  const errors: { stopped?: { error: unknown }; operationFailure?: { error: unknown } } = {};
  return { captureRefusals, screenshotLog, failureCaptureRefused, failureCapture, errors };
}

async function capturedTask(capture: ReturnType<typeof captureState>, controller: AbortController,
  captureScreenshot: () => Promise<unknown>, execute: (requiredCapture: () => Promise<void>) => Promise<unknown>) {
  const { captureRefusals, failureCaptureRefused, failureCapture } = capture;
  await Promise.resolve();
  let captured = false;
  let captureFailure: Readonly<{ error: unknown }> | undefined;
  const requiredCapture = async (): Promise<void> => {
    const earlierRefusals = captureRefusals.length;
    try { await captureScreenshot(); captured = true; }
    catch (error) {
      captureFailure = { error };
      const refusal = captureRefusals.slice(earlierRefusals).at(-1);
      if (refusal !== undefined) failureCaptureRefused(refusal);
      throw error;
    }
  };
  let output: unknown;
  try {
    output = await execute(requiredCapture);
  } catch (taskFailure) {
    capture.errors.stopped = { error: taskFailure };
    if (captureFailure === undefined || captureFailure.error !== taskFailure) {
      const earlierRefusals = captureRefusals.length;
      try { await captureScreenshot(); }
      catch { failureCaptureRefused(captureRefusals.slice(earlierRefusals).at(-1) ?? { reason: controller.signal.aborted ? "task-deadline" : "lease-ended" }); }
    }
    failureCapture.state = "settled";
    throw taskFailure;
  }
  if (captureFailure !== undefined) throw captureFailure.error;
  if (!captured) await requiredCapture();
  return output;
}

function undeclaredCapture(contract: AnyReadTaskContract) {
  return () => Promise.reject(new TaskError(contract.id, "BROWSER_SCREENSHOT_CAPTURE_FAILED", "Task screenshot capture requires declared task ownership"));
}

function prepareInvocation(env: TaskEnvironment, details: Invocation, controller: AbortController,
  resources: { taskLogger: TaskLogger; collector: ReturnType<typeof taskCollector>; parsedInput: unknown }) {
  const { task, contract, capabilityWiring } = details;
  const { taskLogger, collector, parsedInput } = resources;
  const run = RunnableTaskSchema.parse(task.impl.run);
  const ctxCommon = {
    signal: controller.signal,
    log: taskLogger,
    fail: (code: string, message: string, options?: Readonly<{
      subject?: string; transient?: boolean; cause?: unknown;
    }>): never => {
      throw new TaskError(contract.id, code, message, options);
    },
    recordData: collector.recordData,
  } as const;
  const providerClients = clientsFor(env, details, controller, taskLogger);
  const ctxExtras = {
    ...(providerClients === undefined ? {} : { providers: providerClients }),
    ...(capabilityWiring.artifacts === undefined ? {} : { artifacts: capabilityWiring.artifacts }),
  } as const;
  return { controller, taskLogger, parsedInput, run, ctxCommon, ctxExtras };
}

function requireInstance(instanceSelection: string | undefined, runId: string, need: SessionNeed, contract: AnyReadTaskContract): asserts instanceSelection is string {
  if (instanceSelection === undefined) {
    throw new Error(`run ${runId} resolved no ${need.system} instance at enqueue, and ${contract.id} needs one`);
  }
}

function rethrowOperationFailure(errors: ReturnType<typeof captureState>["errors"], error: unknown): never {
  errors.operationFailure = { error };
  throw error;
}

async function runArmed(env: TaskEnvironment, details: Invocation, prepared: ReturnType<typeof prepareInvocation>) {
  const { deps, claim, clock, envelope, runId, drainBrowserActions } = env.context;
  const { need, node, task, contract, spanPath, failureCauses } = details;
  const { controller, taskLogger, parsedInput, run, ctxCommon, ctxExtras } = prepared;
  const retain = deps.retainCallback === undefined ? undefined : (operation: Promise<unknown>) => {
    deps.retainCallback?.({ runId, claimGeneration: claim.claimGeneration, attempt: envelope.attempt }, operation);
  };
  if (need === undefined) {
    return await withBrowserActionNotes(clock, () => raceAbortable(
      Promise.resolve().then(() => run({ input: parsedInput, ctx: { ...ctxCommon, ...ctxExtras } })),
      controller.signal, contract.id, retain,
    ), (actions) => drainBrowserActions(spanPath, actions));
  } else {
    const instanceSelection = envelope.resolvedInstance[need.system];
    requireInstance(instanceSelection, runId, need, contract);
    const capture = captureState(taskLogger, failureCauses);
    const { screenshotLog, failureCapture, failureCaptureRefused, errors } = capture;
    try {
      return await withBrowserActionNotes(clock,
        () => raceAbortable(
          deps.sessions.withDriver(need, instanceSelection, controller.signal, { operation: (driver, captureScreenshot) => raceAbortable(
            capturedTask(capture, controller, captureScreenshot, requiredCapture => run({
              input: parsedInput, ctx: { ...ctxCommon, ...ctxExtras, driver,
                captureScreenshot: task.impl.screenshots === "task" ? requiredCapture : undeclaredCapture(contract) },
            })),
            controller.signal, contract.id, retain,
          ), screenshotOwner: { taskId: contract.id, nodeId: String(node.id), attempt: envelope.attempt, log: screenshotLog } }),
          controller.signal, contract.id, retain,
        ).catch((error: unknown) => rethrowOperationFailure(errors, error)),
        (actions) => {
          try { drainBrowserActions(spanPath, actions, contract.id); }
          catch (error) {
            if (errors.operationFailure === undefined) throw error;
            failureCauses.push({ code: "BROWSER_SCREENSHOT_CAPTURE_FAILED", summary: "Failure screenshot not saved to the run log" });
          }
        },
      );
    } catch (error) {
      if (errors.stopped === undefined || error === errors.stopped.error || error instanceof RunAbandonedError) throw error;
      if (failureCapture.state === "settled") failureCauses.push(followingFailureCause(error, "The browser lease failed after the task stopped"));
      else failureCaptureRefused({ reason: controller.signal.aborted ? "task-deadline" : "lease-ended" });
      throw errors.stopped.error;
    }
  }
}

async function invokeTask(env: TaskEnvironment, args: Omit<Invocation, "contract">) {
  const { deps, input, clock, runId } = env.context;
  const { node, scope, spanPath } = args;
  const contract: AnyReadTaskContract = node.uses;
  const bound: unknown = node.bind(scope);
  const parsedInput: unknown = contract.input.parse(bound);
  const collector = taskCollector(env, node, contract, spanPath);
  const taskLogger = taskLogFor(env, spanPath);
  const controller = new AbortController();
  const forwardAbort = (): void => {
    controller.abort(input.signal.reason instanceof Error
      ? input.signal.reason
      : new Error(`run ${runId} execution was aborted`));
  };
  if (input.signal.aborted) forwardAbort();
  input.signal.addEventListener("abort", forwardAbort, { once: true });
  const deadline = deps.scheduler.schedule(
    clock.monotonicMs() + deps.taskDeadlineMs,
    () => {
      controller.abort(new Error(
        `${contract.id} exceeded its immutable ${String(deps.taskDeadlineMs)}ms task deadline`,
      ));
    },
  );

  let raw: unknown;
  try {
    const details = { ...args, contract };
    raw = await runArmed(env, details, prepareInvocation(env, details, controller, { taskLogger, collector, parsedInput }));
  } finally {
    deadline.cancel();
    input.signal.removeEventListener("abort", forwardAbort);
  }
  return taskCheckpoint(env, { node, contract, spanPath, collector }, raw);
}

async function handleFailure(env: TaskEnvironment, attempt: Attempt, error: unknown, details: { taskAttempt: number; failureCauses: FailureEvidenceCause[] }) {
  const { deps, input, runId, taskStepPending, finishTaskStep } = env.context;
  const { abortReason, failNode } = env;
  const { node, attempts, backoffMs } = attempt;
  const { taskAttempt, failureCauses } = details;
  const contract = node.uses;
  if (!taskStepPending()) throw error;
  if (input.signal.aborted) {
    throw abortReason(`run ${runId} was aborted during ${contract.id}`);
  }
  if (error instanceof WorkerLogChannelError) throw error;
  if (error instanceof RunAbandonedError || error instanceof RunContinuationRefusedError) throw error;
  const loginFailure = browserLoginFailure(error);
  const nestedTaskError = taskErrorCause(error);
  const taskError = error instanceof TaskError ? error : nestedTaskError?.code === "BROWSER_SCREENSHOT_CAPTURE_FAILED"
    ? new TaskError(contract.id, nestedTaskError.code, "The browser screenshot could not be captured or saved.", { cause: error })
    : loginFailure !== undefined
    ? new TaskError(contract.id, loginFailure.code, loginFailure.message, { cause: error })
    : wrapUnhandledTaskError(contract.id, error);
  if (!shouldRetryTaskFailure(taskError.transient, taskAttempt, attempts)) {
    return await failNode(node, contract.id, taskError, failureCauses);
  }
  if (deps.authority.withAuthorityTransaction === undefined) throw new Error("run-step-transaction-unavailable", { cause: error });
  deps.authority.withAuthorityTransaction(() => finishTaskStep("failed"));
  await waitForBackoff(env, backoffMs);
}

export async function runAttempts(env: TaskEnvironment, attempt: Attempt, steps: AttemptSteps) {
  const { deps } = env.context;
  const { node, task, scope, capabilityWiring, need, attempts } = attempt;
  for (let taskAttempt = 1; taskAttempt <= attempts; taskAttempt += 1) {
    const spanPath = await steps.startAttempt(env, attempt, taskAttempt);
    const failureCauses: FailureEvidenceCause[] = [];
    try {
      const record = await invokeTask(env, { node, task, scope, need, capabilityWiring, spanPath, failureCauses });
      await steps.commitTask(env, attempt, record);
    } catch (error) {
      const outcome = await handleFailure(env, attempt, error, { taskAttempt, failureCauses });
      if (outcome !== undefined) return outcome;
      continue;
    }
    await flushSettlementDiagnostics(deps.flushDiagnostics, deps.log);
    return undefined;
  }
  throw new Error(`task ${node.uses.id} exhausted its retry loop without a terminal decision`);
}
