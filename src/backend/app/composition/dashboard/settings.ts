import { z } from "zod";
import { defineLaneRead, type DashboardReadLanes } from "../../../storage/sqlite/dashboard-read-host.js";
import { createSettingsApplicationExecutor } from "../../../runs/commands/settings-service.js";
import type { SettingsApplicationExecutor } from "../../../runs/commands/settings-command.js";
import { selectActiveRunSettings } from "../../../runs/settings/run-settings.js";
import { activeSettingsRuntimeIdentity, createProtectedSettingsRuntimeReader, createSettingsRuntimeReader, readSettings, settingsRuntimeStatusOf } from "../../../runtime/settings/settings-runtime.js";
import { credentialPresenceUnreadable, type createCredentialStore } from "../../../storage/configuration/credential-store.js";
import type { AuthorityDatabase } from "../../../storage/sqlite/authority-database.js";
import { createNativePathPicker } from "../../../transports/http/native-path-picker.js";
import type { SettingsRouteDeps } from "../../../transports/http/routes/settings-types.js";
import { resolveConfigWithProvenance, ResolvedConfigSchema } from "../../config/resolve.js";
import { buildLaunchSettings, buildSettingsEditor, type ProtectedSettingsEditorFacts, type SettingsEditorQueryDeps } from "../../../runs/queries/settings-editor.js";
import { SettingsFileRecordSchema, SettingsRuntimeIdentitySchema } from "../../../../models/config/settings.js";
import { StoredConfigSchema } from "../../../../models/config/snapshot.js";
import { PersonPreferencesSchema } from "../../../../models/config/person-preferences.js";
import { HostConfigFactsSchema } from "../../../../models/config/host-display.js";
import type { EditableSettingsWire } from "../../../../models/dashboard/settings-editor.js";
import { canonicalJsonStringify } from "../../../../rules/validation/canonical-json.js";

const SETTINGS_TABLES = ["settings", "settings_snapshots", "commands", "command_audits"] as const;
const fileRecord = SettingsFileRecordSchema.shape;
const StoredSettingsRecordSchema = z.strictObject({ revision: fileRecord.revision, settingsSchemaHash: fileRecord.settingsSchemaHash,
  settingsFingerprint: fileRecord.settingsFingerprint, settings: fileRecord.settings });
const SettingsStorePartSchema = z.strictObject({ record: StoredSettingsRecordSchema, active: SettingsRuntimeIdentitySchema,
  activeConfig: StoredConfigSchema, activePreferences: PersonPreferencesSchema,
  resolutions: z.strictObject({ record: ResolvedConfigSchema, defaults: ResolvedConfigSchema }) });

const settingsStorePartRead = defineLaneRead(import.meta.url, "settings-store-part", {
  lane: "navigation", priority: "interactive", tables: SETTINGS_TABLES,
  args: z.strictObject({ hostFacts: HostConfigFactsSchema, runtimeStoragePair: z.strictObject({ stateRoot: z.string(), artifactRoot: z.string() }).optional() }),
  run({ native: { authority } }, { hostFacts, runtimeStoragePair }) {
    const active = activeSettingsRuntimeIdentity(authority);
    authority.runtimeConfig.requireActive({ settingsRevision: active.settingsRevision, settingsFingerprint: active.settingsFingerprint,
      configFingerprint: active.configFingerprint });
    const selected = selectActiveRunSettings(authority);
    const record = readSettings(authority);
    const resolve = (settings: unknown) => resolveConfigWithProvenance(settings, hostFacts, undefined, runtimeStoragePair);
    return SettingsStorePartSchema.parse({ record, active, activeConfig: selected.config, activePreferences: selected.preferences,
      resolutions: { record: resolve(record.settings), defaults: resolve({}) } });
  },
});

async function readProtectedFacts(read: () => ProtectedSettingsEditorFacts | Promise<ProtectedSettingsEditorFacts>):
  Promise<Readonly<{ state: "read"; facts: ProtectedSettingsEditorFacts }> | Readonly<{ state: "unreadable"; error: unknown }>> {
  try { return { state: "read", facts: await read() }; }
  catch (error) { return { state: "unreadable", error }; }
}

export function composeProfileSettings(input: Parameters<typeof createSettingsRuntimeReader>[0] & {
  readonly database: Pick<AuthorityDatabase, "withAuthorityReadSnapshot" | "authority">;
}) {
  const reader = createSettingsRuntimeReader(input);
  return Object.freeze({ read: () => input.database.withAuthorityReadSnapshot(() => reader.read(input.database.authority)) });
}

type SettingsInput = Parameters<typeof createSettingsRuntimeReader>[0] & {
  database: Pick<AuthorityDatabase, "withAuthorityReadSnapshot" | "authority">;
  environment: Readonly<Record<string, string | undefined>>; credentials: ReturnType<typeof createCredentialStore>;
  readProtectedPresence?: SettingsEditorQueryDeps["readProtectedPresence"];
  readProtectedSettings?: () => Promise<ProtectedSettingsEditorFacts>;
  assertCurrent?: () => void;
  resolveSettings?: Parameters<typeof createSettingsApplicationExecutor>[0];
  readLanes?: Pick<DashboardReadLanes, "read">;
  assertBrowserRoot?: (path: string) => void;
  withReadProof?: <T>(read: () => T) => Promise<T>;
  buildEditor?: typeof buildSettingsEditor;
  every?: (ms: number, task: () => void) => () => void;
};

function settingsSubscriptions(input: SettingsInput) {
  const { clock } = input;
  const listeners = new Set<() => void>();
  const notify = () => { for (const listener of [...listeners]) listener(); };
  const every = input.every ?? ((ms, task) => { const timer = setInterval(task, ms); timer.unref(); return () => { clearInterval(timer); }; });
  let stopRollover: (() => void) | undefined;
  const onChange = (listener: () => void) => {
    listeners.add(listener);
    if (stopRollover === undefined) {
      let watched = clock.fiscalYear();
      stopRollover = every(60_000, () => { const fiscalYear = clock.fiscalYear(); if (fiscalYear !== watched) { watched = fiscalYear; notify(); } });
    }
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) { stopRollover?.(); stopRollover = undefined; }
    };
  };
  return { onChange, notify };
}

function editorRead(input: SettingsInput, routes: SettingsRouteDeps, lanes: NonNullable<SettingsInput["readLanes"]>) {
  const { clock, hostFacts } = input;
  let last: { key: string; browserRoots: readonly string[]; document: EditableSettingsWire } | undefined;
  const readProtected = input.readProtectedSettings ?? (() => routes.settingsEditor.protectedSettings.read());
  const withReadProof = input.withReadProof ?? (<T>(read: () => T) => Promise.resolve().then(read));
  const assertBrowserRoots = (roots: readonly string[]) => { for (const root of roots) input.assertBrowserRoot?.(root); };
  const readStorePart = async () => {
    await withReadProof(() => input.assertCurrent?.());
    const { body } = await lanes.read(settingsStorePartRead, { hostFacts, ...(input.runtimeStoragePair === undefined ? {} : { runtimeStoragePair: input.runtimeStoragePair }) });
    return body;
  };
  const projectStorePart = (body: string) => {
    const { record, active, activeConfig, activePreferences, resolutions } = SettingsStorePartSchema.parse(JSON.parse(body));
    const browserRoots = [resolutions.record.config.paths.browserProfileRoot, resolutions.defaults.config.paths.browserProfileRoot];
    assertBrowserRoots(browserRoots);
    return { browserRoots, deps: { ...routes.settingsEditor, resolutions,
      settings: { read: () => ({ record, runtimeStatus: settingsRuntimeStatusOf(record, active, resolutions.record.fingerprint), activeConfig, activePreferences }) },
    } };
  };
  const editable = async (): Promise<EditableSettingsWire> => {
    const body = await readStorePart();
    await withReadProof(() => input.assertCurrent?.());
    const protectedFacts = await readProtectedFacts(readProtected);
    return withReadProof(() => {
      input.assertCurrent?.();
      const key = canonicalJsonStringify({ body, protectedFacts: protectedFacts.state === "read" ? protectedFacts.facts : null, fiscalYear: clock.fiscalYear() });
      if (last?.key === key) {
        assertBrowserRoots(last.browserRoots);
        return last.document;
      }
      const { browserRoots, deps } = projectStorePart(body);
      const document = (input.buildEditor ?? buildSettingsEditor)({ ...deps, protectedSettings: { read: () => {
        if (protectedFacts.state === "unreadable") throw protectedFacts.error;
        return protectedFacts.facts;
      } } });
      last = { key, browserRoots, document };
      return document;
    });
  };
  const launchSettings = async () => {
    const body = await readStorePart();
    return withReadProof(() => {
      input.assertCurrent?.();
      return buildLaunchSettings(projectStorePart(body).deps);
    });
  };
  return { editable, launchSettings };
}

function currentPresence(input: SettingsInput): Pick<SettingsEditorQueryDeps, "readProtectedPresence"> {
  const { readProtectedPresence } = input;
  if (readProtectedPresence === undefined) return {};
  return { readProtectedPresence: () => {
    input.assertCurrent?.();
    try {
      const presence = readProtectedPresence();
      input.assertCurrent?.();
      return presence;
    } catch (error) {
      if (credentialPresenceUnreadable(error)) input.assertCurrent?.();
      throw error;
    }
  } };
}

export function composeSettings(input: SettingsInput) {
  const { database, clock, hostFacts } = input;
  const reader = createSettingsRuntimeReader(input);
  const resolveSettings = input.resolveSettings ?? (settings => resolveConfigWithProvenance(settings, hostFacts, clock, input.runtimeStoragePair));
  const { onChange, notify } = settingsSubscriptions(input);
  const applications = createSettingsApplicationExecutor(resolveSettings, input.credentials);
  const executor = Object.freeze<SettingsApplicationExecutor>({ ...applications, commitPrivate: command => {
    const refusal = applications.commitPrivate(command);
    if (refusal === undefined) queueMicrotask(notify);
    return refusal;
  } });
  const read = <T>(project: (repositories: AuthorityDatabase["authority"]) => T) => database.withAuthorityReadSnapshot(() => {
    input.assertCurrent?.();
    const result = project(database.authority);
    input.assertCurrent?.();
    return result;
  });
  const routes: SettingsRouteDeps = {
    nativePathPicker: createNativePathPicker(),
    settingsEditor: {
      settings: { read: () => read(repositories => {
        const snapshot = reader.read(repositories);
        const active = selectActiveRunSettings(repositories);
        return { ...snapshot, activeConfig: active.config, activePreferences: active.preferences };
      }) },
      protectedSettings: createProtectedSettingsRuntimeReader({ read: () => { input.assertCurrent?.(); const result = input.credentials.read(); input.assertCurrent?.(); return result; } }), environment: input.environment, clock,
      resolve: resolveSettings,
      ...currentPresence(input),
    },
  };
  const lanes = input.readLanes;
  if (lanes === undefined) {
    const editable = () => buildSettingsEditor(routes.settingsEditor);
    return { routes, editable, onChange, executor };
  }
  const settingsLane = editorRead(input, routes, lanes);
  return { routes: { ...routes, settingsLane }, editable: settingsLane.editable, onChange, executor };
}
