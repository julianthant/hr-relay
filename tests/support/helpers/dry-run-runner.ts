import type { ProtectedInputBinding } from "../../../src/models/write-safety/protected-input.js";
import { z } from "zod";
import { DryRunScenarioResultSchema, type DryRunScenarioResult } from "../../../src/models/trust/dry-run-scenario-result.js";
import type { Clock } from "../../../src/rules/time/clock.js";
import type { IdFactory } from "../../../src/rules/identity/identifiers.js";
import { deriveDryRunScenarioManifestDigest, DryRunWriteSafetyCountsSchema, parseDryRunScenarioManifest, type DryRunScenarioAnyCase, type DryRunScenarioManifest } from "../../../src/models/trust/dry-run-scenario.js";
import { evaluateDryRunScenarioEvidence } from "./dry-run-evidence.js";

interface DryRunScenarioArguments {
  readonly workflow: string;
  readonly subjectLabel: string;
}

type DryRunScenarioTargetResolution =
  | Readonly<{ state: "blocked"; label: string; reason: string }>
  | Readonly<{ state: "ready"; label: string; canonicalInput: unknown; protectedBindings?: readonly ProtectedInputBinding[] }>;

const DryRunScenarioStartedSchema = z.strictObject({
  runId: z.string().uuid(),
  traceId: z.string().min(1),
  writeSafetyBefore: DryRunWriteSafetyCountsSchema,
});
type DryRunScenarioStarted = z.infer<typeof DryRunScenarioStartedSchema>;

interface DryRunScenarioRuntime {
  readonly start: (input: Readonly<{
    manifest: DryRunScenarioManifest;
    scenarioCase: DryRunScenarioAnyCase;
    canonicalInput: unknown;
    protectedBindings?: readonly ProtectedInputBinding[];
  }>) => Promise<DryRunScenarioStarted>;
  readonly drain: (workflow: string) => Promise<void>;
  readonly resolveGate: (input: Readonly<{
    manifest: DryRunScenarioManifest;
    scenarioCase: DryRunScenarioAnyCase;
    runId: string;
  }>) => Promise<void>;
  readonly collectEvidence: (runId: string) => Promise<unknown>;
}

interface RunDryRunScenarioInput {
  readonly args: DryRunScenarioArguments;
  readonly loadManifest: (workflow: string) => Promise<unknown>;
  readonly resolveTarget: (
    manifest: DryRunScenarioManifest,
    subjectLabel: string,
  ) => DryRunScenarioTargetResolution;
  readonly persistResult: (result: DryRunScenarioResult) => void;
  readonly createRuntime: () => DryRunScenarioRuntime;
  readonly clock: Clock;
  readonly ids: IdFactory;
}

interface DryRunScenarioVerificationOutcome {
  readonly verdict: "met" | "blocked" | "failed";
  readonly exitCode: 0 | 1 | 2;
  readonly resultId: string;
  readonly output: string;
}

function selectScenarioCase(
  manifest: DryRunScenarioManifest,
  subjectLabel: string,
): DryRunScenarioAnyCase {
  const matches: readonly DryRunScenarioAnyCase[] = manifest.cases.filter(
    (scenarioCase) => scenarioCase.subjectLabel === subjectLabel,
  );
  if (matches.length !== 1) {
    throw new Error(
      `dry-run manifest ${manifest.workflow} has ${String(matches.length)} cases for subject ${subjectLabel}; exactly one is required`,
    );
  }
  const selected = matches[0];
  if (selected === undefined) throw new Error("the selected dry-run case disappeared");
  return selected;
}

function wallTimeMs(clock: Clock, startedAt: number): number {
  return Math.max(0, Math.round(clock.monotonicMs() - startedAt));
}

type AssertionOutcome = DryRunScenarioResult["assertions"][number];

function prepareScenarioResult(input: RunDryRunScenarioInput, manifest: DryRunScenarioManifest, scenarioCase: DryRunScenarioAnyCase, startedAt: number) {
  const resultId = input.ids.uuid();
  const manifestDigest = deriveDryRunScenarioManifestDigest(manifest);
  return { input, manifest, scenarioCase, startedAt, resultId, manifestDigest };
}

type ScenarioContext = ReturnType<typeof prepareScenarioResult>;

function blockedResult(context: ScenarioContext, resolution: Extract<DryRunScenarioTargetResolution, { state: "blocked" }>): DryRunScenarioVerificationOutcome {
  const { input, manifest, scenarioCase, startedAt, resultId, manifestDigest } = context;
  const result = DryRunScenarioResultSchema.parse({
    resultId,
    scenarioId: manifest.scenarioId,
    workflow: manifest.workflow,
    subjectLabel: scenarioCase.subjectLabel,
    manifestDigest,
    verdict: "blocked",
    execution: { state: "not-started", reason: "subject-unavailable" },
    assertions: [{
      assertionId: "subject-availability",
      verdict: "blocked",
      reason: "subject-unavailable",
    }],
    wallTimeMs: wallTimeMs(input.clock, startedAt),
    recordedAt: input.clock.now().toISOString(),
  });
  input.persistResult(result);
  return Object.freeze({
    verdict: "blocked",
    exitCode: 2,
    resultId,

    output: `${resolution.reason}\nresult: ${resultId}`,
  });
}

function failedResult(context: ScenarioContext, started: DryRunScenarioStarted | undefined, error: unknown): never {
  const { input, manifest, scenarioCase, startedAt, resultId, manifestDigest } = context;
  if (started !== undefined) {
    const failed = DryRunScenarioResultSchema.parse({
      resultId,
      scenarioId: manifest.scenarioId,
      workflow: manifest.workflow,
      subjectLabel: scenarioCase.subjectLabel,
      manifestDigest,
      verdict: "failed",
      execution: { state: "started", arm: manifest.arm, runId: started.runId, traceId: started.traceId },
      assertions: [{
        assertionId: "runner-execution",
        verdict: "failed",
        reason: "execution-error",
      }],
      wallTimeMs: wallTimeMs(input.clock, startedAt),
      recordedAt: input.clock.now().toISOString(),
    });
    try {
      input.persistResult(failed);
    } catch {
      throw new Error(
        `dry-run scenario execution failed after start and failed evidence could not be persisted for ${manifest.workflow}/${scenarioCase.subjectLabel}`,
      );
    }
    throw new Error(
      `dry-run scenario execution failed after start; failed result ${resultId} records ${manifest.workflow}/${scenarioCase.subjectLabel}`,
      { cause: error },
    );
  }
  throw new Error(
    `dry-run scenario failed before run identity was known for ${manifest.workflow}/${scenarioCase.subjectLabel}`,
    { cause: error },
  );
}

function completedResult(context: ScenarioContext, started: DryRunScenarioStarted, assertions: readonly AssertionOutcome[]): DryRunScenarioVerificationOutcome {
  const { input, manifest, scenarioCase, startedAt, resultId, manifestDigest } = context;
  const verdict = assertions.every((outcome) => outcome.verdict === "met") ? "met" : "failed";
  const result = DryRunScenarioResultSchema.parse({
    resultId,
    scenarioId: manifest.scenarioId,
    workflow: manifest.workflow,
    subjectLabel: scenarioCase.subjectLabel,
    manifestDigest,
    verdict,
    execution: { state: "started", arm: manifest.arm, runId: started.runId, traceId: started.traceId },
    assertions,
    wallTimeMs: wallTimeMs(input.clock, startedAt),
    recordedAt: input.clock.now().toISOString(),
  });
  input.persistResult(result);
  return Object.freeze({
    verdict,
    exitCode: verdict === "met" ? 0 : 1,
    resultId,
    output: `${verdict}: ${manifest.workflow}/${scenarioCase.caseId} (${scenarioCase.subjectLabel})\nresult: ${resultId}`,
  });
}

export async function runDryRunScenario(
  input: RunDryRunScenarioInput,
): Promise<DryRunScenarioVerificationOutcome> {
  const startedAt = input.clock.monotonicMs();
  const manifest = parseDryRunScenarioManifest(await input.loadManifest(input.args.workflow));
  if (manifest.workflow !== input.args.workflow) {
    throw new Error(
      `dry-run manifest ${manifest.scenarioId} declares workflow ${manifest.workflow}, not requested ${input.args.workflow}`,
    );
  }
  const scenarioCase = selectScenarioCase(manifest, input.args.subjectLabel);
  const resolution = input.resolveTarget(manifest, scenarioCase.subjectLabel);
  if (resolution.label !== scenarioCase.subjectLabel) {
    throw new Error(
      `test target resolver returned label ${resolution.label} for requested ${scenarioCase.subjectLabel}`,
    );
  }
  const context = prepareScenarioResult(input, manifest, scenarioCase, startedAt);
  if (resolution.state === "blocked") return blockedResult(context, resolution);
  const runtime = input.createRuntime();
  let started: DryRunScenarioStarted | undefined;
  let assertions: readonly AssertionOutcome[];
  try {
    started = DryRunScenarioStartedSchema.parse(await runtime.start({
      manifest,
      scenarioCase,
      canonicalInput: resolution.canonicalInput,
      ...(resolution.protectedBindings === undefined ? {} : { protectedBindings: resolution.protectedBindings }),
    }));
    await runtime.drain(manifest.workflow);
    if (scenarioCase.gateResults.length > 0) {
      await runtime.resolveGate({ manifest, scenarioCase, runId: started.runId });
      await runtime.drain(manifest.workflow);
    }
    const evidence = await runtime.collectEvidence(started.runId);
    assertions = evaluateDryRunScenarioEvidence(
      manifest.arm,
      scenarioCase,
      started.writeSafetyBefore,
      evidence,
    );
  } catch (error) {
    return failedResult(context, started, error);
  }
  return completedResult(context, started, assertions);
}
