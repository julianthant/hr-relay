import type { PersonPreferences } from "../../../models/config/person-preferences.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { sha256Hex } from "../../../rules/validation/sha256.js";
import { SETTINGS_CATALOG } from "../../../models/config/catalog.js";
import { hostConfigFacts } from "../../../models/config/host-display.js";
import { resolveConfigWithProvenance, type ResolvedConfig } from "../../app/config/resolve.js";
import { derivePersistedSettingsFingerprint, isRetiredSettingsPath, SettingsRuntimeStatusSchema } from "../../../models/config/settings.js";
import type { StoredConfig } from "../../../models/config/snapshot.js";
import type { SettingsOverride } from "../../../models/config/schema.js";
import { ProtectedSettingsNameSchema } from "../../../models/config/protected-settings.js";
import { EditableSettingsWireSchema, LaunchSettingsWireSchema, type EditableSettingsWire, type LaunchSettingsWire } from "../../../models/dashboard/settings-editor.js";
import { EditableSettingsSectionIdSchema, settingsControlFor, settingsSectionFor } from "../../../models/dashboard/settings-catalog.js";
import { credentialPresenceUnreadable } from "../../storage/configuration/credential-store.js";
import type { Clock } from "../../../rules/time/clock.js";
import type { ProtectedSettingsRuntimeSnapshot, SettingsRuntimeSnapshot } from "../../runtime/settings/settings-runtime.js";

const SECTION_LABELS = { general: "General", display: "Display", performance: "Performance", paths: "Paths", routes: "Routes", "annual-dates": "Annual dates", providers: "Provider budgets & models" } as const;
const LABELS: Readonly<Record<string, string>> = {
  "actor.label": "Operator label", "browser.headless": "Headless browser", "display.screenWidth": "Screen width", "display.screenHeight": "Screen height",
  "ocr.pageConcurrency": "OCR page concurrency", "ocr.maxValidationRetries": "OCR validation retries",
  "timeouts.duoApprovalSeconds": "Duo approval timeout", "concurrency.defaultWorkers": "Default workers", "paths.reportsDir": "Reports directory",
  ucpathUserId: "UCPath user ID", ucpathPassword: "UCPath password",
  sharepointOnboardingRosterUrl: "SharePoint onboarding roster URL",
  "preferences.preventSleepWhileRunning": "Prevent sleep while running", "preferences.confirmCloseDuringRun": "Confirm before closing during a run",
  "preferences.notifications.runFinished": "Run finished", "preferences.notifications.needsYou": "Needs you",
  "preferences.notifications.failures": "Failures", "preferences.notifications.sound": "Notification sound",
  "preferences.sendShortcut": "Send shortcut",
  "preferences.assistantFullAccess": "Full access",
};
const DESCRIPTIONS: Readonly<Record<string, string>> = {
  "preferences.preventSleepWhileRunning": "Keep this Mac awake while a run is going.",
  "preferences.confirmCloseDuringRun": "Warn before Relay closes while a run is going.",
  "preferences.notifications.runFinished": "Set when Relay alerts you that a run has finished.",
  "preferences.notifications.needsYou": "Alert when a run is waiting for you.",
  "preferences.notifications.failures": "Alert when a run fails.",
  "preferences.notifications.sound": "Sound for finished runs, failures and runs that need you.",
  "preferences.sendShortcut": "Choose which keys send a message in the assistant.",
  "preferences.assistantFullAccess": "Let Relay start supported dry runs without asking.",
};
export function settingsLabel(key: string): string {
  return LABELS[key] ?? key.split(".").map(part => part.replace(/([a-z])([A-Z])/gu, "$1 $2")).join(" · ");
}
function atPath(value: unknown, path: string): unknown {
  let current = value;
  for (const key of path.split(".")) {
    if (current === undefined) return undefined;
    if (current === null || typeof current !== "object" || Array.isArray(current)) throw new Error("settings-editor-path-invalid");
    current = Reflect.get(current, key);
  }
  return current;
}
export type ProtectedSettingsEditorFacts = Omit<ProtectedSettingsRuntimeSnapshot, "record"> & {
  readonly record: Pick<ProtectedSettingsRuntimeSnapshot["record"], "entries">;
};

export interface SettingsEditorQueryDeps {
  readonly settings: { read(): SettingsRuntimeSnapshot & { readonly activeConfig?: StoredConfig; readonly activePreferences?: PersonPreferences } };
  readonly protectedSettings: { read(): ProtectedSettingsEditorFacts };
  readonly readProtectedPresence?: () => readonly { name: (typeof ProtectedSettingsNameSchema.options)[number]; present: boolean }[];
  readonly environment: NodeJS.ProcessEnv;
  readonly clock: Clock;
  readonly resolve?: (settings: SettingsOverride) => ResolvedConfig;
  readonly resolutions?: Readonly<{ record: ResolvedConfig; defaults: ResolvedConfig }>;
}

function resolveEditorValues(deps: SettingsEditorQueryDeps, settings: SettingsOverride) {
  const resolve = deps.resolve ?? ((settings: SettingsOverride) => resolveConfigWithProvenance(settings, hostConfigFacts(deps.environment), deps.clock));
  const resolved = deps.resolutions?.record ?? resolve(settings);
  const defaultResolution = deps.resolutions?.defaults ?? resolve({});
  const defaults = { ...defaultResolution.config, preferences: defaultResolution.preferences };
  return { resolved, defaults };
}

function editorSnapshot(deps: SettingsEditorQueryDeps) {
  const snapshot = deps.settings.read();
  const { record } = snapshot;
  const runtimeStatus = SettingsRuntimeStatusSchema.parse(snapshot.runtimeStatus);
  const { resolved, defaults } = resolveEditorValues(deps, record.settings);
  const persisted = runtimeStatus.state === "current" ? runtimeStatus.identity : runtimeStatus.persisted;
  const active = runtimeStatus.state === "current" ? runtimeStatus.identity : runtimeStatus.active;
  if (record.settingsFingerprint !== derivePersistedSettingsFingerprint(record.settings) || resolved.fingerprint !== persisted.configFingerprint) throw new Error("settings-editor-snapshot-mismatch");
  const activeConfig = snapshot.activeConfig ?? (runtimeStatus.state === "current" ? resolved.config : undefined);
  if (activeConfig === undefined) throw new Error("settings-editor-active-snapshot-missing");
  const activePreferences = snapshot.activePreferences ?? (runtimeStatus.state === "current" ? resolved.preferences : undefined);
  if (activePreferences === undefined) throw new Error("settings-editor-active-preferences-missing");
  const effectiveValues = { ...resolved.config, preferences: resolved.preferences };
  const activeValues = { ...activeConfig, preferences: activePreferences };
  if (sha256Hex(canonicalJsonStringify(activeConfig)) !== active.configFingerprint || sha256Hex(canonicalJsonStringify(resolved.config)) !== resolved.fingerprint) throw new Error("settings-editor-config-mismatch");
  return { record, runtimeStatus, active, activeConfig, effectiveValues, activeValues, defaults };
}

export function buildLaunchSettings(deps: SettingsEditorQueryDeps): LaunchSettingsWire {
  const { runtimeStatus } = editorSnapshot(deps);
  let protectedSettings: LaunchSettingsWire["protectedSettings"] = { state: "unknown" };
  if (runtimeStatus.state === "current") {
    try {
      const entries = deps.readProtectedPresence?.();
      if (entries !== undefined) protectedSettings = { state: "available", entries: [...entries] };
    } catch (error) {
      if (!credentialPresenceUnreadable(error)) throw error;
    }
  }
  return LaunchSettingsWireSchema.parse({ runtimeStatus, protectedSettings });
}

export function buildSettingsEditor(deps: SettingsEditorQueryDeps): EditableSettingsWire {
  const { record, runtimeStatus, active, activeConfig, effectiveValues, activeValues, defaults } = editorSnapshot(deps);
  const ordinary = SETTINGS_CATALOG.filter(row => row.sourceClass === "ordinary-settings" && !isRetiredSettingsPath(row.key));
  const currentFiscalYear = deps.clock.fiscalYear();
  const currentFiscalYearKey = `FY${String(currentFiscalYear)}`;
  const leaf = (key: string, path = key) => {
    const control = settingsControlFor(key);
    const settingsValue = atPath(record.settings, path);
    const effectiveValue = atPath(effectiveValues, path);
    return {
      path, catalogKey: key, input: control.input, control, label: settingsLabel(path),
      description: key.startsWith("annualDates.") ? "M/D/YYYY or MM/DD/YYYY" : DESCRIPTIONS[key] ?? settingsLabel(key),
      ...(effectiveValue === undefined ? {} : { effectiveValue }),
      ...(atPath(activeValues, path) === undefined ? {} : { activeValue: atPath(activeValues, path) }),
      ...(atPath(defaults, path) === undefined ? {} : { defaultValue: atPath(defaults, path) }),
      ...(settingsValue === undefined ? {} : { settingsValue }),
      source: settingsValue === undefined ? "default" : "settings", sourceClass: "ordinary-settings", sensitivity: "ordinary",
      editable: true, validity: effectiveValue === undefined ? "unset" : "valid",
      activationScope: key.startsWith("daemon.") ? "next-idle" : "new-runs",
      ...(control.input === "number" ? { minimum: control.minimum } : {}),
      ...(key.startsWith("display.") ? { unit: "px" } : {}),
    };
  };
  const leaves = ordinary.flatMap(row => row.key.startsWith("annualDates.")
    ? row.key.endsWith(".jobEndDate") ? [leaf(row.key, row.key.replaceAll("*", currentFiscalYearKey))] : []
    : [leaf(row.key)]);
  const protectedRows = ProtectedSettingsNameSchema.options.map(name => ({ name, label: settingsLabel(name), activationScope: "next-use",
    purpose: `Used at the next ${name.startsWith("ucpath") ? "login" : "use"}.` }));
  let protectedSettings: unknown;
  try {
    const read = deps.protectedSettings.read();
    protectedSettings = { state: "available", rows: protectedRows,
      protectedSchemaHash: read.protectedSchemaHash, readback: read.readback, entries: read.record.entries };
  } catch {
    protectedSettings = { state: "unknown", rows: protectedRows, reason: "credential-store-unavailable" };
  }
  const deployment = Object.fromEntries(SETTINGS_CATALOG.filter(row => row.sourceClass === "runtime-isolation").map(row => {
    const value = atPath(activeConfig, row.key);
    if (value === undefined) throw new Error("settings-editor-deployment-fact-missing");
    return [row.key, value];
  }));
  return EditableSettingsWireSchema.parse({
    revision: record.revision, settingsSchemaHash: record.settingsSchemaHash, settingsFingerprint: record.settingsFingerprint,
    activeConfigFingerprint: active.configFingerprint, runtimeStatus,
    sections: EditableSettingsSectionIdSchema.options.map(id => ({ id, label: SECTION_LABELS[id], description: "Ordinary settings · SQLite", leaves: leaves.filter(value => settingsSectionFor(value.path) === id) })),
    currentFiscalYear,
    protectedSettings, host: hostConfigFacts(deps.environment), deployment,
  });
}
