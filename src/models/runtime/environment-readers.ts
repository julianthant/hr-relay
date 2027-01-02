import type { z } from "zod";
import { HOST_PRIMARY_DISPLAY_ENV } from "../config/host-display.js";
import { deepFreeze } from "../../rules/validation/immutability.js";
import { BRANCH_BINDING_ENV, WORKER_PROCESS_MECHANIC_KEYS, DEVELOPMENT_DEBUG_MIRROR_ENV, DISPOSABLE_PROFILE_WORKSPACE_ENV, PARENT_BUILD_ID_ENV, SEEDED_LAUNCH_ENV, RUNTIME_PROFILE_ENV } from "../config/secrets.js";
import { RETIRED_ENVIRONMENT_KEYS } from "./environment-keys.js";
import { ComputedEnvironmentReaderSchema, ExactEnvironmentReaderOwnerSchema, PROCESS_MECHANICS_ENVIRONMENT_OWNER } from "./environment-schemas.js";

export const EXACT_ENVIRONMENT_READER_OWNERS = deepFreeze(ExactEnvironmentReaderOwnerSchema.array().parse([
  { key: "ProgramFiles", paths: [PROCESS_MECHANICS_ENVIRONMENT_OWNER] },
  { key: "ProgramFiles(x86)", paths: [PROCESS_MECHANICS_ENVIRONMENT_OWNER] },
  { key: "LOCALAPPDATA", paths: ["src/models/config/secrets.ts"] },
  { key: RUNTIME_PROFILE_ENV, paths: [PROCESS_MECHANICS_ENVIRONMENT_OWNER, "electron/main.ts", "scripts/dev/relay-start.ts"] },
  { key: BRANCH_BINDING_ENV, paths: [PROCESS_MECHANICS_ENVIRONMENT_OWNER] },
  { key: DISPOSABLE_PROFILE_WORKSPACE_ENV, paths: [PROCESS_MECHANICS_ENVIRONMENT_OWNER] },
  { key: SEEDED_LAUNCH_ENV, paths: [PROCESS_MECHANICS_ENVIRONMENT_OWNER] },
  { key: DEVELOPMENT_DEBUG_MIRROR_ENV, paths: ["src/models/config/secrets.ts"] },
  { key: "SystemRoot", paths: [PROCESS_MECHANICS_ENVIRONMENT_OWNER] },
  { key: PARENT_BUILD_ID_ENV, paths: [PROCESS_MECHANICS_ENVIRONMENT_OWNER] },
  { key: "CI", paths: ["scripts/bench/speed-profile.ts"] },
  { key: "INTEGRATION_RUN", paths: ["scripts/test/affected-tests.ts"] },
  { key: "RUNNER_TEMP", paths: ["scripts/test/affected-tests.ts"] },
  { key: "GITHUB_ACTIONS", paths: ["scripts/build/windows-package.ts"] },
  { key: "RUNNER_ENVIRONMENT", paths: ["scripts/build/windows-package.ts"] },
  { key: "GITHUB_JOB", paths: ["scripts/build/windows-package.ts"] },
  { key: "GITHUB_EVENT_NAME", paths: ["scripts/build/windows-package.ts"] },
  { key: "GITHUB_REF", paths: ["scripts/build/windows-package.ts"] },
  { key: "GITHUB_WORKFLOW_REF", paths: ["scripts/build/windows-package.ts"] },
  { key: "RELAY_TEST_NATIVE", paths: ["vitest.config.ts"] },
]));

interface ComputedReaderInput {
  readonly path: string;
  readonly enclosingSymbol: string;
  readonly accessKind: "unresolved" | "bulk";
  readonly occurrenceCount: number;
  readonly expressionFingerprint: string;
  readonly classification: "target-accessor" | "target-bootstrap" | "release-tooling" | "test-only";
  readonly targets:
    | { readonly kind: "closed-process-mechanics"; readonly exact: readonly (typeof WORKER_PROCESS_MECHANIC_KEYS)[number][] }
    | {
        readonly kind: "closed-targets";
        readonly exact: readonly string[];
        readonly families: readonly string[];
      }
  | {
        readonly kind: "bulk-pass-through";
        readonly boundary:
          | "dashboard-child-processes"
          | "secure-local-environment-admission"
          | "xcode-tool-child";
        readonly reason: string;
      };
}

function computedReader(input: ComputedReaderInput): z.input<typeof ComputedEnvironmentReaderSchema> {
  const targets = input.targets.kind === "closed-process-mechanics"
    ? { ...input.targets, exact: [...input.targets.exact] }
    : input.targets.kind === "closed-targets"
    ? { ...input.targets, exact: [...input.targets.exact], families: [...input.targets.families] }
    : input.targets;
  return { ...input, targets, operation: "read", owner: input.path };
}

export const COMPUTED_ENVIRONMENT_READERS = deepFreeze(ComputedEnvironmentReaderSchema.array().parse([
  computedReader({ path: "src/models/config/secrets.ts", enclosingSymbol: "assertNoMigratedEnvironmentKeys", accessKind: "bulk", occurrenceCount: 1, expressionFingerprint: "a7f05948ce91ea69218acec2e51b3c4f2783ab3c908b4330831213b1f2b7c007", classification: "target-accessor", targets: { kind: "closed-targets", exact: RETIRED_ENVIRONMENT_KEYS, families: [] } }),
  computedReader({ path: "src/models/config/secrets.ts", enclosingSymbol: "workerBootstrapEnvironment", accessKind: "bulk", occurrenceCount: 5,
    expressionFingerprint: "a7f05948ce91ea69218acec2e51b3c4f2783ab3c908b4330831213b1f2b7c007", classification: "target-accessor",
    targets: { kind: "closed-targets", families: [],
      exact: [...RETIRED_ENVIRONMENT_KEYS, HOST_PRIMARY_DISPLAY_ENV, RUNTIME_PROFILE_ENV, BRANCH_BINDING_ENV, DISPOSABLE_PROFILE_WORKSPACE_ENV, "LOCALAPPDATA"] } }),
  computedReader({ path: "src/models/config/secrets.ts", enclosingSymbol: "workerBootstrapEnvironment", accessKind: "unresolved", occurrenceCount: 1, expressionFingerprint: "72b51583d255ce06b58a1fb09a91cfed0e89cd4cf7406fc6dea176093c81757c", classification: "target-accessor", targets: { kind: "closed-process-mechanics", exact: WORKER_PROCESS_MECHANIC_KEYS } }),
  computedReader({ path: "src/models/config/secrets.ts", enclosingSymbol: "hostAwareResolutionEnvironment", accessKind: "bulk", occurrenceCount: 2, expressionFingerprint: "a7f05948ce91ea69218acec2e51b3c4f2783ab3c908b4330831213b1f2b7c007", classification: "target-accessor", targets: { kind: "closed-targets", exact: [HOST_PRIMARY_DISPLAY_ENV], families: [] } }),
  computedReader({ path: "src/models/config/secrets.ts", enclosingSymbol: "hostAwareResolutionEnvironmentAsync", accessKind: "bulk", occurrenceCount: 2, expressionFingerprint: "a7f05948ce91ea69218acec2e51b3c4f2783ab3c908b4330831213b1f2b7c007", classification: "target-accessor", targets: { kind: "closed-targets", exact: [HOST_PRIMARY_DISPLAY_ENV], families: [] } }),
  computedReader({ path: "src/models/config/secrets.ts", enclosingSymbol: "windowsJobEnvironment", accessKind: "bulk", occurrenceCount: 1,
    expressionFingerprint: "a7f05948ce91ea69218acec2e51b3c4f2783ab3c908b4330831213b1f2b7c007", classification: "target-accessor",
    targets: { kind: "bulk-pass-through", boundary: "dashboard-child-processes",
      reason: "Windows development, npm and browser launches preserve inherited settings except Node startup options that could run before job assignment" } }),
  computedReader({ path: "scripts/dev/dashboard.ts", enclosingSymbol: "runDevDashboard", accessKind: "bulk", occurrenceCount: 1, expressionFingerprint: "e4db44daa6ead5a1e592c02fa32cfe50b23a07fb388949c32664a0ea298f82ea", classification: "target-bootstrap", targets: { kind: "bulk-pass-through", boundary: "dashboard-child-processes", reason: "the dashboard launcher forwards its inherited environment plus one owned nonce to the two same-runtime child processes" } }),
  computedReader({ path: "vite.dashboard.config.ts", enclosingSymbol: "<module>", accessKind: "unresolved", occurrenceCount: 1, expressionFingerprint: "5c77e74cb49d532097f685ae27e9a8029afb783349dbaff9f709b90a7cece316", classification: "target-bootstrap", targets: { kind: "closed-targets", exact: ["HRAUTO_DASHBOARD_LAUNCH_NONCE"], families: [] } }),
  computedReader({ path: "scripts/dev/relay-start.ts", enclosingSymbol: "assertGitEnvironment", accessKind: "bulk", occurrenceCount: 1, expressionFingerprint: "e4db44daa6ead5a1e592c02fa32cfe50b23a07fb388949c32664a0ea298f82ea", classification: "release-tooling", targets: { kind: "bulk-pass-through", boundary: "secure-local-environment-admission", reason: "release tooling and pinned release launches read only inherited key names, refuse every GIT_ key, and pass the admitted environment unchanged to the Git children that verify the tooling and production checkouts" } }),
]));
