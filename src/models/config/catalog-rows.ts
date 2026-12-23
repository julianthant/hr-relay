import { deepFreeze } from "../../rules/validation/immutability.js";

const leafConsumers = [
  { module: "src/backend/app/config/resolve.ts", purpose: "leaf composition" },
  { module: "src/backend/runtime/settings/settings-runtime.ts", purpose: "readback" },
] as const;
const routeConsumers = [
  { module: "src/backend/app/config/resolve.ts", purpose: "editable route selection" },
  { module: "src/backend/runtime/settings/settings-runtime.ts", purpose: "readback" },
] as const;
const pathConsumers = [
  { module: "src/backend/app/config/runtime-paths.ts", purpose: "default composition" },
  { module: "src/backend/app/config/resolve.ts", purpose: "leaf supply" },
] as const;
const annualConsumers = [
  { module: "src/backend/app/config/resolve.ts", purpose: "per-fiscal-year merge" },
  { module: "src/backend/runtime/settings/settings-runtime.ts", purpose: "readback" },
] as const;
const displayConsumers = [
  { module: "src/backend/app/config/resolve.ts", purpose: "explicit override above the host default" },
  { module: "src/backend/runtime/settings/settings-runtime.ts", purpose: "readback beside the observation" },
] as const;
const providerConsumers = [
  { module: "src/models/config/schema.ts", purpose: "provider invocation timeout" },
  { module: "src/backend/runtime/settings/settings-runtime.ts", purpose: "readback" },
] as const;
const protectedSettingConsumers = [
  { module: "src/models/config/secrets.ts", purpose: "requireSecret/optionalSecret" },
  { module: "src/backend/runtime/settings/settings-runtime.ts", purpose: "presence readback" },
  { module: "src/models/runtime/dependency-registry.ts", purpose: "blocking enqueue preflight" },
] as const;
const passwordConsumers = [
  { module: "src/models/config/secrets.ts", purpose: "requireSecret" },
  { module: "src/backend/runtime/settings/settings-runtime.ts", purpose: "presence readback" },
  { module: "src/models/runtime/dependency-registry.ts", purpose: "blocking enqueue preflight" },
] as const;
const probeConsumers = [
  { module: "src/models/config/host-display.ts", purpose: "probe once per process tree and publish" },
  { module: "src/backend/app/config/resolve.ts", purpose: "DEFAULT layer for the display group" },
] as const;
const stateRootConsumers = [
  { module: "src/backend/app/config/runtime-paths.ts", purpose: "isolation default composition" },
  { module: "src/backend/app/config/resolve.ts", purpose: "leaf supply (not overridable)" },
] as const;
const artifactRootConsumers = [
  { module: "src/backend/app/config/runtime-paths.ts", purpose: "isolation default composition" },
  { module: "src/backend/app/config/resolve.ts", purpose: "leaf supply" },
] as const;
const browserConsumers = [
  { module: "src/backend/app/config/runtime-paths.ts", purpose: "installation default" },
  { module: "src/backend/app/config/resolve.ts", purpose: "new-run profile root" },
] as const;
const credentialConsumers = [
  { module: "src/backend/app/config/runtime-paths.ts", purpose: "independent installation default" },
  { module: "src/backend/app/config/resolve.ts", purpose: "new-run credential path" },
] as const;
const extensionConsumers = [
  { module: "src/backend/app/config/runtime-paths.ts", purpose: "installation default" },
  { module: "src/backend/app/config/resolve.ts", purpose: "new-run extension" },
] as const;
const preferenceConsumers = [
  ...leafConsumers,
  { module: "src/dashboard/state/person-preferences-model.ts", purpose: "person appearance and shell" },
] as const;
const shortcutConsumers = [
  ...leafConsumers,
  { module: "src/dashboard/state/person-preferences-model.ts", purpose: "person assistant send key" },
] as const;
const fullAccessConsumers = [
  ...leafConsumers,
  { module: "src/backend/app/composition/dashboard/assistant.ts", purpose: "authorize supported assistant dry runs" },
  { module: "src/dashboard/state/person-preferences-model.ts", purpose: "serve the Full access switch and approval menu" },
] as const;

const settings = { kind: "document", name: "settings.json" } as const;
const code = { kind: "code", name: "code" } as const;
const ordinary = {
  defaultKind: "contract", editability: "operator", sensitivity: "ordinary", restartScope: "generation",
  sourceClass: "ordinary-settings", consumers: leafConsumers, currentSource: [settings], targetSource: settings,
} as const;

export const CATALOG_ROWS = deepFreeze([
  { key: "actor.id", schema: "LocalOperatorActorSchema.id",
    defaultKind: "contract", editability: "deployment", sensitivity: "ordinary", restartScope: "process", sourceClass: "runtime-isolation", consumers: leafConsumers,
    currentSource: [code], targetSource: code },
  { key: "actor.label", schema: "LocalOperatorActorSchema.label", ...ordinary },
  { key: "urls.kuali.prod", schema: "KualiRoutesSchema", ...ordinary, consumers: routeConsumers, currentSource: [code] },
  { key: "urls.newKronos.prod", schema: "NewKronosRoutesSchema", ...ordinary, consumers: routeConsumers, currentSource: [code] },
  { key: "urls.crm.prod", schema: "CrmRoutesSchema", ...ordinary, consumers: routeConsumers, currentSource: [code] },
  { key: "urls.onbase.prod", schema: "OnBaseRoutesSchema", ...ordinary, consumers: routeConsumers, currentSource: [code] },
  { key: "urls.ucpath.prod", schema: "UcpathRoutesSchema", ...ordinary, consumers: routeConsumers, currentSource: [code] },
  { key: "urls.i9.prod", schema: "I9RoutesSchema", ...ordinary, consumers: routeConsumers, currentSource: [code] },
  { key: "urls.oldKronos.prod", schema: "OldKronosRoutesSchema", ...ordinary, consumers: routeConsumers, currentSource: [code] },
  { key: "urls.servicenow.prod", schema: "ServiceNowRoutesSchema", ...ordinary, consumers: routeConsumers, currentSource: [code] },
  { key: "urls.sharepoint.prod", schema: "SharePointRoutesSchema", ...ordinary, consumers: routeConsumers, currentSource: [code] },
  { key: "timeouts.navigationMs", schema: "z.number().int().positive()", ...ordinary },
  { key: "timeouts.longNavigationMs", schema: "z.number().int().positive()", ...ordinary },
  { key: "timeouts.ukgNavigationMs", schema: "z.number().int().positive()", ...ordinary, currentSource: [{ kind: "env", name: "HRAUTO_UKG_NAVIGATION_MS" }] },
  { key: "timeouts.taskMs", schema: "z.number().int().positive()", ...ordinary },
  { key: "timeouts.sessionAcquireMs", schema: "z.number().int().positive()", ...ordinary },
  { key: "timeouts.duoCeremonyLeaseGraceMs", schema: "z.number().int().positive()", ...ordinary },
  { key: "timeouts.transactionMs", schema: "z.number().int().positive()", ...ordinary },
  { key: "timeouts.duoApprovalSeconds", schema: "z.number().int().positive()", ...ordinary },
  { key: "timeouts.duoApprovalCrmSeconds", schema: "z.number().int().positive()", ...ordinary },
  { key: "timeouts.retryDelayMs", schema: "z.number().int().positive()", ...ordinary },
  { key: "paths.reportsDir", schema: "AbsolutePathSchema", ...ordinary, defaultKind: "runtime-path", consumers: pathConsumers },
  { key: "paths.downloadsDir", schema: "AbsolutePathSchema", ...ordinary, defaultKind: "runtime-path", consumers: pathConsumers, currentSource: [code] },
  { key: "paths.onboardingDocsDir", schema: "AbsolutePathSchema", ...ordinary, defaultKind: "runtime-path", consumers: pathConsumers, currentSource: [code] },
  { key: "paths.i9CheckTrackerPath", schema: "AbsolutePathSchema", ...ordinary, defaultKind: "runtime-path", consumers: pathConsumers, currentSource: [code] },
  { key: "annualDates.*.jobEndDate", schema: "UsDateSchema", ...ordinary, defaultKind: "none", consumers: annualConsumers, currentSource: [{ kind: "env", name: "ANNUAL_DATES_END" }] },
  { key: "annualDates.*.kronosDefaultEndDate", schema: "UsDateSchema",
    ...ordinary, defaultKind: "none", consumers: annualConsumers, currentSource: [{ kind: "env", name: "KRONOS_DEFAULT_END_DATE" }] },
  { key: "annualDates.*.kronosDefaultStartDate", schema: "UsDateSchema",
    ...ordinary, defaultKind: "none", consumers: annualConsumers, currentSource: [{ kind: "env", name: "KRONOS_DEFAULT_START_DATE" }] },
  { key: "display.screenWidth", schema: "z.number().int().positive()", ...ordinary, defaultKind: "host-derived", consumers: displayConsumers },
  { key: "display.screenHeight", schema: "z.number().int().positive()", ...ordinary, defaultKind: "host-derived", consumers: displayConsumers },
  { key: "performance.navigationRetries", schema: "z.number().int().positive()", ...ordinary, currentSource: [{ kind: "env", name: "HRAUTO_NAVIGATION_RETRIES" }] },
  { key: "performance.separationTerminationWindowDays", schema: "z.number().int().positive()",
    ...ordinary, currentSource: [{ kind: "env", name: "HRAUTO_SEPARATION_TERMINATION_WINDOW_DAYS" }] },
  { key: "ocr.secondOpinionMax", schema: "z.number().int().positive()", ...ordinary, currentSource: [{ kind: "env", name: "OCR_SECOND_OPINION_MAX" }] },
  { key: "ocr.pageMaxWaitMs", schema: "z.number().int().positive()", ...ordinary, currentSource: [{ kind: "env", name: "OCR_PAGE_MAX_WAIT_MS" }] },
  { key: "ocr.tier1PatienceMs", schema: "z.number().int().positive()", ...ordinary, currentSource: [{ kind: "env", name: "OCR_TIER1_PATIENCE_MS" }] },
  { key: "ocr.pageConcurrency", schema: "z.number().int().nonnegative()", ...ordinary, currentSource: [settings, { kind: "env", name: "OCR_PAGE_CONCURRENCY" }] },
  { key: "ocr.disambigConcurrency", schema: "z.number().int().positive()", ...ordinary, currentSource: [{ kind: "env", name: "OCR_DISAMBIG_CONCURRENCY" }] },
  { key: "ocr.suggestConcurrency", schema: "z.number().int().positive()", ...ordinary, currentSource: [{ kind: "env", name: "OCR_SUGGEST_CONCURRENCY" }] },
  { key: "ocr.backoffBaseMs", schema: "z.number().int().positive()", ...ordinary, currentSource: [{ kind: "env", name: "OCR_BACKOFF_BASE_MS" }] },
  { key: "ocr.backoffCapMs", schema: "z.number().int().positive()", ...ordinary, currentSource: [{ kind: "env", name: "OCR_BACKOFF_CAP_MS" }] },
  { key: "ocr.maxValidationRetries", schema: "z.number().int().nonnegative()", ...ordinary, currentSource: [settings, { kind: "env", name: "OCR_MAX_VALIDATION_RETRIES" }] },
  { key: "browserHealth.monitorTickMs", schema: "z.number().int().positive()", ...ordinary, currentSource: [{ kind: "env", name: "HRAUTO_HEALTH_MONITOR_TICK_MS" }] },
  { key: "browserHealth.maxAutoRefresh", schema: "z.number().int().nonnegative()", ...ordinary, currentSource: [{ kind: "env", name: "HRAUTO_HEALTH_MONITOR_MAX_REFRESH" }] },
  { key: "browserHealth.maxReopen", schema: "z.number().int().nonnegative()", ...ordinary, currentSource: [{ kind: "env", name: "HRAUTO_HEALTH_MONITOR_MAX_REOPEN" }] },
  { key: "browser.headless", schema: "z.boolean()", ...ordinary },
  { key: "browser.closeProofMs", schema: "z.number().int().positive()", ...ordinary },
  { key: "concurrency.defaultWorkers", schema: "z.number().int().positive()", ...ordinary, currentSource: [settings, { kind: "env", name: "HRAUTO_DEFAULT_WORKERS" }] },
  { key: "daemon.idleMs", schema: "z.number().int().positive()", ...ordinary, currentSource: [{ kind: "env", name: "HRAUTO_DAEMON_IDLE_MS" }] },
  { key: "daemon.idleRepollMs", schema: "z.number().int().positive()", ...ordinary, currentSource: [{ kind: "env", name: "HRAUTO_DAEMON_IDLE_REPOLL_MS" }] },
  { key: "features.debugScreenshots", schema: "z.boolean()", ...ordinary, currentSource: [{ kind: "env", name: "DEBUG_SCREENSHOTS" }] },
  { key: "features.duoWebAuthn", schema: "z.boolean()", ...ordinary, currentSource: [{ kind: "env", name: "HR_AUTOMATION_DUO_WEBAUTHN" }] },
  { key: "providers.geocodeCensus", schema: "ProviderInvocationConfigSchema", ...ordinary, consumers: providerConsumers },
  { key: "providers.geocodeNominatim", schema: "ProviderInvocationConfigSchema", ...ordinary, consumers: providerConsumers },
  { key: "ucpathUserId", schema: "SECRET_SPECS",
    defaultKind: "required", editability: "operator", sensitivity: "protected-identifier", restartScope: "next-use", sourceClass: "protected-store", consumers: protectedSettingConsumers,
    currentSource: [{ kind: "env", name: "UCPATH_USER_ID" }], targetSource: { kind: "document", name: "protected.json" } },
  { key: "ucpathPassword", schema: "SECRET_SPECS",
    defaultKind: "required", editability: "operator", sensitivity: "protected-secret", restartScope: "next-use", sourceClass: "protected-store", consumers: passwordConsumers,
    currentSource: [{ kind: "env", name: "UCPATH_PASSWORD" }], targetSource: { kind: "document", name: "protected.json" } },
  { key: "sharepointOnboardingRosterUrl", schema: "SECRET_SPECS",
    defaultKind: "required", editability: "operator", sensitivity: "protected-secret", restartScope: "next-use", sourceClass: "protected-store", consumers: protectedSettingConsumers,
    currentSource: [{ kind: "env", name: "ONBOARDING_ROSTER_URL" }], targetSource: { kind: "document", name: "protected.json" } },
  { key: "display", schema: "DEFAULT_DISPLAY",
    defaultKind: "host-derived", editability: "derived", sensitivity: "derived-host", restartScope: "process", sourceClass: "derived-host", consumers: probeConsumers,
    currentSource: [{ kind: "probe", name: "probe" }], targetSource: { kind: "probe", name: "probe" } },
  { key: "paths.stateRoot", schema: "AbsolutePathSchema",
    defaultKind: "runtime-path", editability: "deployment", sensitivity: "ordinary", restartScope: "process", sourceClass: "runtime-isolation", consumers: stateRootConsumers,
    currentSource: [code], targetSource: code },
  { key: "paths.artifactRoot", schema: "AbsolutePathSchema",
    defaultKind: "runtime-path", editability: "deployment", sensitivity: "ordinary", restartScope: "process", sourceClass: "runtime-isolation", consumers: artifactRootConsumers,
    currentSource: [code], targetSource: code },
  { key: "paths.browserProfileRoot", schema: "AbsolutePathSchema", ...ordinary, defaultKind: "runtime-path", consumers: browserConsumers, currentSource: [code] },
  { key: "paths.duoCredential", schema: "AbsolutePathSchema", ...ordinary, defaultKind: "runtime-path", consumers: credentialConsumers, currentSource: [code] },
  { key: "paths.duoExtensionDir", schema: "AbsolutePathSchema", ...ordinary, defaultKind: "runtime-path", consumers: extensionConsumers, currentSource: [code] },
  { key: "preferences.theme", schema: "z.enum", ...ordinary, consumers: preferenceConsumers },
  { key: "preferences.animations", schema: "z.boolean", ...ordinary, consumers: preferenceConsumers },
  { key: "preferences.selectedWorkflowId", schema: "z.string", ...ordinary, consumers: preferenceConsumers },
  { key: "preferences.shortcuts.numberMode", schema: "z.enum", ...ordinary, consumers: preferenceConsumers },
  { key: "preferences.shortcuts.bindings.search", schema: "z.array", ...ordinary, consumers: preferenceConsumers },
  { key: "preferences.shortcuts.bindings.start", schema: "z.array", ...ordinary, consumers: preferenceConsumers },
  { key: "preferences.shortcuts.bindings.next", schema: "z.array", ...ordinary, consumers: preferenceConsumers },
  { key: "preferences.shortcuts.bindings.previous", schema: "z.array", ...ordinary, consumers: preferenceConsumers },
  { key: "preferences.shortcuts.bindings.attention", schema: "z.array", ...ordinary, consumers: preferenceConsumers },
  { key: "preferences.shortcuts.bindings.assistant", schema: "z.array", ...ordinary, consumers: preferenceConsumers },
  { key: "preferences.preventSleepWhileRunning", schema: "z.boolean", ...ordinary, consumers: preferenceConsumers },
  { key: "preferences.confirmCloseDuringRun", schema: "z.enum", ...ordinary, consumers: preferenceConsumers },
  { key: "preferences.notifications.runFinished", schema: "z.enum", ...ordinary, consumers: preferenceConsumers },
  { key: "preferences.notifications.needsYou", schema: "z.boolean", ...ordinary, consumers: preferenceConsumers },
  { key: "preferences.notifications.failures", schema: "z.boolean", ...ordinary, consumers: preferenceConsumers },
  { key: "preferences.notifications.sound", schema: "z.enum", ...ordinary, consumers: preferenceConsumers },
  { key: "preferences.sendShortcut", schema: "z.enum", ...ordinary, consumers: shortcutConsumers },
  { key: "preferences.assistantFullAccess", schema: "z.boolean", ...ordinary, consumers: fullAccessConsumers },
] as const);
