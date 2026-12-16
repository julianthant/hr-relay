import { z } from "zod";
import { deepFreeze } from "../../rules/validation/immutability.js";
import { BrowserSystemIdSchema, ProviderCapabilityIdSchema } from "../../rules/identity/ids.js";
import { PreflightScenarioIdSchema } from "../trust/preflight-scenarios.js";
import { PreflightCheckIdSchema } from "../preflight/preflight-contract.js";
import { GeocoderProviderIdSchema } from "../providers/providers.js";

export const RuntimeDependencyIdSchema = z.string()
  .regex(/^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$/)
  .brand<"RuntimeDependencyId">();
export const RuntimeConsumerIdSchema = z.enum([
  "runtime-composition",
  "system-driver",
  "provider-adapter",
  "workflow-enqueue",
  "dashboard-startup",
  "settings-health",
  "cli-doctor",
  "test-login",
  "authority-storage",
  "artifact-storage",
  "recovery-service",
]);
export const RuntimeConsumerSpecSchema = z.strictObject({
  id: RuntimeConsumerIdSchema,
  kind: z.enum(["composition", "driver", "adapter", "command", "projection", "storage", "recovery"]),
  owner: z.string().regex(/^src\/[a-z0-9/_-]+$/),
});
export const RUNTIME_CONSUMERS = deepFreeze(RuntimeConsumerSpecSchema.array().parse([
  { id: "runtime-composition", kind: "composition", owner: "src/backend/app" },
  { id: "system-driver", kind: "driver", owner: "src/backend/systems" },
  { id: "provider-adapter", kind: "adapter", owner: "src/backend/processing/providers" },
  { id: "workflow-enqueue", kind: "command", owner: "src/backend/runs/start" },
  { id: "dashboard-startup", kind: "composition", owner: "src/backend/app" },
  { id: "settings-health", kind: "projection", owner: "src/backend/runs/queries" },
  { id: "cli-doctor", kind: "projection", owner: "src/cli" },
  { id: "test-login", kind: "command", owner: "src/backend/runtime/browser" },
  { id: "authority-storage", kind: "storage", owner: "src/backend/storage/sqlite" },
  { id: "artifact-storage", kind: "storage", owner: "src/backend/storage/artifacts" },
  { id: "recovery-service", kind: "recovery", owner: "src/backend/storage/sqlite" },
]));

const SystemConfigKeySchema = z.enum([
  "ucpath",
  "crm",
  "onbase",
  "kuali",
  "servicenow",
  "i9",
  "newKronos",
  "oldKronos",
  "sharepoint",
]);
const SystemCredentialSchema = z.enum(["ucpath-sso", "sharepoint-url"]);

export const SYSTEM_CONFIG_KEY_BY_ID = {
  ucpath: "ucpath",
  crm: "crm",
  onbase: "onbase",
  kuali: "kuali",
  servicenow: "servicenow",
  i9: "i9",
  "new-kronos": "newKronos",
  "old-kronos": "oldKronos",
  sharepoint: "sharepoint",
} as const satisfies Record<z.infer<typeof BrowserSystemIdSchema>, z.infer<typeof SystemConfigKeySchema>>;

export const SYSTEM_CREDENTIAL_BY_ID = {
  ucpath: "ucpath-sso",
  crm: "ucpath-sso",
  onbase: "ucpath-sso",
  kuali: "ucpath-sso",
  servicenow: "ucpath-sso",
  i9: "ucpath-sso",
  "new-kronos": "ucpath-sso",
  "old-kronos": "ucpath-sso",
  sharepoint: "sharepoint-url",
} as const satisfies Record<z.infer<typeof BrowserSystemIdSchema>, z.infer<typeof SystemCredentialSchema>>;

export const SystemRuntimeSpecSchema = z.strictObject({
  system: BrowserSystemIdSchema,
  configKey: SystemConfigKeySchema,
  routes: z.array(z.string().regex(/^[a-z][A-Za-z0-9]*$/)).min(1),
  credential: SystemCredentialSchema,
  consumer: RuntimeConsumerIdSchema,
});

export const SYSTEM_RUNTIME_SPECS = deepFreeze(SystemRuntimeSpecSchema.array().parse([
  { system: "ucpath", configKey: "ucpath", routes: ["login", "smartHr", "jobSummary", "personalData", "personProfile"], credential: "ucpath-sso", consumer: "system-driver" },
  { system: "crm", configKey: "crm", routes: ["entry", "onboardingSearch", "ucPathEntrySheet", "onboardingHistory", "idocsViewer"], credential: "ucpath-sso", consumer: "system-driver" },
  { system: "onbase", configKey: "onbase", routes: ["entry"], credential: "ucpath-sso", consumer: "system-driver" },
  { system: "kuali", configKey: "kuali", routes: ["entry"], credential: "ucpath-sso", consumer: "system-driver" },
  { system: "servicenow", configKey: "servicenow", routes: ["entry"], credential: "ucpath-sso", consumer: "system-driver" },
  { system: "i9", configKey: "i9", routes: ["entry", "app"], credential: "ucpath-sso", consumer: "system-driver" },
  { system: "new-kronos", configKey: "newKronos", routes: ["entry"], credential: "ucpath-sso", consumer: "system-driver" },
  { system: "old-kronos", configKey: "oldKronos", routes: ["entry"], credential: "ucpath-sso", consumer: "system-driver" },
  { system: "sharepoint", configKey: "sharepoint", routes: ["entry"], credential: "sharepoint-url", consumer: "system-driver" },
]));

export const ProviderAdapterSpecSchema = z.strictObject({
  provider: GeocoderProviderIdSchema,
  capabilities: z.array(ProviderCapabilityIdSchema).min(1),
  endpoint: z.url(),
  consumer: RuntimeConsumerIdSchema,
});

export const PROVIDER_ADAPTER_SPECS = deepFreeze(ProviderAdapterSpecSchema.array().parse([
  { provider: "census", capabilities: ["geocode.census"], endpoint: "https://geocoding.geo.census.gov/geocoder/locations", consumer: "provider-adapter" },
  { provider: "nominatim", capabilities: ["geocode.nominatim"], endpoint: "https://nominatim.openstreetmap.org/search", consumer: "provider-adapter" },
]));

export const LocalProviderAdapterSpecSchema = z.discriminatedUnion("capability", [
  z.strictObject({ capability: z.literal("workbooks.library"), owner: z.literal("src/backend/processing/providers/workbook-library-adapter.ts"),
    dependency: z.literal("storage.sqlite"), check: z.literal("authority.health") }),
  z.strictObject({ capability: z.literal("ocr.approved-snapshot"), owner: z.literal("src/backend/processing/providers/ocr-approved-snapshot-adapter.ts"),
    dependency: z.literal("storage.sqlite"), check: z.literal("authority.health") }),
  z.strictObject({ capability: z.literal("ocr.review"), owner: z.literal("src/backend/processing/providers/ocr-review-adapter.ts"),
    dependency: z.literal("storage.sqlite"), check: z.literal("authority.health") }),
]);
export const LOCAL_PROVIDER_ADAPTER_SPECS = deepFreeze(LocalProviderAdapterSpecSchema.array().parse([
  { capability: "workbooks.library", owner: "src/backend/processing/providers/workbook-library-adapter.ts", dependency: "storage.sqlite", check: "authority.health" },
  { capability: "ocr.approved-snapshot", owner: "src/backend/processing/providers/ocr-approved-snapshot-adapter.ts", dependency: "storage.sqlite", check: "authority.health" },
  { capability: "ocr.review", owner: "src/backend/processing/providers/ocr-review-adapter.ts", dependency: "storage.sqlite", check: "authority.health" },
]));

const ProviderBackedFeatureCapabilitySchema = z.never();

export const FeatureRuntimeSpecSchema = z.strictObject({
  feature: ProviderBackedFeatureCapabilitySchema,
  providerCapability: ProviderCapabilityIdSchema,
  dependency: RuntimeDependencyIdSchema,
  check: PreflightCheckIdSchema,
  minimumHealthyProviders: z.number().int().positive(),
  consumer: RuntimeConsumerIdSchema,
  scenario: PreflightScenarioIdSchema,
  justification: z.string().min(1),
});

export const FEATURE_RUNTIME_SPECS = deepFreeze(FeatureRuntimeSpecSchema.array().parse([]));
