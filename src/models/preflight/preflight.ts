import { z } from "zod";
import { canonicalJsonStringify } from "../../rules/validation/canonical-json.js";
import type { Clock } from "../../rules/time/clock.js";
import {
  FingerprintSchema,
} from "../../rules/identity/ids.js";
import { PreflightRerunCommandRequestSchema, type PreflightCheckId, type RuntimeCapability } from "./preflight-contract.js";
import { collectObservations, type PreflightObservationSchema } from "./runner-execution.js";
import {
  assertPreflightSemanticRegistry, buildPreflightReport, parseRequestedCapabilities,
  PreflightReportSchema, PreflightRerunCommandResultSchema, requiredPreflightChecks,
} from "./report.js";

export { executePreflightRunner, preflightRunnerTimeout, PreflightRunnerTimeoutError, PreflightObservationSchema } from "./runner-execution.js";
export { buildPreflightReport, PreflightReportSchema, PreflightRerunCommandResultSchema, requiredPreflightChecks } from "./report.js";
export {
  PreflightResultWireSchema as PreflightResultSchema,
  PreflightRerunCommandRequestSchema,
} from "./preflight-contract.js";

export interface PreflightRunnerContext {
  readonly signal: AbortSignal;
  readonly timeoutMs: number;
  readonly deadlineMonotonicMs: number;
  readonly redaction: "safe-summary" | "path-basename" | "presence-only";
}

export interface PreflightDeadlineHandle {
  cancel(): void;
}

export interface PreflightDeadlineScheduler {
  schedule(deadlineMonotonicMs: number, onDeadline: () => void): PreflightDeadlineHandle;
}

export interface PreflightRunner {
  readonly check: PreflightCheckId;
  readonly kind: "pure" | "io";
  run(context: PreflightRunnerContext): Promise<z.input<typeof PreflightObservationSchema>>;
}

export interface BuildPreflightReportInput {
  readonly configFingerprint: string;
  readonly descriptorFingerprint?: string;
  readonly requestedCapabilities: readonly RuntimeCapability[];
  readonly observations: readonly z.input<typeof PreflightObservationSchema>[];
  readonly clock: Clock;
}

interface PreflightAuthority {
  execute(input: unknown, signal: AbortSignal): Promise<z.infer<typeof PreflightRerunCommandResultSchema>>;
  refresh(signal: AbortSignal): Promise<z.infer<typeof PreflightReportSchema>>;
  readLatest(): z.infer<typeof PreflightReportSchema>;
}

export function createPreflightCommandReplay<Result>(options: Readonly<{
  divergent(commandId: string): Error;
  busy(): Error;
  admit?(): () => void;
}>) {
  type Replay = Readonly<{ identity: string; result: Promise<Result> }>;
  const pending = new Map<string, Replay>();
  const settled = new Map<string, Replay>();
  return (command: z.output<typeof PreflightRerunCommandRequestSchema>, run: () => Promise<Result>): Promise<Result> => {
    const { commandId } = command;
    const identity = canonicalJsonStringify(command);
    const existing = pending.get(commandId) ?? settled.get(commandId);
    if (existing !== undefined) {
      if (existing.identity !== identity) throw options.divergent(commandId);
      return existing.result;
    }
    const oldest = pending.size + settled.size >= 256 ? settled.keys().next() : undefined;
    if (oldest?.done === true) throw options.busy();
    const release = options.admit?.();
    if (oldest?.done === false) settled.delete(oldest.value);
    const result = Promise.resolve().then(run).finally(() => {
      pending.delete(commandId);
      settled.set(commandId, { identity, result });
      release?.();
    });
    pending.set(commandId, { identity, result });
    return result;
  };
}

interface CreatePreflightAuthorityInput {
  readonly configFingerprint: string;
  readonly descriptorFingerprint?: string;
  readonly requestedCapabilities: readonly RuntimeCapability[];
  readonly runners: readonly PreflightRunner[];
  readonly clock: Clock;
  readonly scheduler: PreflightDeadlineScheduler;
  readonly incompleteAsFailure?: true;
}

function prepareAuthority(input: CreatePreflightAuthorityInput) {
  assertPreflightSemanticRegistry();
  const configFingerprint = FingerprintSchema.parse(input.configFingerprint);
  const descriptorFingerprint = input.descriptorFingerprint === undefined
    ? undefined
    : FingerprintSchema.parse(input.descriptorFingerprint);
  const requestedCapabilities = parseRequestedCapabilities(input.requestedCapabilities);
  const selectedChecks = requiredPreflightChecks(requestedCapabilities);
  const runners = new Map<PreflightCheckId, PreflightRunner>();
  for (const runner of input.runners) {
    if (runners.has(runner.check)) {
      throw new Error(`preflight runner registry contains duplicate check ${runner.check}`);
    }
    runners.set(runner.check, runner);
  }
  const missingRunners = selectedChecks.filter((check) => !runners.has(check));
  if (missingRunners.length > 0) {
    throw new Error(`preflight authority has no runner for selected checks: ${missingRunners.join(", ")}`);
  }
  const extra = [...runners.keys()].filter((check) => !selectedChecks.includes(check));
  if (extra.length > 0) throw new Error(`preflight authority received extra runners: ${extra.join(", ")}`);

  return { configFingerprint, descriptorFingerprint, requestedCapabilities, selectedChecks, runners };
}

function checkTarget(command: z.output<typeof PreflightRerunCommandRequestSchema>, plan: ReturnType<typeof prepareAuthority>) {
  const { configFingerprint, descriptorFingerprint } = plan;
  if (command.target.expectedConfigFingerprint !== configFingerprint) {
    throw new Error(
      `preflight command ${command.commandId} expected config ${command.target.expectedConfigFingerprint} `
      + `but current config is ${configFingerprint}`,
    );
  }
  if (command.target.expectedDescriptorFingerprint !== descriptorFingerprint) {
    throw new Error(
      `preflight command ${command.commandId} expected descriptor `
      + `${command.target.expectedDescriptorFingerprint ?? "absent"} but current descriptor is `
      + `${descriptorFingerprint ?? "absent"}`,
    );
  }
}

function serializeRefresh(runRefresh: PreflightAuthority["refresh"]) {
  let refreshTail = Promise.resolve();
  return (signal: AbortSignal): Promise<z.infer<typeof PreflightReportSchema>> => {
    const admission = Promise.withResolvers<void>();
    const predecessor = refreshTail;
    refreshTail = admission.promise;
    return predecessor.then(() => runRefresh(signal)).finally(() => admission.resolve());
  };
}

export function createPreflightAuthority(input: CreatePreflightAuthorityInput): PreflightAuthority {
  const plan = prepareAuthority(input);
  const { configFingerprint, descriptorFingerprint, requestedCapabilities, selectedChecks, runners } = plan;
  let latest: z.infer<typeof PreflightReportSchema> | undefined;
  const replay = createPreflightCommandReplay<z.infer<typeof PreflightRerunCommandResultSchema>>({
    divergent: commandId => new Error(`preflight command ${commandId} was replayed with a divergent request`),
    busy: () => new Error("preflight command capacity is occupied by active reruns"),
  });

  const runRefresh = async (signal: AbortSignal): Promise<z.infer<typeof PreflightReportSchema>> => {
    const observations = await collectObservations(selectedChecks, runners, input, signal);
    latest = buildPreflightReport({
      configFingerprint,
      ...(descriptorFingerprint === undefined ? {} : { descriptorFingerprint }),
      requestedCapabilities,
      observations,
      clock: input.clock,
    });
    return latest;
  };

  const refresh = serializeRefresh(runRefresh);

  return Object.freeze({
    async execute(commandInput: unknown, signal: AbortSignal) {
      const command = PreflightRerunCommandRequestSchema.parse(commandInput);
      return replay(command, async () => {
        checkTarget(command, plan);
        const result = PreflightRerunCommandResultSchema.parse({
          state: "completed",
          commandId: command.commandId,
          report: await refresh(signal),
        });
        latest = result.report;
        return result;
      });
    },
    refresh,
    readLatest() {
      if (latest === undefined) throw new Error("preflight authority has not completed an initial report");
      return latest;
    },
  });
}
