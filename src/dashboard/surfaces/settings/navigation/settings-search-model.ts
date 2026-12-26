import { PROFILE_WORKFLOW_FACTS, UNIVERSITY_CREDENTIAL_LABELS } from "../editor/ui-settings-records-labels.js";
import type { EditableSettingsWire } from "../../../../models/dashboard/settings-editor.js";
import { resolveSettingsSection, type SettingsNavEntry, type SettingsNavGroup } from "../settings-model.js";
import { GENERAL_RUN_PATHS } from "../general/general-groups-model.js";
import { settingNote, settingTitle } from "../settings-presentation.js";
import { DUO_SECURITY_TARGET } from "../preflight/preflight-remedy-model.js";

export interface SettingsSearchResult {
  readonly id: string;
  readonly entry: SettingsNavEntry;
  readonly label: string;
  readonly context: string;
  readonly target?: string;
  readonly terms: string;
}

type IndexEntry = Readonly<{ description?: string; context?: string }>;

function hiddenLeaf(sectionId: string, path: string): boolean {
  if (path === "features.debugScreenshots" || path === "features.duoWebAuthn" || path === "actor.label" || path.startsWith("display.")) return true;
  if (path.startsWith("preferences.") && !GENERAL_RUN_PATHS.has(path)) return true;
  return sectionId === "providers" || sectionId === "routes" || sectionId === "paths" && path !== "paths.downloadsDir";
}

function indexer(groups: readonly SettingsNavGroup[], results: SettingsSearchResult[]) {
  return (section: string, label: string, target: string | undefined, { description = "", context }: IndexEntry = {}) => {
    const resolution = resolveSettingsSection(groups, section);
    if (resolution.state !== "open") return;
    const entry = resolution.entry;
    results.push({ id: `${entry.id}:${target ?? "page"}`, entry, label, target,
      context: context ?? entry.label, terms: `${label} ${entry.label} ${description} ${context ?? ""}`.toLocaleLowerCase() });
  };
}

export function settingsSearchIndex(groups: readonly SettingsNavGroup[], document?: EditableSettingsWire): readonly SettingsSearchResult[] {
  const results: SettingsSearchResult[] = [];
  const add = indexer(groups, results);
  for (const group of groups) for (const entry of group.entries) add(entry.id, entry.label, undefined, { description: group.heading, context: group.heading });
  add("performance", "Performance", undefined, { description: "Advanced" });
  add("general", "Animations", "appearance.animations", { description: "Appearance subtle motion reduced motion" });
  add("general", "Theme", "appearance.theme", { description: "Appearance dashboard color light dark" });
  add("general", "ChatGPT account", "chatgpt.account", { description: "OpenAI sign in login subscription plan OCR manage usage" });
  add("general", "Full access", "assistant.fullAccess", { description: "Permissions assistant approval confirm actions" });
  const context = "University access";
  add("account", "Duo security key", DUO_SECURITY_TARGET, { description: "Set up Fast Duo connections", context });
  if (document === undefined) return results;
  for (const fact of PROFILE_WORKFLOW_FACTS) add("credentials", fact.label, fact.target, { description: "Signed-in profile read-only workflow configuration" });
  for (const section of document.sections) for (const leaf of section.leaves) {
    if (!hiddenLeaf(section.id, leaf.path)) add(section.id === "paths" ? "general" : section.id, settingTitle(leaf), leaf.path, { description: settingNote(leaf) });
  }
  for (const row of document.protectedSettings.rows) {
    if (row.name === "sharepointOnboardingRosterUrl") continue;
    const label = UNIVERSITY_CREDENTIAL_LABELS[row.name];
    add("credentials", label ?? row.label, `protected.${row.name}`, { description: label ? `UCPath connections ${row.purpose}` : row.purpose, context });
  }
  return results;
}

export function searchSettings(index: readonly SettingsSearchResult[], query: string): readonly SettingsSearchResult[] {
  const term = query.trim().toLocaleLowerCase();
  if (!term) return [];
  const words = term.split(/\s+/u);
  const exact: SettingsSearchResult[] = [];
  const prefix: SettingsSearchResult[] = [];
  const other: SettingsSearchResult[] = [];
  for (const result of index) {
    if (!words.every(word => result.terms.includes(word))) continue;
    const label = result.label.toLocaleLowerCase();
    if (label === term) exact.push(result);
    else if (label.startsWith(term)) prefix.push(result);
    else other.push(result);
  }
  return exact.concat(prefix, other);
}
