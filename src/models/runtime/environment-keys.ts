import { MIGRATED_SETTINGS_ENVIRONMENT_KEYS, RETIRED_PROTECTED_SETTINGS_ENVIRONMENT_KEYS, RETIRED_TEST_TARGET_ENVIRONMENT_KEYS } from "../config/catalog.js";
import { HOST_PRIMARY_DISPLAY_ENV } from "../config/host-display.js";
import { deepFreeze } from "../../rules/validation/immutability.js";
import { BRANCH_BINDING_ENV, DEVELOPMENT_DEBUG_MIRROR_ENV, DISPOSABLE_PROFILE_WORKSPACE_ENV, PARENT_BUILD_ID_ENV, SEEDED_LAUNCH_ENV, RUNTIME_PROFILE_ENV } from "../config/secrets.js";
import { PROCESS_MECHANICS_ENVIRONMENT_OWNER, RuntimeEnvironmentExactSpecSchema } from "./environment-schemas.js";

const SECRET_ENVIRONMENT_SPECS = [
  { key: "UCPATH_USER_ID", classification: "direct-identifier" },
  { key: "UCPATH_PASSWORD", classification: "secret" },
  { key: "ONBOARDING_ROSTER_URL", classification: "secret" },
  { key: "HRAUTO_ACTIVITY_PERSON_PSEUDONYM_HMAC_KEY", classification: "secret" },
  { key: "HRAUTO_ACTIVITY_PERSON_PSEUDONYM_KEY_GENERATION", classification: "non-secret-config" },
] as const;

const TEST_TARGET_SECRET_ENVIRONMENT_KEY_SET: ReadonlySet<string> = new Set(
  RETIRED_TEST_TARGET_ENVIRONMENT_KEYS,
);

const PROVIDER_MODEL_ENVIRONMENT_KEYS = [
  "OCR_GEMINI_MODELS", "OCR_GROQ_MODELS", "OCR_MISTRAL_MODELS",
  "OCR_OPENROUTER_MODELS", "OCR_SAMBANOVA_MODELS",
] as const;
const SINGULAR_PROVIDER_MODEL_ENVIRONMENT_KEYS = [
  "OCR_GEMINI_MODEL", "OCR_GROQ_MODEL", "OCR_MISTRAL_MODEL",
  "OCR_OPENROUTER_MODEL", "OCR_SAMBANOVA_MODEL",
] as const;

const TEST_ONLY_ENVIRONMENT_KEYS = [
  "TZ", "NODE_OPTIONS", "RELAY_TEST_KEYCHAIN", "RELAY_TEST_NATIVE", "RELAY_TEST_TIME_SCALE", "RELAY_TEST_PROCESS_IMPORT",
  "CI", "INTEGRATION_RUN", "RUNNER_TEMP", "PR_BODY",
  "GITHUB_ACTIONS", "RUNNER_ENVIRONMENT", "GITHUB_JOB", "GITHUB_EVENT_NAME", "GITHUB_REF", "GITHUB_WORKFLOW_REF",
  "TMPDIR", "TMP", "TEMP", "KEEP_TEST_TMP",
] as const;

const INERT_RETIRED_ENVIRONMENT_KEYS = [
  ...PROVIDER_MODEL_ENVIRONMENT_KEYS, ...SINGULAR_PROVIDER_MODEL_ENVIRONMENT_KEYS,
  "CAPTURE_NGROK", "CAPTURE_NGROK_URL", "CAPTURE_PUBLIC_URL",
  "DEBUG", "E2E_DEBUG",
  "HRAUTO_DASHBOARD_ALLOWED_ORIGINS", "HRAUTO_DASHBOARD_ALLOW_LAN",
  "HRAUTO_DASHBOARD_DEV_ORIGIN", "HRAUTO_DASHBOARD_HOST", "HRAUTO_DASHBOARD_LAN_PASSWORD",
  "HRAUTO_ELECTIONS_CSV", "HRAUTO_NAV_RETRIES", "HRAUTO_SESSION_CLOSE_TIMEOUT_MS", "HRAUTO_TRACKER_DIR",
  "HR_AUTOMATION_DUO_WEBAUTHN_CREDENTIAL_PATH", "HR_AUTOMATION_DUO_WEBAUTHN_LOCK_DIR",
  "HR_AUTOMATION_DUO_WEBAUTHN_LOCK_STALE_MS", "HR_AUTOMATION_VOICE_CUES",
  "HR_DUO_FACTOR_TIMEOUT_MS", "HR_DUO_PROMPT_RENDER_GRACE_MS", "I9_CHECK_TRACKER_PATH",
  "KRONOS_CALENDAR_BIND_MS", "KRONOS_CALENDAR_POLL_MS", "KRONOS_CALENDAR_SETTLE_MS",
  "KRONOS_CALENDAR_STEP_TIMEOUT_MS", "KRONOS_PICKER_APPLY_MS", "KRONOS_PICKER_OPEN_MS",
  "KRONOS_PICKER_RANGE_MS", "KRONOS_RANGE_READBACK_POLL_MS", "KRONOS_RANGE_READBACK_TIMEOUT_MS",
  "OCR_PROVIDER_ATTEMPT_TIMEOUT_MS", "OCR_SQLITE_DEPENDENCIES", "OCR_VERIFY_WATCH_TIMEOUT_MS",
  "PLAYWRIGHT_BROWSERS_PATH", "SEPARATIONS_ROSTER_URL",
] as const;

export const RETIRED_ENVIRONMENT_KEYS = deepFreeze([...MIGRATED_SETTINGS_ENVIRONMENT_KEYS]);

const DOCUMENTED_ENVIRONMENT_KEYS: ReadonlySet<string> = new Set(["INTEGRATION_RUN", "RUNNER_TEMP", "PR_BODY"]);
const TEST_ONLY_ENVIRONMENT_OWNERS = {
  PR_BODY: ["tests/architecture/tooling/exception-growth.test.ts"],
  NODE_OPTIONS: ["tests/support/duo-ceremony-setup.ts", "tests/support/helpers/credential-keychain-fake.ts"],
  RELAY_TEST_KEYCHAIN: ["tests/support/helpers/credential-keychain-fake.ts"],
  RELAY_TEST_NATIVE: ["vitest.config.ts", "tests/architecture/tooling/guard-manifest.test.ts"],
  RELAY_TEST_TIME_SCALE: ["tests/support/time-scale.ts"],
  RELAY_TEST_PROCESS_IMPORT: ["tests/support/compiled-process.ts", "tests/support/compiled-process-setup.ts"],
  CI: ["scripts/bench/speed-profile.ts"],
  INTEGRATION_RUN: ["scripts/test/affected-tests.ts"],
  RUNNER_TEMP: ["scripts/test/affected-tests.ts"],
  GITHUB_ACTIONS: ["scripts/build/windows-package.ts"],
  RUNNER_ENVIRONMENT: ["scripts/build/windows-package.ts"],
  GITHUB_JOB: ["scripts/build/windows-package.ts"],
  GITHUB_EVENT_NAME: ["scripts/build/windows-package.ts"],
  GITHUB_REF: ["scripts/build/windows-package.ts"],
  GITHUB_WORKFLOW_REF: ["scripts/build/windows-package.ts"],
  TMPDIR: [
    "tests/support/private-temp-setup.ts",
    "tests/backend/app/composition/dashboard/compose.public-profile-shell.integration.test.ts",
    "tests/backend/storage/sqlite/readonly-authority-snapshot.integration.test.ts",
  ],
  TMP: [
    "tests/support/private-temp-setup.ts",
    "tests/backend/app/composition/dashboard/compose.public-profile-shell.integration.test.ts",
  ],
  TEMP: [
    "tests/support/private-temp-setup.ts",
    "tests/backend/app/composition/dashboard/compose.public-profile-shell.integration.test.ts",
  ],
  KEEP_TEST_TMP: ["tests/support/private-temp-setup.ts"],
  TZ: [
    "tests/rules/runs/summary-derivation.derivation.integration.test.ts",
    "tests/perf/dashboard-fixture.integration.test.ts",
    "tests/backend/storage/admission/process-identity.integration.test.ts",
  ],
} as const;

export const RUNTIME_ENVIRONMENT_EXACT = deepFreeze(RuntimeEnvironmentExactSpecSchema.array().parse([
  ...["ProgramFiles", "ProgramFiles(x86)"].map(key => ({ key, classification: "non-secret-config", disposition: "active",
    channel: "host-programs", owner: PROCESS_MECHANICS_ENVIRONMENT_OWNER, documented: true })),
  { key: "LOCALAPPDATA", classification: "direct-identifier", disposition: "active", channel: "host-storage", owner: "src/models/config/secrets.ts", documented: true },
  { key: RUNTIME_PROFILE_ENV, classification: "non-secret-config", disposition: "active", channel: "host-storage", owner: PROCESS_MECHANICS_ENVIRONMENT_OWNER, documented: true },
  { key: BRANCH_BINDING_ENV, classification: "direct-identifier", disposition: "active", channel: "host-storage", owner: PROCESS_MECHANICS_ENVIRONMENT_OWNER, documented: true },
  { key: DISPOSABLE_PROFILE_WORKSPACE_ENV, classification: "direct-identifier", disposition: "active", channel: "host-storage", owner: PROCESS_MECHANICS_ENVIRONMENT_OWNER, documented: false },
  { key: SEEDED_LAUNCH_ENV, classification: "direct-identifier", disposition: "active", channel: "host-storage", owner: PROCESS_MECHANICS_ENVIRONMENT_OWNER, documented: true },
  {
    key: DEVELOPMENT_DEBUG_MIRROR_ENV,
    classification: "non-secret-config",
    disposition: "active",
    channel: "development-diagnostics",
    owner: "src/models/config/secrets.ts",
    documented: true,
  },
  {
    key: "SystemRoot",
    classification: "non-secret-config",
    disposition: "active",
    channel: "process-mechanics",
    owner: PROCESS_MECHANICS_ENVIRONMENT_OWNER,
    documented: true,
  },
  {
    key: PARENT_BUILD_ID_ENV,
    classification: "non-secret-config",
    disposition: "active",
    channel: "process-mechanics",
    owner: PROCESS_MECHANICS_ENVIRONMENT_OWNER,
    documented: false,
  },
  {
    key: "HRAUTO_DASHBOARD_LAUNCH_NONCE",
    classification: "direct-identifier",
    disposition: "active",
    channel: "process-ownership",
    owner: "src/models/dashboard/dashboard-frontend-owner.ts",
    documented: false,
  },
  {
    key: HOST_PRIMARY_DISPLAY_ENV,
    classification: "non-secret-config",
    disposition: "active",
    channel: "config-default",
    owner: "src/models/config/host-display.ts",
    documented: false,
  },
  ...RETIRED_ENVIRONMENT_KEYS.map((key) => ({
    key,
    classification: SECRET_ENVIRONMENT_SPECS.find((spec) => spec.key === key)?.classification
      ?? (key === "TIMEKEEPER_NAME" || TEST_TARGET_SECRET_ENVIRONMENT_KEY_SET.has(key)
        ? "direct-identifier" : "non-secret-config"),
    disposition: "migrated-refused",
    reason: TEST_TARGET_SECRET_ENVIRONMENT_KEY_SET.has(key)
      ? "test-target input moved to ignored config/test-data.local.json; remove it"
      : RETIRED_PROTECTED_SETTINGS_ENVIRONMENT_KEYS.some(retired => retired === key)
      ? "protected setting retired; remove it from the environment"
      : "setting moved to the settings authority; set it in Settings, then remove it",
    documented: false,
  })),
  ...TEST_ONLY_ENVIRONMENT_KEYS.map((key) => ({
    key,
    classification: "test-only",
    disposition: "test-only",
    owners: TEST_ONLY_ENVIRONMENT_OWNERS[key],
    documented: DOCUMENTED_ENVIRONMENT_KEYS.has(key),
  })),
  ...INERT_RETIRED_ENVIRONMENT_KEYS.map((key) => ({
    key,
    classification: "retired-in-target",
    disposition: "retired-in-target",
    reason: "legacy environment override is not read by the isolated rebuild runtime",
    documented: DOCUMENTED_ENVIRONMENT_KEYS.has(key),
  })),
]));
