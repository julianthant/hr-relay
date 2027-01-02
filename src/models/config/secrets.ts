import { RuntimeProfileSchema } from "./define-runtime-isolation.js";
import {
  MIGRATED_SETTINGS_ENVIRONMENT_KEYS, RETIRED_PROTECTED_SETTINGS_ENVIRONMENT_KEYS,
  RETIRED_TEST_TARGET_ENVIRONMENT_KEYS,
} from "./catalog.js";
import {
  establishHostPrimaryDisplay, establishHostPrimaryDisplayAsync, hostPrimaryDisplayEnvironment,
  type HostDisplayProbe, type HostPrimaryDisplayObservation,
} from "./host-display.js";
import type { SecretName } from "./secret-names.js";
import {
  SECRET_SPECS, SecretAvailabilitySchema, type SecretAvailability, type ProtectedSecretSource,
  SecretMissingError, SecretSourceError, registeredSecretSpec, readProtectedStore,
} from "./secret-source.js";

export { EnvironmentSecretNameSchema, SecretNameSchema } from "./secret-names.js";
export type { EnvironmentSecretName, SecretName } from "./secret-names.js";
const MIGRATED_ENVIRONMENT_KEY_SET: ReadonlySet<string> = new Set(
  MIGRATED_SETTINGS_ENVIRONMENT_KEYS,
);

function migratedEnvironmentRefusal(key: string): SecretSourceError {
  if (RETIRED_TEST_TARGET_ENVIRONMENT_KEY_SET.has(key)) {
    return new SecretSourceError(retiredTestTargetEnvironmentRefusal(key));
  }
  if (RETIRED_PROTECTED_SETTINGS_ENVIRONMENT_KEYS.some(retired => retired === key)) {
    return new SecretSourceError(`retired protected setting ${key} is refused; remove it from the environment`);
  }
  return new SecretSourceError(
    `migrated environment key ${key} is refused; set it in Settings, then remove it`,
  );
}

export function assertNoMigratedEnvironmentKeys(
  env: NodeJS.ProcessEnv = process.env,
): void {
  const migrated = Object.keys(env).find((key) => MIGRATED_ENVIRONMENT_KEY_SET.has(key));
  if (migrated !== undefined) throw migratedEnvironmentRefusal(migrated);
}

const RETIRED_TEST_TARGET_ENVIRONMENT_KEY_SET: ReadonlySet<string> = new Set(RETIRED_TEST_TARGET_ENVIRONMENT_KEYS);
export function retiredTestTargetEnvironmentRefusal(key: string): string {
  return `retired test-target environment key ${key} is refused; test-target inputs live in config/test-data.local.json, so remove it`;
}

export function protectedSecretRevision(source: ProtectedSecretSource): number {
  return readProtectedStore("protected-settings", source).revision;
}

function resolveSecretValue(name: SecretName, source: ProtectedSecretSource): string | undefined {
  registeredSecretSpec(name);
  return readProtectedStore(name, source).entries[name]?.value;
}

export function inspectSecret(
  name: SecretName,
  source: ProtectedSecretSource,
): SecretAvailability {
  const spec = registeredSecretSpec(name);
  try {
    const value = resolveSecretValue(name, source);
    if (value === undefined) {
      return SecretAvailabilitySchema.parse({
        name,
        source: spec.source,
        state: "missing",
        diagnostic: `${name} is missing from ${spec.source}`,
      });
    }
    return SecretAvailabilitySchema.parse({ name, source: spec.source, state: "present" });
  } catch (error) {
    if (!(error instanceof SecretSourceError)) throw error;
    return SecretAvailabilitySchema.parse({
      name,
      source: spec.source,
      state: "unknown",
      diagnostic: `${name} could not be resolved from ${spec.source}: ${error.message}`,
    });
  }
}

export function optionalSecret(
  name: SecretName,
  source: ProtectedSecretSource,
): string | undefined {
  return resolveSecretValue(name, source);
}

export function hostAwareResolutionEnvironment(
  probe: HostDisplayProbe,
  env: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  establishHostPrimaryDisplay(probe, env);
  return env;
}

export async function hostAwareResolutionEnvironmentAsync(probe: () => Promise<HostPrimaryDisplayObservation>, env: NodeJS.ProcessEnv = process.env): Promise<NodeJS.ProcessEnv> {
  await establishHostPrimaryDisplayAsync(probe, env);
  return env;
}

export function requireSecret(
  name: SecretName,
  source: ProtectedSecretSource,
): string {
  const value = optionalSecret(name, source);
  if (value === undefined) {
    const spec = registeredSecretSpec(name);
    throw new SecretMissingError(`${name} is missing from registered source ${spec.source}`);
  }
  return value;
}

function unresolvedDiagnostics(availabilities: readonly SecretAvailability[]): readonly string[] {
  return availabilities
    .filter((availability) => availability.state !== "present")
    .map((availability) => `${availability.name} [${availability.state}: ${availability.diagnostic}]`);
}

export function validateBootSecrets(
  source: ProtectedSecretSource,
 ): void {
  const unresolved = unresolvedDiagnostics(SECRET_SPECS.filter(({ requiredAtBoot }) => requiredAtBoot)
    .map(({ name }) => inspectSecret(name, source)));
  if (unresolved.length > 0) throw new SecretMissingError(`unresolved boot secrets: ${unresolved.join(", ")}`);
}

export const WORKER_PROCESS_MECHANIC_KEYS = Object.freeze(["PATH", "HOME", "TMPDIR", "TMP", "TEMP", "SystemRoot", "WINDIR", "COMSPEC", "PATHEXT", "LANG", "LC_ALL", "TZ"] as const);

export function windowsSystemRoot(): string | undefined {
  return process.env.SystemRoot;
}

export function windowsProgramFilesRoots(): readonly (string | undefined)[] {
  return [process.env["ProgramFiles(x86)"], process.env.ProgramFiles];
}

export const DEVELOPMENT_DEBUG_MIRROR_ENV = "RELAY_DEV_DEBUG_MIRROR";
export function developmentDebugMirrorEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[DEVELOPMENT_DEBUG_MIRROR_ENV] === "1";
}

export const RUNTIME_PROFILE_ENV = "RELAY_RUNTIME_PROFILE";
export const BRANCH_BINDING_ENV = "RELAY_BRANCH_BINDING";
export function readBranchLaunch(env: NodeJS.ProcessEnv = process.env) {
  const profile = env[RUNTIME_PROFILE_ENV], raw = env[BRANCH_BINDING_ENV];
  if (profile?.startsWith("branch:")) return { branch: profile.slice(7), raw };
  if (raw !== undefined) throw new TypeError("branch binding requires a branch profile");
  return undefined;
}

export function readRuntimeProfile(env: NodeJS.ProcessEnv = process.env) {
  if (env[RUNTIME_PROFILE_ENV]?.startsWith("branch:")) return "development";
  return RuntimeProfileSchema.default("production").parse(env[RUNTIME_PROFILE_ENV]);
}

export const SEEDED_LAUNCH_ENV = "RELAY_SEEDED_LAUNCH";
export function readSeededLaunch(env: NodeJS.ProcessEnv = process.env): string | undefined { return env[SEEDED_LAUNCH_ENV]; }
export const DISPOSABLE_PROFILE_WORKSPACE_ENV = "RELAY_DISPOSABLE_PROFILE_WORKSPACE";
export function readDisposableProfileWorkspace(env: NodeJS.ProcessEnv = process.env): string | undefined { return env[DISPOSABLE_PROFILE_WORKSPACE_ENV]; }

export const PARENT_BUILD_ID_ENV = "RELAY_PARENT_BUILD_ID";
export function parentBuildId(env: NodeJS.ProcessEnv = process.env): string | undefined { return env[PARENT_BUILD_ID_ENV]; }

export function workerBootstrapEnvironment(env: NodeJS.ProcessEnv = process.env,
  launch?: { [RUNTIME_PROFILE_ENV]: string; [BRANCH_BINDING_ENV]: string | undefined }): NodeJS.ProcessEnv {
  assertNoMigratedEnvironmentKeys(env);
  const result: NodeJS.ProcessEnv = { ...hostPrimaryDisplayEnvironment(env) };
  for (const key of WORKER_PROCESS_MECHANIC_KEYS) {
    const value = env[key];
    if (value !== undefined) result[key] = value;
  }
  const selected = launch ?? env;
  if (readRuntimeProfile(selected) !== "production") result[RUNTIME_PROFILE_ENV] = selected[RUNTIME_PROFILE_ENV];
  const binding = selected[BRANCH_BINDING_ENV];
  if (binding !== undefined) result[BRANCH_BINDING_ENV] = binding;
  const disposable = readDisposableProfileWorkspace(env);
  if (disposable !== undefined) result[DISPOSABLE_PROFILE_WORKSPACE_ENV] = disposable;
  if (disposable !== undefined || binding !== undefined) {
    const localAppData = windowsLocalApplicationData(env);
    if (localAppData !== undefined) result.LOCALAPPDATA = localAppData;
  }
  return Object.freeze(result);
}

export function windowsJobEnvironment(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([key]) => key.toUpperCase() !== "NODE_OPTIONS"));
}

export function windowsLocalApplicationData(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return env.LOCALAPPDATA;
}

export {
  SecretSpecSchema, SECRET_SPECS, SecretAvailabilitySchema, type SecretAvailability,
  ProtectedSecretSourceSchema, type ProtectedSecretSource, RuntimeInputSnapshotSchema,
  readProtectedCredentials, readProfileIdentity, SecretMissingError, SecretSourceError,
} from "./secret-source.js";
