import type { z } from "zod";
import { MIGRATED_SETTINGS_ENVIRONMENT_KEYS, RETIRED_TEST_TARGET_ENVIRONMENT_KEYS } from "../config/catalog.js";
import { BRANCH_BINDING_ENV, SECRET_SPECS, DEVELOPMENT_DEBUG_MIRROR_ENV, DISPOSABLE_PROFILE_WORKSPACE_ENV, PARENT_BUILD_ID_ENV, SEEDED_LAUNCH_ENV, RUNTIME_PROFILE_ENV } from "../config/secrets.js";
import { PROCESS_MECHANICS_ENVIRONMENT_OWNER, RuntimeEnvironmentRegistrySchema } from "./environment-schemas.js";

type Registry = z.infer<typeof RuntimeEnvironmentRegistrySchema>;
type ExactSpec = Registry["exact"][number];
type ActiveSpec = Extract<ExactSpec, { disposition: "active" }>;
type ComputedReader = Registry["computedReaders"][number];
type Audit = { registry: Registry; exact: ReadonlyMap<string, ExactSpec>; violations: string[] };

function duplicateValues(values: readonly string[]): readonly string[] {
  return values.filter((value, index) => values.indexOf(value) !== index);
}

export function isEnvironmentFamilyMember(key: string, prefix: string, maximum: number): boolean {
  if (key === prefix) return true;
  const suffix = key.slice(prefix.length);
  return /^\d+$/.test(suffix) && Number(suffix) >= 2 && Number(suffix) <= maximum;
}

export function auditRuntimeEnvironmentInventory(input: unknown): readonly string[] {
  const parsed = RuntimeEnvironmentRegistrySchema.safeParse(input);
  if (!parsed.success) return ["runtime environment registry failed strict parsing"];
  const registry = parsed.data;
  const audit: Audit = { registry, exact: new Map(registry.exact.map((spec) => [spec.key, spec])), violations: [] };
  auditDuplicates(audit);
  auditFamilyOverlap(audit);
  auditCanonicalMechanic(audit, "SystemRoot");
  auditCanonicalMechanic(audit, PARENT_BUILD_ID_ENV);
  auditActiveOwners(audit);
  auditFamilyOwners(audit);
  auditMigratedKeys(audit);
  auditSecretSources(audit);
  auditExactReaders(audit);
  auditComputedReaders(audit);
  return audit.violations;
}

function auditDuplicates({ registry, violations }: Audit): void {
  const report = (label: string, values: readonly string[]): void => {
    const duplicates = duplicateValues(values);
    if (duplicates.length > 0) violations.push(`${label}: ${[...new Set(duplicates)].join(", ")}`);
  };
  report("duplicate exact environment keys", registry.exact.map(({ key }) => key));
  report("duplicate environment families", registry.families.map(({ prefix }) => prefix));
  report("duplicate computed environment readers", registry.computedReaders.map((reader) =>
    [reader.path, reader.enclosingSymbol, reader.accessKind, reader.operation, reader.expressionFingerprint].join("|")
  ));
  report("duplicate exact reader ownership entries", registry.exactReaderOwners.map(({ key }) => key));
}

function auditFamilyOverlap({ registry, violations }: Audit): void {
  for (const family of registry.families) {
    for (const exactSpec of registry.exact) {
      if (isEnvironmentFamilyMember(exactSpec.key, family.prefix, family.maximum)) {
        violations.push(`exact environment key ${exactSpec.key} overlaps family ${family.prefix}`);
      }
    }
  }
}

function auditCanonicalMechanic({ registry, exact, violations }: Audit, key: string): void {
  const spec = exact.get(key);
  if (spec?.disposition !== "active" || spec.classification !== "non-secret-config"
    || spec.channel !== "process-mechanics" || spec.owner !== PROCESS_MECHANICS_ENVIRONMENT_OWNER) {
    violations.push(`${key} must retain the canonical accessor's non-secret process-mechanics ownership`);
  }
  const reader = registry.exactReaderOwners.find(candidate => candidate.key === key);
  if (reader?.paths.length !== 1 || reader.paths[0] !== PROCESS_MECHANICS_ENVIRONMENT_OWNER) {
    violations.push(`${key} exact reader must be solely the canonical environment accessor`);
  }
}

const HOST_IDENTIFIER_KEYS: readonly string[] = ["LOCALAPPDATA", BRANCH_BINDING_ENV, DISPOSABLE_PROFILE_WORKSPACE_ENV, SEEDED_LAUNCH_ENV];

function expectedActiveOwner(spec: ActiveSpec): string | undefined {
  switch (spec.channel) {
    case "host-storage":
      return (spec.key === RUNTIME_PROFILE_ENV && spec.classification === "non-secret-config")
        || (HOST_IDENTIFIER_KEYS.includes(spec.key) && spec.classification === "direct-identifier")
        ? PROCESS_MECHANICS_ENVIRONMENT_OWNER : undefined;
    case "host-programs":
      return ["ProgramFiles", "ProgramFiles(x86)"].includes(spec.key) && spec.classification === "non-secret-config"
        ? PROCESS_MECHANICS_ENVIRONMENT_OWNER : undefined;
    case "process-ownership": return "src/models/dashboard/dashboard-frontend-owner.ts";
    case "config-default": return "src/models/config/host-display.ts";
    case "development-diagnostics":
      return spec.key === DEVELOPMENT_DEBUG_MIRROR_ENV ? "src/models/config/secrets.ts" : undefined;
    default: return undefined;
  }
}

function auditActiveOwners({ registry, violations }: Audit): void {
  for (const spec of registry.exact) {
    if (spec.disposition !== "active") continue;
    if (spec.channel === "process-mechanics" && (spec.key === "SystemRoot" || spec.key === PARENT_BUILD_ID_ENV)) continue;
    const expectedOwner = expectedActiveOwner(spec);
    if (expectedOwner === undefined) {
      violations.push(`${spec.key} retains forbidden active ${spec.channel} environment ownership`);
      continue;
    }
    if (spec.owner !== expectedOwner) violations.push(`${spec.key} is owned by ${spec.owner}; expected ${expectedOwner}`);
  }
}

function auditFamilyOwners({ registry, violations }: Audit): void {
  for (const family of registry.families) {
    const duplicateOwners = duplicateValues(family.owners);
    if (duplicateOwners.length > 0) violations.push(`duplicate family owners for ${family.prefix}: ${duplicateOwners.join(", ")}`);
    if (family.disposition === "active" && (family.owners.length !== 1 || family.owners[0] !== "src/models/config/secrets.ts")) {
      violations.push(`active secret family ${family.prefix} must be owned solely by src/models/config/secrets.ts`);
    }
  }
}

function auditMigratedKeys({ registry, exact, violations }: Audit): void {
  const migratedKeys = new Set(MIGRATED_SETTINGS_ENVIRONMENT_KEYS);
  for (const key of migratedKeys) {
    if (exact.get(key)?.disposition !== "migrated-refused") {
      violations.push(`migrated settings environment ${key} is not explicitly refused`);
    }
  }
  for (const spec of registry.exact) {
    if (spec.disposition === "migrated-refused" && !migratedKeys.has(spec.key)) {
      violations.push(`migrated-refused environment ${spec.key} has no settings catalog migration edge`);
    }
  }
}

function auditSecretSources({ exact, violations }: Audit): void {
  for (const secret of SECRET_SPECS) {
    if (secret.source !== "protected-store") {
      violations.push(`secret ${secret.name} must use protected-store`);
    }
  }
  for (const key of RETIRED_TEST_TARGET_ENVIRONMENT_KEYS) {
    if (exact.get(key)?.disposition !== "migrated-refused") {
      violations.push(`retired test-target environment ${key} is not explicitly refused`);
    }
  }
}

function auditExactReaders({ registry, exact, violations }: Audit): void {
  for (const reader of registry.exactReaderOwners) {
    if (!exact.has(reader.key)) violations.push(`exact reader ownership references unknown environment key ${reader.key}`);
    const duplicatePaths = duplicateValues(reader.paths);
    if (duplicatePaths.length > 0) violations.push(`duplicate exact reader paths for ${reader.key}: ${[...new Set(duplicatePaths)].join(", ")}`);
  }
}

function isDashboardLauncher(reader: ComputedReader): boolean {
  return reader.path === "scripts/dev/dashboard.ts"
    && reader.accessKind === "bulk"
    && reader.targets.kind === "bulk-pass-through"
    && reader.targets.boundary === "dashboard-child-processes";
}

function isViteOwnerRead(reader: ComputedReader): boolean {
  return reader.path === "vite.dashboard.config.ts"
    && reader.accessKind === "unresolved"
    && reader.targets.kind === "closed-targets"
    && reader.targets.exact.length === 1
    && reader.targets.exact[0] === "HRAUTO_DASHBOARD_LAUNCH_NONCE"
    && reader.targets.families.length === 0;
}

function auditComputedReaders(audit: Audit): void {
  const { registry, violations } = audit;
  for (const reader of registry.computedReaders) {
    if (reader.classification === "target-accessor" && reader.path !== "src/models/config/secrets.ts") {
      violations.push(`target computed reader must be owned by src/models/config/secrets.ts: ${reader.path}`);
    }
    if (reader.classification === "target-bootstrap" && !isDashboardLauncher(reader) && !isViteOwnerRead(reader)) {
      violations.push(`target bootstrap reader is outside the exact dashboard launcher/Vite contract: ${reader.path}`);
    }
    if (reader.targets.kind === "closed-process-mechanics" && (reader.path !== "src/models/config/secrets.ts"
      || reader.enclosingSymbol !== "workerBootstrapEnvironment" || reader.accessKind !== "unresolved"
      || reader.classification !== "target-accessor"))
      violations.push("closed process mechanics belong only to the worker bootstrap accessor");
    auditClosedTargets(audit, reader);
  }
}

function auditClosedTargets({ registry, exact, violations }: Audit, reader: ComputedReader): void {
  if (reader.targets.kind !== "closed-targets") return;
  for (const key of reader.targets.exact) {
    if (!exact.has(key)) violations.push(`computed reader ${reader.path} targets unknown exact key ${key}`);
  }
  for (const prefix of reader.targets.families) {
    if (!registry.families.some((family) => family.prefix === prefix)) {
      violations.push(`computed reader ${reader.path} targets unknown environment family ${prefix}`);
    }
  }
}
