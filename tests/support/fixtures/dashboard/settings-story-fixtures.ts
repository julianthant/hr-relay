import { createDashboardClient, createRowStore, type DashboardClient, type RowStoreWriter } from "../../../../src/dashboard/client/index.js";
import { mergeSettingsPatch, derivePersistedSettingsFingerprint, type SettingsPatch } from "../../../../src/models/config/settings.js";
import { PROTECTED_SETTINGS_SCHEMA_HASH, ProtectedSettingsNameSchema, type ProtectedSettingsName } from "../../../../src/models/config/protected-settings.js";
import { EditableSettingsWireSchema, LaunchSettingsWireSchema, type EditableSettingsWire } from "../../../../src/models/dashboard/settings-editor.js";
import { SettingsCommandRequestSchema, ProtectedSettingsCommandRequestSchema } from "../../../../src/rules/commands/commands.js";
import baseDocument from "./settings-story-document.json" with { type: "json" };

const BASE = EditableSettingsWireSchema.parse(baseDocument);
type Overrides = Parameters<typeof mergeSettingsPatch>[0];

const BASE_URL = "http://relay.story.test";
const UPDATED_AT = "2026-09-13T12:00:00.000Z";
const CREDENTIAL_IDS: Readonly<Record<ProtectedSettingsName, string>> = {
  ucpathUserId: "a1111111-1111-4111-8111-111111111111",
  ucpathPassword: "a2222222-2222-4222-8222-222222222222",
  sharepointOnboardingRosterUrl: "a3333333-3333-4333-8333-333333333333",
};

export type SettingsRead = "answer" | "never" | "fail" | "fail-once" | "hold-later";
export type SettingsSave = "applied" | "restart" | "replayed" | "conflict" | "rejected" | "lost" | "lost-credential" | "credential-read-failed" | "never";
export type SettingsCredentials = "saved" | "username-only" | "empty" | "unavailable";

export interface SettingsStoryServerOptions {
  readonly animations?: boolean;
  readonly read?: SettingsRead;
  readonly save?: SettingsSave;
  readonly runtime?: "current" | "restart-required";
  readonly credentials?: SettingsCredentials;
}

export interface SettingsStoryServer {
  readonly fetchImpl: (url: string, init?: RequestInit) => Promise<Response>;
  readonly client: DashboardClient;
  readonly commands: readonly unknown[];
  readonly rows: RowStoreWriter;
}

const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const never = (): Promise<Response> => new Promise<Response>(() => undefined);

function settingsState(options: SettingsStoryServerOptions) {
  const { read = "answer", save = "applied", credentials = "saved" } = options;
  const settings: Overrides = {};
  return {
    read, save, credentials, settings, saved: new Map<string, unknown>(),
    revision: 2, restart: options.runtime === "restart-required", credentialRevision: 2,
    stored: new Map<ProtectedSettingsName, string>(credentials === "saved" ? [["ucpathUserId", "jordan.lee"], ["ucpathPassword", "story-password"]]
      : credentials === "username-only" ? [["ucpathUserId", "jordan.lee"]] : []),
    credentialIds: { ...CREDENTIAL_IDS }, verificationReads: 0, restored: false,
    reads: 0, answered: false, commands: new Array<unknown>(), rows: createRowStore(),
  };
}

type SettingsState = ReturnType<typeof settingsState>;

function documentOf(state: SettingsState): EditableSettingsWire {
  const { credentials, credentialRevision, stored, settings, saved, revision, restart } = state;
  const entry = (name: ProtectedSettingsName) => ({ valueId: state.credentialIds[name], updatedAt: UPDATED_AT });
  const protectedSettings = credentials === "unavailable" || state.save === "lost-credential" && state.commands.length > 0
    ? { state: "unknown" as const, rows: BASE.protectedSettings.rows, reason: "credential-store-unavailable" as const }
    : { state: "available" as const, rows: BASE.protectedSettings.rows, protectedSchemaHash: PROTECTED_SETTINGS_SCHEMA_HASH,
      readback: { revision: credentialRevision, entries: Object.fromEntries((Object.keys(CREDENTIAL_IDS) as ProtectedSettingsName[]).map(name =>
        [name, stored.has(name) ? { present: true, ...entry(name) } : { present: false }])) },
      entries: Object.fromEntries([...stored].map(([name, value]) => [name, { ...entry(name), value }])) };
  const settingsFingerprint = derivePersistedSettingsFingerprint(settings);
  const identity = { settingsRevision: revision, settingsSchemaHash: BASE.settingsSchemaHash, settingsFingerprint, configFingerprint: BASE.activeConfigFingerprint };
  const sections = BASE.sections.map(section => ({ ...section, leaves: section.leaves.map(leaf => {
    if (!saved.has(leaf.path)) return leaf;
    const value = saved.get(leaf.path);
    return { ...leaf, source: "settings", settingsValue: value, activeValue: value, effectiveValue: value };
  }) }));
  return EditableSettingsWireSchema.parse({ ...BASE, revision, settingsFingerprint, sections, protectedSettings,
    runtimeStatus: restart ? { state: "restart-required", active: { ...identity, settingsRevision: 2, settingsFingerprint: BASE.settingsFingerprint }, persisted: identity } : { state: "current", identity } });
}

function record(state: SettingsState, patch: SettingsPatch) {
  const { saved } = state;
  state.settings = mergeSettingsPatch(state.settings, patch);
  for (const [path, operation] of Object.entries(patch)) { if ("set" in operation) saved.set(path, operation.set); else saved.delete(path); }
}

function readSettings(state: SettingsState) {
  const { read } = state;
  state.reads += 1;
  if (state.save === "credential-read-failed" && state.commands.length > 0) {
    state.verificationReads++;
    if (!state.restored) throw new TypeError("Failed to fetch");
  }
  if (read === "never" || state.save === "lost" && state.commands.length > 0) return never();
  if (read === "fail" || (read === "fail-once" && state.reads === 1)) return json({ code: "SETTINGS_READ_UNAVAILABLE" }, 500);
  if (read === "hold-later" && state.answered) return new Promise<Response>(answer => { Reflect.set(globalThis, "releaseSettingsRead", () => { answer(json(documentOf(state))); }); });
  state.answered = true;
  return json(documentOf(state));
}

function saveSettings(state: SettingsState, payload: string) {
  const { save, commands, rows } = state;
  const body: unknown = JSON.parse(payload);
  commands.push(body);
  if (save === "never") return never();
  if (save === "lost" || save === "lost-credential") throw new TypeError("Failed to fetch");
  const ordinary = SettingsCommandRequestSchema.safeParse(body);
  const protectedRequest = ProtectedSettingsCommandRequestSchema.safeParse(body);
  const commandId = ordinary.success ? ordinary.data.commandId : protectedRequest.success ? protectedRequest.data.commandId : undefined;
  if (commandId === undefined) return json({ code: "COMMAND_INVALID" }, 422);
  if (save === "conflict") return json({ state: "conflict", commandId, currentVersion: state.revision + 1, message: "Settings changed elsewhere." }, 409);
  if (save === "rejected") return json({ state: "rejected", commandId, code: "not-editable", message: "This setting cannot be changed." }, 422);
  if (ordinary.success) {
    record(state, ordinary.data.payload.patch);
    state.revision += 1;
    const { revision } = state;
    state.restart = state.restart || save === "restart";
    rows.apply([{ model: "settings", key: "editable", value: { state: "available", value: documentOf(state) } }]);
    return json({ state: save === "replayed" ? "already-applied" : "applied", commandId, affectedTargets: [{ family: "settings", revision }],
      restartRequired: state.restart, settingsRevision: revision, settingsFingerprint: derivePersistedSettingsFingerprint(state.settings) });
  }
  if (protectedRequest.success) return saveCredentials(state, protectedRequest.data.payload.entries, commandId);
  return json({ code: "NOT_SERVED" }, 404);
}

function saveCredentials(state: SettingsState, entries: ReturnType<typeof ProtectedSettingsCommandRequestSchema.parse>["payload"]["entries"], commandId: string) {
  const { stored } = state;
  for (const [name, operation] of Object.entries(entries) as [ProtectedSettingsName, { set: unknown } | { clear: true }][]) {
    if ("clear" in operation) stored.delete(name);
    else {
      stored.set(name, String(operation.set));
      if (state.save === "credential-read-failed") state.credentialIds[name] = crypto.randomUUID();
    }
  }
  if (state.save === "credential-read-failed") {
    Reflect.set(globalThis, "restoreCredentials", () => { state.restored = true; });
    Reflect.set(globalThis, "credentialSaveCounts", () => ({ writes: state.commands.length, reads: state.verificationReads }));
  }
  state.credentialRevision += 1;
  const { credentialRevision } = state;
  return json({ state: "applied", commandId, affectedTargets: [{ family: "protected-settings", revision: credentialRevision }], restartRequired: false,
    revision: credentialRevision, entries: Object.fromEntries((Object.keys(CREDENTIAL_IDS) as ProtectedSettingsName[]).map(name =>
      [name, stored.has(name) ? { present: true, valueId: state.credentialIds[name], updatedAt: UPDATED_AT } : { present: false }])) });
}

export function launchSettingsFixture({ runtimeStatus, protectedSettings }: EditableSettingsWire) {
  return LaunchSettingsWireSchema.parse({
    runtimeStatus,
    protectedSettings: runtimeStatus.state !== "current" || protectedSettings.state !== "available" ? { state: "unknown" } : {
      state: "available", entries: ProtectedSettingsNameSchema.options.map(name => ({ name, present: protectedSettings.readback.entries[name].present })),
    },
  });
}

export function settingsStoryServer(options: SettingsStoryServerOptions = {}): SettingsStoryServer {
  const state = settingsState(options);
  if (options.animations !== undefined) record(state, { "preferences.animations": { set: options.animations } });
  const { read, rows, commands } = state;
  const fetchImpl = async (url: string, init?: RequestInit): Promise<Response> => {
    const { pathname, searchParams } = new URL(url);
    if (pathname === "/api/v1/settings/editable" && searchParams.get("view") === "launch") return json(launchSettingsFixture(documentOf(state)));
    if (pathname === "/api/v1/settings/editable") return readSettings(state);
    if (pathname === "/api/v1/commands" && typeof init?.body === "string") return saveSettings(state, init.body);
    return json({ code: "NOT_SERVED" }, 404);
  };
  if (read === "answer" || read === "hold-later") rows.apply([{ model: "settings", key: "editable", value: { state: "available", value: documentOf(state) } }]);
  return { fetchImpl, client: createDashboardClient({ baseUrl: BASE_URL, fetchImpl }), commands, rows };
}
