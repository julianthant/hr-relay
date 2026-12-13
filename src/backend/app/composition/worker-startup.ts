import { createWorkflowBrowserClient } from "../../runtime/browser/workflow-browser-client.js";
import { RuntimeLifetimeLock, WorkerRuntimeLifetimeLock } from "../../storage/admission/lifetime-lock.js";
import { type WorkerBrowserSessionFactory } from "../../runtime/workers/worker-sessions.js";
import { sanitizeDebugText } from "../../../rules/redaction/redaction.js";
import { readFileSync as readBuildFile } from "node:fs";
import { z } from "zod";
import { WorkerPoolMemberSchema } from "../../../models/run/worker-slot.js";
import { CommandIdSchema, PositiveIntSchema, WorkerIdSchema, WorkflowIdSchema, type PositiveInt, type WorkerId, type WorkflowId } from "../../../rules/identity/ids.js";
import type { RuntimePreflightRunnerFactory } from "../preflight/runtime-runners.js";
import { type BrowserProfileAuthority } from "./worker/run-resources.js";
import { type RuntimeAdmission } from "../../storage/admission/admission.js";
import { requireRuntimeAdmission } from "../../storage/admission/admission-identity.js";
import { hostConfigFacts } from "../../../models/config/host-display.js";
import { join } from "node:path";
import type { TaskLogger } from "../../../workflow-kit/task.js";
import type { RuntimeIsolation } from "../../../models/config/define-runtime-isolation.js";
import { createWorkerExecution, workerDescriptors, type WorkerExecutionRegistry } from "./worker/execution-registry.js";
import { acquireWorkerProfileSlot, type WorkerAuthorityOpener } from "./worker/profile-slot-acquisition.js";
import type { DuoCeremonyGateFactory } from "../../runtime/gates/duo-ceremony-gate.js";
import { type GateSourcePort } from "../../runtime/gates/gate-source-runtime.js";
import { systemClock, type Clock } from "../../../rules/time/clock.js";
import { systemIdFactory, type IdFactory } from "../../../rules/identity/identifiers.js";
import { assertNoMigratedEnvironmentKeys, hostAwareResolutionEnvironment } from "../../../models/config/secrets.js";
import { probePrimaryDisplay } from "../host/primary-display.js";
import { AuthorityDatabase } from "../../storage/sqlite/authority-database.js";


export const WORKER_HEARTBEAT_INTERVAL_MS = 5_000;

const STDOUT_LOG_FIELDS: ReadonlySet<string> = new Set(["runId", "workerId", "nodeId", "taskId", "requestId", "writeIntentId", "attempt",
  "state", "status", "code", "capability", "method", "boundary", "captureFailure", "errorName", "HDH department",
  "candidates", "rosterRows", "subjects", "eidCellsUnusable", "nameCellsUnusable"]);

export function lineTaskLogger(write: (line: string) => void, clock: Clock): TaskLogger {
  const emit = (level: "debug" | "info" | "warn") =>
    (message: string, fields?: Readonly<Record<string, string | number | boolean>>): void => {
      const safeFields = Object.fromEntries(Object.entries(fields ?? {}).filter(([key]) => STDOUT_LOG_FIELDS.has(key))
        .map(([key, value]) => [key, typeof value === "string" ? sanitizeDebugText(value) : value]));
      write(JSON.stringify({ ts: clock.now().toISOString(), level, message: sanitizeDebugText(message), ...safeFields }));
    };
  return Object.freeze({ debug: emit("debug"), info: emit("info"), warn: emit("warn") });
}

export interface WorkerCliArguments {
  readonly workflowId: WorkflowId;
  readonly poolIndex: PositiveInt;
  readonly drain: boolean;
  readonly launch?: Readonly<{ workerId: WorkerId; ordinal: PositiveInt; commandId: string; profileId: string; sessionGeneration: number }>;
}

function parsePoolIndex(raw: string | undefined) {
  if (raw === undefined || raw.startsWith("--")) {
    throw new Error("worker --pool-index requires a positive integer value");
  }
  if (!/^[1-9]\d*$/u.test(raw)) {
    throw new Error(`worker --pool-index must be a positive integer; received ${raw}`);
  }
  const numeric = Number(raw);
  if (!Number.isSafeInteger(numeric)) {
    throw new Error(`worker --pool-index must be a positive safe integer; received ${raw}`);
  }
  return PositiveIntSchema.parse(numeric);
}

const launchFlags = new Set(["--worker-id", "--ordinal", "--launch-command-id", "--profile-id", "--session-generation"]);

function parseWorkerArgumentSyntax(args: readonly string[]): WorkerCliArguments {
  const [first, ...rest] = args;
  if (first === undefined) {
    throw new Error(
      `the worker command needs a workflow id; registered: ${workerDescriptors.map(({ id }) => id).join(", ")}`,
    );
  }
  const workflowId = WorkflowIdSchema.parse(first);
  let drain = false;
  let poolIndex: PositiveInt | undefined;
  const launchFields = new Map<string, string>();
  for (let index = 0; index < rest.length; index += 1) {
    const flag = rest[index];
    if (flag === "--drain") {
      if (drain) throw new Error("duplicate worker flag: --drain");
      drain = true;
      continue;
    }
    if (launchFlags.has(flag)) {
      if (launchFields.has(flag)) throw new Error(`duplicate worker flag: ${flag}`);
      const raw = rest[index + 1];
      if (raw === undefined || raw.startsWith("--")) throw new Error(`worker ${flag} requires its admitted value`);
      launchFields.set(flag, raw); index += 1; continue;
    }
    if (flag === "--pool-index") {
      if (poolIndex !== undefined) throw new Error("duplicate worker flag: --pool-index");
      poolIndex = parsePoolIndex(rest[index + 1]);
      index += 1;
      continue;
    }
    throw new Error(`unknown worker flag: ${String(flag)} (supported: --pool-index <positive-int>, --drain)`);
  }
  if (poolIndex === undefined) {
    throw new Error("the worker command requires --pool-index <positive-int>; no pool index may be guessed");
  }
  if (launchFields.size === 0) return Object.freeze({ workflowId, poolIndex, drain });
  const launch = z.strictObject({ workerId: WorkerIdSchema, ordinal: PositiveIntSchema, commandId: CommandIdSchema, profileId: z.uuid(),
    sessionGeneration: z.number().int().nonnegative() }).parse({
    workerId: launchFields.get("--worker-id"), ordinal: Number(launchFields.get("--ordinal")), commandId: launchFields.get("--launch-command-id"),
    profileId: launchFields.get("--profile-id"), sessionGeneration: Number(launchFields.get("--session-generation")) });
  WorkerPoolMemberSchema.parse({ workflowId, poolIndex, workerId: launch.workerId, ordinal: launch.ordinal });
  return Object.freeze({ workflowId, poolIndex, drain, launch });
}

export function parseWorkerArguments(args: readonly string[]): WorkerCliArguments {
  const parsed = parseWorkerArgumentSyntax(args);
  if (!workerDescriptors.some(({ id }) => id === parsed.workflowId)) throw new Error(`workflow ${parsed.workflowId} is not registered`);
  return parsed;
}

export interface WorkerComposeInput {
  readonly lifetimeLock: RuntimeLifetimeLock | WorkerRuntimeLifetimeLock;
  readonly admission?: RuntimeAdmission;
  readonly preflightRunnerFactory?: RuntimePreflightRunnerFactory;
  readonly isolation: RuntimeIsolation;
  readonly args: readonly string[];
  readonly executionRegistry?: WorkerExecutionRegistry;
  readonly env?: NodeJS.ProcessEnv;
  readonly clock?: Clock;
  readonly ids?: IdFactory;
  readonly repoRoot?: string;
  readonly openDatabase?: WorkerAuthorityOpener;
  readonly closeDatabase?: (database: AuthorityDatabase) => void;
  readonly sessionFactory?: WorkerBrowserSessionFactory;
  readonly createSessionFactory?: (profiles: BrowserProfileAuthority) => WorkerBrowserSessionFactory;
  readonly gateSourcePorts?: readonly GateSourcePort[];
  readonly duoCeremony?: DuoCeremonyGateFactory;
  readonly stopSignal?: AbortSignal;
  readonly log?: TaskLogger;
  readonly heartbeatIntervalMs?: number;
  readonly afterClaimAdmissionCheck?: () => void;
  readonly write?: (line: string) => void;
}

function readWorkerStartup(input: WorkerComposeInput, env: NodeJS.ProcessEnv) {
  const clock = input.clock ?? systemClock;
  const ids = input.ids ?? systemIdFactory;
  const repoRoot = input.repoRoot ?? process.cwd();
  const build = z.object({ version: z.string() }).parse(JSON.parse(readBuildFile(join(repoRoot, "package.json"), "utf8"))).version;
  const write = input.write ?? ((line: string): void => { process.stdout.write(`${line}\n`); });
  const log = input.log ?? lineTaskLogger(write, clock);
  const heartbeatIntervalMs = input.heartbeatIntervalMs ?? WORKER_HEARTBEAT_INTERVAL_MS;
  return { clock, ids, repoRoot, build, log, heartbeatIntervalMs, hostFacts: hostConfigFacts(env) };
}

export function openWorker(input: WorkerComposeInput, closeDatabase: NonNullable<WorkerComposeInput["closeDatabase"]>) {
  const env = input.env ?? hostAwareResolutionEnvironment(probePrimaryDisplay);
  assertNoMigratedEnvironmentKeys(env);
  const { workflowId, poolIndex, drain, launch } = input.executionRegistry === undefined
    ? parseWorkerArguments(input.args) : parseWorkerArgumentSyntax(input.args);
  if (input.lifetimeLock instanceof WorkerRuntimeLifetimeLock && launch === undefined) throw new Error("worker-launch-ipc-required");
  const execution = createWorkerExecution(workflowId, input.executionRegistry);
  const machine = requireRuntimeAdmission(input.admission);
  if (machine.lifetime !== input.lifetimeLock) throw new Error("runtime-lifetime-admission-mismatch");
  const failure: { channel?: unknown } = {};
  const slot = acquireWorkerProfileSlot({
    machine, workflowId, poolIndex, launch, readStartup: () => readWorkerStartup(input, env), injected: input, closeDatabase, onChannelFailure: error => { failure.channel = error; } });
  const browserHost = input.lifetimeLock instanceof WorkerRuntimeLifetimeLock ? createWorkflowBrowserClient() : undefined;
  return { ...slot, ...slot.startup, input, closeDatabase, machine, env, execution, workflowId, drain, launch, browserHost, failure };
}

export type WorkerContext = ReturnType<typeof openWorker>;
