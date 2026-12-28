import { z } from "zod";
import { PreflightCheckWireSchema } from "../../../models/dashboard/bootstrap.js";
import type {
EditableSettingsWire
} from "../../../models/dashboard/settings-editor.js";
import {
SETTINGS_WORKFLOW_CAPABILITIES_SECTION_ID
} from "../../../models/dashboard/settings.js";

export type PreflightCheckWire = z.infer<typeof PreflightCheckWireSchema>;

export type SettingsNavIcon =
  | "general"
  | "display"
  | "credentials"
  | "performance"
  | "paths"
  | "storage"
  | "preflight"
  | "routes"
  | "capabilities"
  | "keyboard"
  | "unrendered"
  | "spreadsheets"
  | "records"
  | "explorer"
  | "activity";

const SERVED_NAV_ICON: Readonly<Record<string, SettingsNavIcon>> = Object.freeze({
  general: "general",
  performance: "performance",
  paths: "paths",
  routes: "routes",
  credentials: "general",
  storage: "storage",
  [SETTINGS_WORKFLOW_CAPABILITIES_SECTION_ID]: "capabilities",
});

const EDITOR_SECTIONS = new Set(["general", "display", "performance", "paths", "routes", "annual-dates", "providers"]);
const FOLDED_EDITOR_SECTIONS = new Set(["display", "annual-dates"]);
const SETTINGS_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  display: "general",
  subscription: "general",
  "annual-dates": "general",
  "runtime-isolation": "general",
  paths: "general",
  routes: "general",
  providers: "general",
  "provider-env": "general",
  "protected-store": "account",
  credentials: "account",
  storage: "general",
  preflight: "general",
  [SETTINGS_WORKFLOW_CAPABILITIES_SECTION_ID]: "general",
});

const servedEntry = (id: string, label: string): SettingsNavEntry => ({
  id,
  label,
  icon: SERVED_NAV_ICON[id] ?? "unrendered",
  source: "served",
});

const clientEntry = (id: string, label: string, icon: SettingsNavIcon): SettingsNavEntry => ({
  id,
  label,
  icon,
  source: "client",
});

export interface SettingsNavEntry {
  readonly id: string;
  readonly label: string;
  readonly icon: SettingsNavIcon;
  readonly source: "served" | "client";
}

export interface SettingsNavGroup {
  readonly id: "workspace" | "advanced" | "data" | "status" | "help";
  readonly heading: string;
  readonly entries: readonly SettingsNavEntry[];
}

export const SETTINGS_KEYBOARD_SECTION_ID = "keyboard";

export const SETTINGS_UI_CATALOG_SECTION_ID = "ui-catalog";
export const SETTINGS_DATA_SECTION_IDS: ReadonlySet<string> = new Set(["records", "explorer", "activity"]);

export const SETTINGS_GEAR_ID = "settings-gear";

export const DASHBOARD_MAIN_REGION_ID = "dashboard-main-region";
export const DASHBOARD_LOGS_REGION_ID = "dashboard-logs-region";

export function buildSettingsNav(
  editor?: EditableSettingsWire,
): readonly SettingsNavGroup[] {
  const groups: SettingsNavGroup[] = [];
  groups.push({ id: "workspace", heading: "Workspace", entries: [
    clientEntry("general", "General", "general"),
    clientEntry("account", "Account", "credentials"),
  ] });
  const advanced = editor?.sections.filter(section => !EDITOR_SECTIONS.has(section.id) && !FOLDED_EDITOR_SECTIONS.has(section.id))
    .map(section => servedEntry(section.id, section.label)) ?? [];
  if (advanced.length > 0) groups.push({ id: "advanced", heading: "Advanced", entries: advanced });
  groups.push({ id: "data", heading: "Data", entries: [
    clientEntry("spreadsheets", "Spreadsheets", "spreadsheets"),
    clientEntry("records", "Records", "records"),
    clientEntry("explorer", "Explorer", "explorer"),
    clientEntry("activity", "Analytics", "activity"),
  ] });
  groups.push({
    id: "help",
    heading: "Help",
    entries: [
      { id: SETTINGS_KEYBOARD_SECTION_ID, label: "Keyboard", icon: "keyboard", source: "client" },
    ],
  });
  return groups;
}

export type SettingsSectionResolution =
  | { readonly state: "open"; readonly entry: SettingsNavEntry }
  | { readonly state: "unknown"; readonly requested: string }
  | { readonly state: "empty" };

export function resolveSettingsSection(
  groups: readonly SettingsNavGroup[],
  requested: string,
): SettingsSectionResolution {
  const entries = groups.flatMap((group) => group.entries);
  if (requested === "performance") return { state: "open", entry: clientEntry("performance", "Performance", "performance") };
  const first = entries[0];
  if (requested.length === 0) {
    return first === undefined ? { state: "empty" } : { state: "open", entry: first };
  }
  const found = entries.find((entry) => entry.id === requested) ?? entries.find((entry) => entry.id === SETTINGS_ALIASES[requested]);
  return found === undefined ? { state: "unknown", requested } : { state: "open", entry: found };
}

export function settingsDestination(groups: readonly SettingsNavGroup[], section: string) {
  const requested = resolveSettingsSection(groups, section);
  const resolution = requested.state === "unknown" ? resolveSettingsSection(groups, "") : requested;
  const activeId = resolution.state === "open" ? resolution.entry.id : undefined;
  return { resolution, activeId };
}

export { useEditableSettings } from "./editor/settings-editor-model.js";
export type { EditableSettingsState,SettingsSaveState } from "./editor/settings-editor-model.js";
export { SYSTEM_HOST_PRESENTATION } from "./general/settings-hosts-model.js";
export type { SystemHostPresentation } from "./general/settings-hosts-model.js";
export { storageNeedsAttention } from "./storage/storage-settings-model.js";
export type { StorageHealthSummary } from "./storage/storage-settings-model.js";

export const CREDENTIALS_UNKNOWN = "Credentials unavailable, reopen Settings";
export const CREDENTIALS_UNAVAILABLE = "Could not load credentials";
