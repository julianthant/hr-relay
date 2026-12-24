import { prepareWindowsObserverPolicy } from "./scripts/build/windows-observer-policy.js";
import { NATIVE_FILES, SERIAL_FILES, SERIAL_STORAGE_FILES } from "./scripts/test/ci-files.js";
import { defineConfig } from "vitest/config";
import { resolve } from "node:path";
import { availableParallelism } from "node:os";
import { scaledMs } from "./tests/support/time-scale.js";

prepareWindowsObserverPolicy(import.meta.dirname);

export const REBUILD_COVERAGE_INCLUDE = ["src/**/*.ts", "src/**/*.tsx"] as const;
export const REBUILD_UNIT_TEST_INCLUDE = ["tests/**/*.test.ts"] as const;
const UNIT_EXCLUDE_GLOBS = [
  "tests/**/*.integration.test.ts",
  "tests/architecture/**",
  "tests/perf/**",
] as const;
export const REBUILD_INTEGRATION_TEST_INCLUDE = ["tests/**/*.integration.test.ts"] as const;
const INTEGRATION_EXCLUDE_GLOBS = [
  "tests/perf/**",
] as const;

export function nativeRunExcludes(optIn: string | undefined): readonly string[] {
  if (optIn === "1") return [];
  return [...new Set([...NATIVE_FILES, ...SERIAL_FILES, ...SERIAL_STORAGE_FILES])].sort();
}

export function namedNativeRefusal(argv: readonly string[], optIn: string | undefined, cwd = process.cwd()): string | undefined {
  if (optIn === "1") return undefined;
  const optedOut = new Set(nativeRunExcludes(undefined));
  const base = cwd.replaceAll("\\", "/").replace(/\/$/u, "");
  const named = argv.map(arg => {
    const normalized = arg.replaceAll("\\", "/");
    if (normalized.startsWith(`${base}/`)) return normalized.slice(base.length + 1);
    return normalized.replace(/^\.\//u, "");
  }).filter(file => optedOut.has(file));
  if (named.length === 0) return undefined;
  return `Set RELAY_TEST_NATIVE=1 to run native, serial, and serial-storage tests. Not run: ${named.join(", ")}`;
}

const nativeExcludes = nativeRunExcludes(process.env.RELAY_TEST_NATIVE);
export const REBUILD_UNIT_TEST_EXCLUDE = [...UNIT_EXCLUDE_GLOBS, ...nativeExcludes];
export const REBUILD_INTEGRATION_TEST_EXCLUDE = [...INTEGRATION_EXCLUDE_GLOBS, ...nativeExcludes];
export const REBUILD_ARCHITECTURE_TEST_INCLUDE = [
  "tests/architecture/**/*.test.ts",
] as const;
export const REBUILD_ARCHITECTURE_TEST_EXCLUDE = [] as const;
export const REBUILD_PERF_TEST_INCLUDE = ["tests/perf/**/*.test.ts"] as const;
export const REBUILD_PERF_TEST_EXCLUDE = [] as const;
export const REBUILD_TEST_PROJECTS = [
  { name: "unit", include: REBUILD_UNIT_TEST_INCLUDE, exclude: REBUILD_UNIT_TEST_EXCLUDE },
  { name: "integration", include: REBUILD_INTEGRATION_TEST_INCLUDE, exclude: REBUILD_INTEGRATION_TEST_EXCLUDE },
  {
    name: "architecture",
    include: REBUILD_ARCHITECTURE_TEST_INCLUDE,
    exclude: REBUILD_ARCHITECTURE_TEST_EXCLUDE,
  },
  { name: "perf", include: REBUILD_PERF_TEST_INCLUDE, exclude: REBUILD_PERF_TEST_EXCLUDE },
] as const;
export const REBUILD_TEST_EXEC_ARGV = ["--no-experimental-webstorage"] as const;
export const REBUILD_TEST_REPORTERS = ["verbose"] as const;
export const REBUILD_COVERAGE_EXCLUSIONS: readonly {
  readonly pattern: string;
  readonly activation: {
    readonly ownerRoot: string;
    readonly status: "planned" | "active";
  };
  readonly reason: string;
}[] = [];

export const REBUILD_COVERAGE_FLOORS = {
  global: { lines: 60, statements: 60, functions: 60 },
  safetyCritical: { lines: 80, statements: 80, functions: 80 },
  branches: { phase1ReportOnly: true, phase2Global: 50, phase2SafetyCritical: 70 },
} as const;

const sharedConfig = defineConfig({
  resolve: {
    alias: {
      "@": resolve(import.meta.dirname, "src/dashboard"),
    },
  },
  test: {
    env: { TZ: "America/Los_Angeles" },
    setupFiles: ["tests/support/duo-ceremony-setup.ts", "tests/support/dashboard-lazy-import-setup.ts"],
    passWithNoTests: false,
    reporters: [...REBUILD_TEST_REPORTERS],
    execArgv: [...REBUILD_TEST_EXEC_ARGV],
    pool: "forks",
    isolate: true,
    globals: false,
    clearMocks: false,
    testTimeout: scaledMs(30_000),
    hookTimeout: scaledMs(30_000),
    coverage: {
      provider: "v8",
      reporter: ["text", "lcov"],
      include: [...REBUILD_COVERAGE_INCLUDE],
      exclude: REBUILD_COVERAGE_EXCLUSIONS.map(({ pattern }) => pattern),
      thresholds: {
        lines: REBUILD_COVERAGE_FLOORS.global.lines,
        statements: REBUILD_COVERAGE_FLOORS.global.statements,
        functions: REBUILD_COVERAGE_FLOORS.global.functions,
        "src/backend/logs/observed-data.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/logs/span-emitter.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/runs/commands/command-application.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/runs/commands/command-kernel.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/runs/commands/command-refusal.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/runs/commands/command-arms.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/runs/commands/command-replay.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/runs/commands/gate-command.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/runs/commands/intake-commands.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/runs/commands/notification-commands.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/runs/commands/run-command-context.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/runs/commands/run-lifecycle-commands.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/runs/commands/settings-command.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/runs/commands/start-command.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/runs/commands/worker-pool-commands.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/runtime/workers/worker-pool-idle.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/runs/commands/write-resolution-command.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/runs/provenance/evidence-receipt.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/runs/provenance/receipt-persistence.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/runs/provenance/receipt-admission.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/runs/provenance/receipt-entries.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/runs/provenance/receipt-gates.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/runs/provenance/receipt-history.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/runs/provenance/receipt-nodes.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/runs/provenance/receipt-observations.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/runs/provenance/receipt-output.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/runs/provenance/receipt-write-proof.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/runs/lifecycle/failure-resolution.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/processing/providers/provider-client.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/runs/lifecycle/run-claim-admission.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/runs/lifecycle/run-fan-out.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/runs/lifecycle/run-lifecycle-outcome.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/runs/lifecycle/run-record-service.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/runs/lifecycle/run-admission.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/runs/lifecycle/run-delegation.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/runs/lifecycle/run-history.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/runs/lifecycle/run-interrupts.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/runs/lifecycle/run-journal.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/runs/lifecycle/run-transition-policy.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/runs/lifecycle/run-recovery.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/runs/lifecycle/run-result.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/runs/lifecycle/run-terminalization.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/runs/settings/run-settings.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/rules/runs/summary-derivation.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/runs/provenance/task-provenance.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/runs/provenance/task-upstream.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/runs/lifecycle/terminal-authorization.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/runs/provenance/test-data-usage.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/app/composition/runtime-composition.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/runtime/checkpoints/checkpoint-patch.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/runtime/scheduling/deadline-scheduler.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/runtime/gates/duo-ceremony-gate.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/runtime/gates/gate-source-runtime.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/runtime/writes/receipt-derivation-binding.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/runtime/gates/repeat-proof.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/storage/sqlite/earlier-save.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/storage/sqlite/run-continuation.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/runtime/execution/run-executor.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/runtime/execution/run-claim-control.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/runtime/execution/run-execution-state.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/runtime/execution/run-interruption.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/runtime/execution/run-plan-context.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/runtime/execution/run-plan-refresh.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/runtime/execution/run-plan-task.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/runtime/execution/run-prerequisite-hold.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/runtime/execution/run-walk-child.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/runtime/execution/run-walk-replay.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/runtime/execution/run-walk-state.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/runtime/execution/run-walk-transaction.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/runtime/execution/task-attempts.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/runtime/execution/task-evidence.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/runtime/workers/worker-turn.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/runtime/execution/run-execution-outcome.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/runtime/execution/run-execution-plan.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/runtime/execution/run-execution-task.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/runtime/execution/run-execution-walk.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/runtime/execution/run-execution-write.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/runtime/policies/durable-intent.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/runtime/policies/idle-claim.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/runtime/policies/task-retry.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/runtime/execution/run-failure.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/runtime/workers/worker-loop.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/runtime/workers/worker-sessions.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/runtime/workers/session-acquisition.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/runtime/workers/session-control.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/runtime/workers/session-driver-lease.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/runtime/workers/session-registry.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/runtime/writes/receipt-citations.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/runtime/writes/write-input-rebuild.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/runtime/writes/write-runtime.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/runtime/writes/write-resolution-binding.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/runtime/writes/write-sequencer.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/runtime/writes/bounded-task.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/runtime/writes/idempotency-probe.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/runtime/writes/write-sequencer/inline-write-recovery.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/runtime/writes/write-sequencer/saved-effect-verification.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/runtime/writes/write-sequencer/settled-write-reuse.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/runtime/writes/write-sequencer/transaction-admission.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/runtime/writes/write-sequencer/transaction-preview.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/runtime/writes/write-sequencer/transaction-probe.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/runtime/writes/write-sequencer/transaction-task-steps.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/runtime/writes/write-sequencer/write-commit.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/runtime/writes/write-sequencer/write-failure.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/runtime/writes/write-sequencer/write-fence.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/runtime/writes/write-sequencer/write-sequencer-ports.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/runtime/writes/write-sequencer/write-settlement.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/runtime/writes/write-sequencer/write-staging.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/runs/projections/run-queue-projection/projection-activity.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/runs/projections/run-queue-projection/projection-authority-fold.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/runs/projections/run-queue-projection/projection-background-poll.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/runs/projections/run-queue-projection/projection-day-builder.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/runs/projections/run-queue-projection/projection-day-cache.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/runs/projections/run-queue-projection/projection-day-reads.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/runs/projections/run-queue-projection/projection-logs.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/runs/projections/run-queue-projection/projection-publications.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/runs/projections/run-queue-projection/projection-row-evidence.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/runs/projections/run-queue-projection/projection-row-pipeline.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/runs/projections/run-queue-projection/projection-row-reads.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/runs/projections/run-queue-projection/projection-rows.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/runs/projections/run-queue-projection/projection-types.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/runs/projections/run-queue-projection/projection-worker-authority.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/runs/projections/run-queue-projection/projection-worker-cards.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/workflow-kit/mutation-capability.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/storage/admission/installation/account-deletion-intent.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/storage/admission/installation/authority-restore-evidence.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/storage/admission/installation/authority-restore-lease.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/storage/admission/installation/control-files.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/storage/admission/installation/control-upgrade-archive.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/storage/admission/installation/control-upgrade-browser-json.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/storage/admission/installation/control-upgrade-browser-plan.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/storage/admission/installation/control-upgrade-files.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/storage/admission/installation/control-upgrade-inventory.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/storage/admission/installation/control-upgrade-receipt.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/storage/admission/installation/control-upgrade-run.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/storage/admission/installation/control-upgrade-source.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/storage/admission/installation/fixed-layout-publication.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/storage/admission/installation/flat-start-clean.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/storage/admission/installation/installation-adoption.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/storage/admission/installation/installation-types.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/storage/admission/installation/lease-custody.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/storage/admission/installation/locator-records.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/storage/admission/installation/machine-registry.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/storage/admission/installation/predecessor-restore.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/storage/admission/installation/profile-account-deletion.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/storage/admission/installation/profile-control-formats.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/storage/admission/installation/profile-control-preflight.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/storage/admission/installation/profile-control-version-cleanup.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/storage/admission/installation/profile-draft.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/storage/admission/installation/profile-login-conversion.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/storage/admission/installation/profile-login-journal.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/storage/admission/installation/profile-login-recovery.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/storage/admission/installation/profile-onboarding-finish.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/storage/admission/installation/profile-registry-evidence.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/storage/admission/installation/profile-registry-proof.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/storage/admission/installation/registry-file-witness.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/storage/admission/installation/registry-publication.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/storage/admission/installation/root-ownership.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/storage/admission/installation/startup-control-recovery.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/storage/admission/installation/stopped-control-upgrade.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/storage/admission/installation/stopped-profile-logout.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/storage/admission/installation/stopped-profile-upgrade.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/backend/storage/sqlite/authority-{change-admission,connection,dashboard-snapshot,database,errors,inspection,repositories,run-evidence,stopped-reads,stored-rows,upgrades}.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/**/*recovery*.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
        "src/**/*projection*.ts": REBUILD_COVERAGE_FLOORS.safetyCritical,
      },
    },
  },
});

export default defineConfig({
  ...sharedConfig,
  test: {
    ...sharedConfig.test,
    globalSetup: ["tests/support/private-temp-setup.ts"],
    maxWorkers: Math.min(4, availableParallelism()),
    projects: REBUILD_TEST_PROJECTS.map(({ name, include, exclude }) => ({
      ...sharedConfig,
      extends: false,
      test: {
        ...sharedConfig.test,
        name,
        include: [...include],
        exclude: [...exclude],
        fileParallelism: true,
      },
    })),
  },
});

const nativeRefusal = namedNativeRefusal(process.argv, process.env.RELAY_TEST_NATIVE);
if (nativeRefusal !== undefined) {
  process.stderr.write(`${nativeRefusal}\n`);
  process.exit(1);
}
