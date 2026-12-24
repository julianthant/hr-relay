import assert from "node:assert/strict";
import { availableParallelism } from "node:os";
import { existsSync, globSync } from "node:fs";
import { join } from "node:path";
import { projectOwnershipViolations } from "../../../scripts/test/project-policy.js";
import { REBUILD_TEST_PROJECTS, nativeRunExcludes } from "../../../vitest.config.js";

export interface CoverageExclusion {
  readonly pattern: string;
  readonly activation: {
    readonly ownerRoot: string;
    readonly status: "planned" | "active";
  };
  readonly reason: string;
}

interface ArchitectureProjectInputs {
  readonly command: string;
  readonly unitInclude: readonly string[];
  readonly unitExclude: readonly string[];
  readonly integrationInclude: readonly string[];
  readonly integrationExclude: readonly string[];
  readonly architectureInclude: readonly string[];
  readonly architectureExclude: readonly string[];
  readonly perfInclude: readonly string[];
  readonly perfExclude: readonly string[];
  readonly reporters: readonly string[];
}

interface TestProjectDefinition {
  readonly name: string;
  readonly include: readonly string[];
  readonly exclude: readonly string[];
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isUnknownArray(value: unknown): value is readonly unknown[] {
  return Array.isArray(value);
}

function stringArray(value: unknown, label: string): readonly string[] {
  if (!isUnknownArray(value) || !value.every((entry) => typeof entry === "string")) {
    throw new Error(`${label} must be an array of strings`);
  }
  return value;
}

export function configuredTestProjects(config: unknown): readonly TestProjectDefinition[] {
  if (!isRecord(config) || !isRecord(config.test) || !isUnknownArray(config.test.projects)) {
    throw new Error("vitest config must expose a static projects array");
  }
  assert.equal(config.test.maxWorkers, Math.min(4, availableParallelism()));
  return config.test.projects.map((project, index) => {
    if (!isRecord(project) || !isRecord(project.test) || typeof project.test.name !== "string") {
      throw new Error(`vitest project ${String(index)} must declare name, include, and exclude`);
    }
    assert.deepEqual(project.test.execArgv, ["--no-experimental-webstorage"]);
    assert.equal(project.test.pool, "forks");
    assert.equal(project.test.isolate, true);
    return {
      name: project.test.name,
      include: stringArray(project.test.include, `vitest project ${String(index)} include`),
      exclude: stringArray(project.test.exclude, `vitest project ${String(index)} exclude`),
    };
  });
}

export function configuredTestReporters(config: unknown): readonly string[] {
  if (!isRecord(config) || !isRecord(config.test)) {
    throw new Error("vitest config must expose static test options");
  }
  return stringArray(config.test.reporters, "vitest config reporters");
}

export function architectureProjectViolations({
  command,
  unitInclude,
  unitExclude,
  integrationInclude,
  integrationExclude,
  architectureInclude,
  architectureExclude,
  perfInclude,
  perfExclude,
  reporters,
}: ArchitectureProjectInputs): string[] {
  const violations: string[] = [];
  const normalized = command.trim().replace(/\s+/g, " ");
  const exactCommand =
    "vitest run --project architecture --passWithNoTests=false";
  if (normalized !== exactCommand) {
    violations.push(
      `test:architecture must select only the named architecture project; expected '${exactCommand}'`,
    );
  }
  if (JSON.stringify(unitInclude) !== JSON.stringify(["tests/**/*.test.ts"])) {
    violations.push("unit project include must remain tests/**/*.test.ts");
  }
  if (JSON.stringify(unitExclude) !== JSON.stringify([
    "tests/**/*.integration.test.ts",
    "tests/architecture/**",
    "tests/perf/**",
    ...nativeRunExcludes(process.env.RELAY_TEST_NATIVE),
  ])) {
    violations.push("unit project must exclude integration suffixes, architecture, perf, and local native files unless RELAY_TEST_NATIVE=1");
  }
  if (JSON.stringify(integrationInclude) !== JSON.stringify(["tests/**/*.integration.test.ts"])) {
    violations.push("integration project must include every recursive tests/**/*.integration.test.ts file");
  }
  if (JSON.stringify(integrationExclude) !== JSON.stringify([
    "tests/perf/**",
    ...nativeRunExcludes(process.env.RELAY_TEST_NATIVE),
  ])) {
    violations.push("integration project must exclude tests/perf/** and local native files unless RELAY_TEST_NATIVE=1");
  }
  violations.push(...remainingProjectViolations({ architectureInclude, architectureExclude, perfInclude, perfExclude, reporters }));
  return violations;
}

function remainingProjectViolations({
  architectureInclude, architectureExclude, perfInclude, perfExclude, reporters,
}: Pick<ArchitectureProjectInputs, "architectureInclude" | "architectureExclude" | "perfInclude" | "perfExclude" | "reporters">): string[] {
  const violations: string[] = [];
  if (
    JSON.stringify(architectureInclude) !==
      JSON.stringify(["tests/architecture/**/*.test.ts"])
  ) {
    violations.push(
      "architecture project must include every recursive tests/architecture/**/*.test.ts file",
    );
  }
  if (JSON.stringify(architectureExclude) !== JSON.stringify([])) {
    violations.push("architecture project must not exclude tests");
  }
  if (JSON.stringify(perfInclude) !== JSON.stringify(["tests/perf/**/*.test.ts"])) {
    violations.push("perf project must include every tests/perf/**/*.test.ts file");
  }
  if (JSON.stringify(perfExclude) !== JSON.stringify([])) {
    violations.push("perf project must not exclude tests");
  }
  if (JSON.stringify(reporters) !== JSON.stringify(["verbose"])) {
    violations.push("every Vitest entry point must use the single verbose streaming reporter from config");
  }
  return violations;
}

export function testProjectTopologyViolations(
  root: string,
  definitions: readonly TestProjectDefinition[] = REBUILD_TEST_PROJECTS,
): string[] {
  const collect = (patterns: readonly string[]) => globSync([...patterns], { cwd: root }).map(path => path.replaceAll("\\", "/"));
  const all = collect(["tests/**/*.test.ts", "tests/**/*.test.tsx"]).sort();
  const projects = definitions.map(({ name, include, exclude }) => {
    const excluded = new Set(collect(exclude));
    const collected = collect(include).filter((path) => !excluded.has(path));
    return { name, files: collected };
  });
  const optedOut = new Set(nativeRunExcludes(process.env.RELAY_TEST_NATIVE));
  const violations = projectOwnershipViolations(
    all.filter((path) => !optedOut.has(path)),
    projects,
  );
  return violations;
}

export function coverageExclusionActivationViolations(
  exclusions: readonly CoverageExclusion[],
  root: string,
): string[] {
  const violations: string[] = [];
  const owners = exclusions.map(({ activation }) => activation.ownerRoot);
  if (new Set(owners).size !== owners.length) violations.push("coverage exclusions must have independent owner roots");
  for (const [index, owner] of owners.entries()) {
    for (const other of owners.slice(index + 1)) {
      if (owner.startsWith(`${other}/`) || other.startsWith(`${owner}/`)) {
        violations.push(`${owner} and ${other}: coverage owner roots overlap`);
      }
    }
  }

  for (const exclusion of exclusions) violations.push(...exclusionViolations(exclusion, root));
  return violations;
}

function exclusionViolations(exclusion: CoverageExclusion, root: string): string[] {
  const violations: string[] = [];
  const { ownerRoot, status } = exclusion.activation;
  if (!exclusion.reason.trim()) violations.push(`${exclusion.pattern}: exclusion needs a reason`);
  if (/[*?{}[\]]/.test(ownerRoot)) violations.push(`${exclusion.pattern}: ownerRoot must be an exact path, not a glob`);
  if (ownerRoot === exclusion.pattern) violations.push(`${exclusion.pattern}: ownerRoot cannot equal its exclusion pattern`);
  if (!exclusion.pattern.startsWith(`${ownerRoot}/`)) {
    violations.push(`${exclusion.pattern}: exclusion must be owned beneath ownerRoot ${ownerRoot}`);
  }
  const ownerExists = existsSync(join(root, ownerRoot));
  const matches = globSync(exclusion.pattern, { cwd: root });
  if (status === "planned") {
    if (ownerExists) violations.push(`${exclusion.pattern}: planned exclusion owner is already active`);
    if (matches.length > 0) violations.push(`${exclusion.pattern}: planned exclusion already matches files`);
  } else {
    if (!ownerExists) violations.push(`${exclusion.pattern}: active exclusion owner is missing`);
    if (matches.length === 0) violations.push(`${exclusion.pattern}: active coverage exclusion is stale`);
  }
  return violations;
}

export const SAFETY_CRITICAL_FILES = [
  "src/backend/runs/commands/command-application.ts",
  "src/backend/runs/commands/command-kernel.ts",
  "src/backend/runs/commands/command-refusal.ts",
  "src/backend/runs/commands/command-arms.ts",
  "src/backend/runs/commands/command-replay.ts",
  "src/backend/runs/commands/gate-command.ts",
  "src/backend/runs/commands/intake-commands.ts",
  "src/backend/runs/commands/notification-commands.ts",
  "src/backend/runs/commands/run-command-context.ts",
  "src/backend/runs/commands/run-lifecycle-commands.ts",
  "src/backend/runs/commands/settings-command.ts",
  "src/backend/runs/commands/start-command.ts",
  "src/backend/runs/commands/worker-pool-commands.ts",
  "src/backend/runs/commands/write-resolution-command.ts",
  "src/backend/runs/provenance/evidence-receipt.ts",
  ...["admission", "entries", "gates", "history", "nodes", "observations", "output", "persistence", "write-proof"]
    .map(file => `src/backend/runs/provenance/receipt-${file}.ts`),
  "src/backend/runs/lifecycle/failure-resolution.ts",
  "src/backend/processing/providers/provider-client.ts",
  "src/backend/runs/lifecycle/run-claim-admission.ts",
  "src/backend/runs/lifecycle/run-fan-out.ts",
  "src/backend/runs/lifecycle/run-record-service.ts",
  "src/backend/runs/lifecycle/run-result.ts",
  "src/backend/runs/settings/run-settings.ts",
  "src/rules/runs/summary-derivation.ts",
  "src/backend/runs/provenance/task-provenance.ts",
  "src/backend/runs/lifecycle/terminal-authorization.ts",
  "src/backend/runs/provenance/test-data-usage.ts",
  "src/backend/runtime/checkpoints/checkpoint-patch.ts",
  "src/backend/runtime/scheduling/deadline-scheduler.ts",
  "src/backend/runtime/gates/duo-ceremony-gate.ts",
  "src/backend/runtime/gates/gate-source-runtime.ts",
  "src/backend/runtime/writes/receipt-derivation-binding.ts",
  "src/backend/runtime/gates/repeat-proof.ts",
  "src/backend/storage/sqlite/earlier-save.ts",
  "src/backend/storage/sqlite/run-continuation.ts",
  "src/backend/runtime/execution/run-executor.ts",
  "src/backend/runtime/execution/run-execution-outcome.ts",
  ...["run-execution-plan", "run-execution-task", "run-execution-walk", "run-claim-control", "run-execution-state", "run-interruption",
    "run-plan-context", "run-plan-refresh", "run-plan-task", "run-prerequisite-hold", "run-walk-child", "run-walk-replay", "run-walk-state", "run-walk-transaction", "task-attempts", "task-evidence",
  ].map(file => `src/backend/runtime/execution/${file}.ts`),
  "src/backend/runtime/execution/run-execution-write.ts",
  "src/backend/runtime/execution/run-failure.ts",
  ...["worker-loop", "worker-turn", "worker-sessions", "session-acquisition", "session-control", "session-driver-lease", "session-registry"]
    .map(file => `src/backend/runtime/workers/${file}.ts`),
  "src/**/*recovery*.ts",
  ...["write-resolution-binding", "write-input-rebuild", "write-sequencer", "write-runtime", "bounded-task", "idempotency-probe", "receipt-citations"]
    .map((file) => `src/backend/runtime/writes/${file}.ts`),
  ...[
    "inline-write-recovery", "saved-effect-verification", "settled-write-reuse", "transaction-admission",
    "transaction-preview", "transaction-probe", "transaction-task-steps", "write-commit", "write-failure",
    "write-fence", "write-sequencer-ports", "write-settlement", "write-staging",
  ].map((file) => `src/backend/runtime/writes/write-sequencer/${file}.ts`),
  ...[
    "activity", "authority-fold", "background-poll", "day-builder", "day-cache", "day-reads", "logs", "publications",
    "row-evidence", "row-pipeline", "row-reads", "rows", "types", "worker-authority", "worker-cards",
  ].map((file) => `src/backend/runs/projections/run-queue-projection/projection-${file}.ts`),
];
