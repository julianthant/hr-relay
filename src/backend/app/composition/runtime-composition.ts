import { z } from "zod";
import type { RuntimeIsolation } from "../../../models/config/define-runtime-isolation.js";
import { TEST_DATA_USAGE } from "../../runs/provenance/test-data-usage.js";
import type { WorkerLoopReport } from "../../runtime/workers/worker-loop.js";
import { DashboardFrontendModeSchema } from "../../../models/config/define-runtime-isolation.js";

import { ownDashboardUntilShutdown, processShutdownSignals } from "./dashboard-lifetime.js";
export { DashboardShutdownCompletedWithErrors } from "./dashboard-lifetime.js";

export interface RunningDashboard {
  readonly shutdownRequested?: Promise<void>;
  readonly port: number;
  readonly failure?: Promise<never>;
  stop(): Promise<void>;
}

export interface RuntimeShutdownSignals {
  subscribe(handler: (signal: "SIGINT" | "SIGTERM") => void): () => void;
}

export interface RebuildRuntimeStart {
  readonly isolation: RuntimeIsolation;
  readonly args?: readonly string[];
  readonly write?: (message: string) => void;
  readonly dashboard?: DashboardComposer;
  readonly worker?: WorkerComposer;
  readonly explain?: ExplainComposer;
  readonly ocr?: OcrComposer;
  readonly storage?: StorageComposer;
  readonly testData?: TestDataComposer;
  readonly stopSignal?: AbortSignal;

  readonly signals?: RuntimeShutdownSignals;
  readonly dashboardReady?: () => void | Promise<void>;
}

export const DashboardCommandOptionsSchema = z.strictObject({ frontend: DashboardFrontendModeSchema });
export type DashboardCommandOptions = z.infer<typeof DashboardCommandOptionsSchema>;
type DashboardComposer = (isolation: RuntimeIsolation, options: DashboardCommandOptions) => Promise<RunningDashboard>;

export function parseDashboardCommandOptions(rest: readonly string[]): DashboardCommandOptions {
  if (rest.length === 0) return Object.freeze(DashboardCommandOptionsSchema.parse({ frontend: "vite-dev" }));
  if (rest.length === 1 && rest[0] === "--prod") return Object.freeze(DashboardCommandOptionsSchema.parse({ frontend: "built-bundle" }));
  throw new Error(`dashboard accepts only \`--prod\`; unexpected argument(s): ${rest.join(" ")}`);
}
type ExplainComposer = (isolation: RuntimeIsolation, args: readonly string[]) => string;

type OcrComposer = (args: readonly string[]) => { readonly output: string; readonly exitCode: number };
type WorkerComposer = (
  isolation: RuntimeIsolation,
  args: readonly string[],
) => Promise<WorkerLoopReport>;

type StorageComposer = (
  isolation: RuntimeIsolation,
  args: readonly string[],
) => Promise<{ readonly output: string; readonly exitCode: number }>;
type TestDataComposer = (
  isolation: RuntimeIsolation,
  args: readonly string[],
) => Promise<{ readonly output: string; readonly exitCode: 0 | 1 | 2 }>;
let registeredDashboardComposer: DashboardComposer | undefined;

export function registerDashboardComposer(composer: DashboardComposer): void {
  if (registeredDashboardComposer !== undefined) throw new Error("a dashboard composer is already registered; two compositions cannot own one runtime");
  registeredDashboardComposer = composer;
}

let registeredDashboardStop: { signal: AbortSignal; begin: () => void } | undefined;

export function registerDashboardStopSignal(signal: AbortSignal, begin: () => void): () => void {
  registeredDashboardStop = { signal, begin };
  return () => {
    if (registeredDashboardStop?.signal === signal) registeredDashboardStop = undefined;
  };
}

let registeredOcrComposer: OcrComposer | undefined;

export function registerOcrComposer(composer: OcrComposer): void {
  if (registeredOcrComposer !== undefined) throw new Error("an ocr composer is already registered; two compositions cannot own one runtime");
  registeredOcrComposer = composer;
}

let registeredWorkerComposer: WorkerComposer | undefined;

export function registerWorkerComposer(composer: WorkerComposer): void {
  if (registeredWorkerComposer !== undefined) throw new Error("a worker composer is already registered; two compositions cannot own one runtime");
  registeredWorkerComposer = composer;
}

let registeredExplainComposer: ExplainComposer | undefined;

export function registerExplainComposer(composer: ExplainComposer): void {
  if (registeredExplainComposer !== undefined) throw new Error("an explain composer is already registered; two compositions cannot own one runtime");
  registeredExplainComposer = composer;
}

let registeredStorageComposer: StorageComposer | undefined;

export function registerStorageComposer(composer: StorageComposer): void {
  if (registeredStorageComposer !== undefined) throw new Error("a storage composer is already registered; two compositions cannot own one runtime");
  registeredStorageComposer = composer;
}

let registeredTestDataComposer: TestDataComposer | undefined;

export function registerTestDataComposer(composer: TestDataComposer): void {
  if (registeredTestDataComposer !== undefined) throw new Error("a test-data composer is already registered; two compositions cannot own one runtime");
  registeredTestDataComposer = composer;
}

const COMPLETED_THROUGH = "2j";
const ACTIVE_ITEM = "3-workflow-migration";

function runtimeHelp(isolation: RuntimeIsolation): string {
  return [
    `Relay foundation (complete through ${COMPLETED_THROUGH}; active ${ACTIVE_ITEM})`,
    "Commands:",
    "  help       show this contract surface",
    "  phase      print the active isolated runtime resources",
    `  dashboard [--prod]  start the in-process typed dashboard BFF (1g-spine, port ${String(isolation.backendPort)}); --prod serves the built dist/dashboard from it`,
    "  worker <workflow-id> --pool-index <positive-int> [--drain]  internal dashboard launch with parent IPC (ref execution-and-sessions §3/§11)",
    "  explain run <traceId|runId> [--json]  explain one run from authority (ref operator-trust §2.5)",
    "  explain diagnostics [--after <cursor>] [--through <cursor>] [--limit <1..1000>] [--run <runId>] [--json]  read one persisted debug page",
    "  explain diagnostics --boot [--json]  inspect the stopped boot fault spool without opening the database",
    "  ocr forms | instruction <form> | admit <file.json> | stack <classified.json> <form>  the one extraction gate, whoever read the page",
    "  storage doctor [--json]  read-only authority + span reconciliation + backup report (ref dashboard-surfaces; exit 0 = authority healthy + reconciliation healthy + protected authority readable; backup reported, not gated)",
    ...TEST_DATA_USAGE.map((line) => `  ${line}`),
  ].join("\n");
}

type Write = NonNullable<RebuildRuntimeStart["write"]>;

async function runDashboard(input: RebuildRuntimeStart, args: readonly string[], write: Write) {
  const compose = input.dashboard ?? registeredDashboardComposer;
  if (compose === undefined) {
    throw new Error(
      "the dashboard command needs its composition seam; start it through src/cli.ts, which registers composeDashboardRuntime",
    );
  }

  const options = parseDashboardCommandOptions(args.slice(1));
  const stopSignal = input.stopSignal ?? registeredDashboardStop?.signal;
  if (stopSignal?.aborted === true) return;
  await ownDashboardUntilShutdown(
    () => compose(input.isolation, options),
    input.signals ?? processShutdownSignals(stopSignal),
    (running) => {
      write(`dashboard BFF listening on 127.0.0.1:${String(running.port)}${options.frontend === "built-bundle" ? " serving dist/dashboard" : ""}`);
      return input.dashboardReady ?? (() => new Promise<void>((resolve, reject) => {
        const send = process.send?.bind(process);
        if (send === undefined || !process.connected) { resolve(); return; }
        send({ type: "hrauto-dashboard-ready" }, (error: Error | null) => { if (error) reject(error); else resolve(); });
      }));
    }, input.stopSignal === undefined ? registeredDashboardStop?.begin : undefined);
}

function runExplain(input: RebuildRuntimeStart, args: readonly string[], write: Write) {
  const compose = input.explain ?? registeredExplainComposer;
  if (compose === undefined) {
    throw new Error(
      "the explain command needs its composition seam; start it through src/cli.ts, which registers composeExplainRuntime",
    );
  }
  let output: string;
  try {
    output = compose(input.isolation, args.slice(1));
  } catch (error) {
    if (args[1] !== "run" || !(error instanceof z.ZodError)) throw error;
    const issues = error.issues.map(issue => `${JSON.stringify(issue.path.map(String))} (${issue.code})`);
    process.stderr.write(`explain run: invalid data at ${issues.join(", ")}\n`);
    process.exitCode = 1;
    return;
  }
  write(output);
}

async function runWorker(input: RebuildRuntimeStart, args: readonly string[], write: Write) {
  const compose = input.worker ?? registeredWorkerComposer;
  if (compose === undefined) {
    throw new Error(
      "the worker command needs its composition seam; start it through src/cli.ts, which registers composeWorkerRuntime",
    );
  }
  if (input.worker === undefined && (process.send === undefined || !process.connected)) throw new Error("worker-launch-ipc-required");
  const finished = await compose(input.isolation, args.slice(1));
  write(JSON.stringify({
    workerId: finished.workerId,
    workflowId: finished.workflowId,
    stopped: finished.stopped,
    closure: finished.closure,
    outcomes: finished.outcomes.map(({ state }) => state),
  }));
}

export async function startRebuildRuntime(input: RebuildRuntimeStart): Promise<void> {
  const args = input.args ?? process.argv.slice(2);
  const write = input.write ?? ((message: string): void => {
    process.stdout.write(`${message}\n`);
  });
  const command = args[0] ?? "help";
  if (command === "help" || command === "--help" || command === "-h") {
    write(runtimeHelp(input.isolation));
    return;
  }
  if (command === "phase") {
    write(JSON.stringify({
      completedThrough: COMPLETED_THROUGH,
      active: ACTIVE_ITEM,
      stateRoot: input.isolation.stateRoot,
      artifactRoot: input.isolation.artifactRoot,
      backendPort: input.isolation.backendPort,
      frontendPort: input.isolation.frontendPort,
      browserSessionNamespace: input.isolation.browserSessionNamespace,
    }));
    return;
  }
  if (command === "dashboard") return runDashboard(input, args, write);
  if (command === "explain") return runExplain(input, args, write);
  if (command === "worker") return runWorker(input, args, write);
  return runCommand(input, args, write, command);
}

async function runCommand(input: RebuildRuntimeStart, args: readonly string[], write: Write, command: string) {
  if (command === "ocr") {
    const compose = input.ocr ?? registeredOcrComposer;
    if (compose === undefined) throw new Error("the ocr command needs its composition seam; start it through src/cli.ts, which registers composeOcrCommand");
    const outcome = compose(args.slice(1));
    write(outcome.output);
    if (outcome.exitCode !== 0) process.exitCode = outcome.exitCode;
    return;
  }
  if (command === "storage") {
    const compose = input.storage ?? registeredStorageComposer;
    if (compose === undefined) throw new Error("the storage command needs its composition seam; start it through src/cli.ts, which registers composeStorageCommand");
    const outcome = await compose(input.isolation, args.slice(1));
    write(outcome.output);
    if (outcome.exitCode !== 0) process.exitCode = outcome.exitCode;
    return;
  }
  if (command === "test-data") {
    const compose = input.testData ?? registeredTestDataComposer;
    if (compose === undefined) throw new Error("the test-data command needs its composition seam; start it through src/cli.ts, which registers composeTestDataCommand");
    const outcome = await compose(input.isolation, args.slice(1));
    write(outcome.output);
    if (outcome.exitCode !== 0) process.exitCode = outcome.exitCode;
    return;
  }
  throw new Error(`unknown rebuild command: ${command}`);
}
