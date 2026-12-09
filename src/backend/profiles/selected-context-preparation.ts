import { join } from "node:path";
import type { CredentialStore } from "../../models/config/credential-store.js";
import type { DebugEvent } from "../../models/events/timeline.js";
import type { Clock } from "../../rules/time/clock.js";
import type { createSettingsRuntimeReader } from "../runtime/settings/settings-runtime.js";
import type { RuntimeAdmission } from "../storage/admission/admission.js";
import { RuntimeCustodyUncertainError } from "../storage/maintenance/startup-person-stores.js";
import { AuthorityDatabase } from "../storage/sqlite/authority-database.js";
import type { SlowOperationHook } from "../storage/sqlite/authority-repositories.js";

export type SlowOperationEvents = Readonly<{
  hook: SlowOperationHook;
  attach: (debugEvents: { emit(input: Omit<DebugEvent, "build" | "pid" | "pinned">): unknown }) => void;
}>;

export interface ProfileStorageDependencies {
  readonly assertProfileBrowserRoot: (admission: RuntimeAdmission, path: string) => void;
  readonly composeProfileSettings: (input: Parameters<typeof createSettingsRuntimeReader>[0] & {
    readonly database: Pick<AuthorityDatabase, "withAuthorityReadSnapshot" | "authority">;
  }) => { read(): ReturnType<ReturnType<typeof createSettingsRuntimeReader>["read"]> };
  readonly createSlowOperationEvents: (category: "http", clock: Clock) => SlowOperationEvents;
  readonly attachStorageSlowOperations: (events: SlowOperationEvents, database: AuthorityDatabase, clock: Clock, stateRoot: string) => void;
}

export type OpenedSelectedAuthority = Readonly<{ database: AuthorityDatabase; slowOperations: SlowOperationEvents }>;
type ContextOpening<Context> = { context?: Context; contextOpening?: Promise<Context> };
type SelectedAuthorityOpen = Readonly<{
  admission: RuntimeAdmission;
  credentials: CredentialStore;
  clock: Clock;
  createSlowOperationEvents: ProfileStorageDependencies["createSlowOperationEvents"];
}>;

export function selectedAuthorityOptions(stateRoot: string) {
  return { path: join(stateRoot, "state.db"), busyTimeoutMs: 5000, migrationOwner: "selected-profile-runtime" } as const;
}

export async function openSelectedAuthority({ admission, credentials, clock, createSlowOperationEvents }: SelectedAuthorityOpen): Promise<OpenedSelectedAuthority> {
  const slowOperations = createSlowOperationEvents("http", clock);
  const database = await AuthorityDatabase.openObserved(admission, selectedAuthorityOptions(admission.stateRoot),
    clock, undefined, undefined, undefined, credentials, slowOperations.hook);
  return { database, slowOperations };
}

async function composeOpened<Context>(open: () => Promise<OpenedSelectedAuthority>, compose: (opened: OpenedSelectedAuthority) => Context): Promise<Context> {
  const opened = await open();
  try { return compose(opened); }
  catch (error) {
    try { opened.database.close(); }
    catch (closeError) { throw new RuntimeCustodyUncertainError([error, closeError]); }
    throw error;
  }
}

export function prepareSelectedContext<Context>(entry: ContextOpening<Context>, open: () => Promise<OpenedSelectedAuthority>,
  compose: (opened: OpenedSelectedAuthority) => Context): Promise<Context> {
  if (entry.context !== undefined) return Promise.resolve(entry.context);
  const opening = entry.contextOpening ?? composeOpened(open, compose).finally(() => { entry.contextOpening = undefined; });
  entry.contextOpening = opening;
  return opening;
}
