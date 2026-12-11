import { ApplicationLifecycleSchema } from "../../../../models/dashboard/application-lifecycle.js";
import { ASSISTANT_DEFAULT_EFFORT, ASSISTANT_DEFAULT_MODEL, AssistantHistoryWireSchema, AssistantM1RespondEnvelopeSchema, AssistantModelPreferenceViewSchema } from "../../../../models/dashboard/assistant.js";
import { ChatGptAccountStatusSchema } from "../../../../models/dashboard/chatgpt-account.js";
import { hostConfigFacts } from "../../../../models/config/host-display.js";
import { workerBootstrapEnvironment } from "../../../../models/config/secrets.js";
import { settingsRuntimeIdentity } from "../../../../models/config/settings.js";
import { ProfileDuoKeysReadSchema } from "../../../../models/profiles/public-profile.js";
import type { Clock } from "../../../../rules/time/clock.js";
import type { Fingerprint } from "../../../../rules/identity/ids.js";
import type { RunDetailQueryDeps } from "../../../runs/queries/run-detail-types.js";
import { createProtectedSettingsRuntimeReader, readSettings, settingsRuntimeStatusOf } from "../../../runtime/settings/settings-runtime.js";
import { resolveConfigWithProvenance } from "../../config/resolve.js";
import { createChatGptCredentialRepository } from "../../../storage/configuration/chatgpt-credential-repository.js";
import { createCredentialStore } from "../../../storage/configuration/credential-store.js";
import { createDuoCredentialStore } from "../../../storage/configuration/duo-credential-store.js";
import type { DashboardApp } from "../../../transports/http/routes/api.js";
import { registerAssistantRoutes } from "../../../transports/http/routes/assistant.js";
import { registerDataRoutes } from "../../../transports/http/routes/data.js";
import { registerExplorerRoutes } from "../../../transports/http/routes/explorer.js";
import { registerSettingsRoutes } from "../../../transports/http/routes/settings.js";
import { registerWorkbookRoutes } from "../../../transports/http/routes/workbooks.js";
import { WorkbookLibraryError } from "../../../workbooks/workbook-library-error.js";
import { createWorkbookLibraryService, type WorkbookLibraryRepository } from "../../../workbooks/workbook-library-service.js";
import { DESCRIPTORS } from "../../registries/workflow-registry.js";
import { composeDataQueries } from "./data.js";
import { composeExplorer } from "./explorer.js";
import type { PreviewStore } from "./preview-store.js";

const PREVIEW_LIFECYCLE = ApplicationLifecycleSchema.parse({ runtimeGeneration: 1, state: "ready", pause: "running", targets: [], update: "installer-unavailable" });
const SIGNED_OUT_CHATGPT = ChatGptAccountStatusSchema.parse({ account: { state: "signed-out" },
  connection: { state: "unchecked", checkedAt: null, failureCode: null }, usage: { state: "unavailable", reason: "signed-out" } });
const WORKBOOK_READS = new Set(["lastUsed", "read", "list", "listWithType", "creation", "types", "metadata", "journal",
  "hasQueuedOperation", "runOperations", "catalog", "libraryState", "runVersion", "libraryActionRecord"]);
const NO_REPLY = AssistantM1RespondEnvelopeSchema.parse({ kind: "result", result: { state: "no-reply", reason: "ASSISTANT_UNAVAILABLE", canRetry: false, turn: null } });

function readOnlyWorkbooks(repository: WorkbookLibraryRepository): WorkbookLibraryRepository {
  const refuse = (): never => { throw new WorkbookLibraryError("WORKBOOK_STORAGE_FAILED"); };
  return new Proxy(repository, { get(target, property, receiver): unknown {
    const value: unknown = Reflect.get(target, property, receiver);
    if (typeof property !== "string" || typeof value !== "function") return value;
    return WORKBOOK_READS.has(property) ? value.bind(target) : refuse;
  } });
}

function chatGptStatus(store: PreviewStore) {
  const record = createChatGptCredentialRepository({ admission: store.admission, stateRoot: store.admission.stateRoot }).read();
  if (record?.session == null || record.registration === null) return SIGNED_OUT_CHATGPT;
  throw new Error("preview-chatgpt-account-connected");
}

function previewAssistant(store: PreviewStore, clock: Clock) {
  const { database, profile } = store;
  if (profile.state !== "active") throw new Error("preview-section-reads-profile-inactive");
  const owner = { profileId: profile.profileId, epoch: profile.epoch };
  return {
    respond: () => Promise.resolve(NO_REPLY),
    modelPreference() {
      const record = database.withAuthorityReadSnapshot(() => database.authority.assistantModelPreference.get());
      return AssistantModelPreferenceViewSchema.parse({ ...owner, ...(record === undefined
        ? { revision: 0, preference: { slug: ASSISTANT_DEFAULT_MODEL, effort: ASSISTANT_DEFAULT_EFFORT } }
        : { revision: record.revision, preference: record.preference }) });
    },
    historyView() {
      const now = clock.now().toISOString();
      return database.withAuthorityReadSnapshot(() => AssistantHistoryWireSchema.parse({
        ...database.authority.assistantHistory.list(now), needsYou: database.authority.assistantProposals.needsYou(now),
      }));
    },
    async conversation(id: string) {
      const now = clock.now().toISOString();
      return database.withAuthorityReadSnapshot(() => {
        const view = database.authority.assistantHistory.conversation(id, now);
        if (view === undefined) return undefined;
        const turnQueue = database.authority.assistantHistory.queueView(id, now);
        return { ...view, sessions: [], ...(turnQueue === undefined ? {} : { turnQueue }) };
      });
    },
  };
}

function previewRerunValues(store: PreviewStore, queries: ReturnType<typeof composeDataQueries>, request: unknown) {
  const response = queries.rerunValues(request);
  if (response.state !== "available" || response.snapshot.source.browserMode !== undefined) return response;
  const headless = store.database.withAuthorityReadSnapshot(() => readSettings(store.database.authority).settings.browser?.headless !== false);
  const source = { ...response.snapshot.source, browserMode: headless ? "headless" as const : "headed" as const };
  return { ...response, snapshot: { ...response.snapshot, source } };
}

function settingsEditor(store: PreviewStore, clock: Clock) {
  const { database, admission } = store;
  const environment = workerBootstrapEnvironment();
  const hostFacts = hostConfigFacts(environment);
  const pair = { stateRoot: admission.stateRoot, artifactRoot: admission.artifactRoot };
  const resolve = (settings: Parameters<typeof resolveConfigWithProvenance>[0]) => resolveConfigWithProvenance(settings, hostFacts, clock, pair);
  const credentials = createCredentialStore({ admission, stateRoot: admission.stateRoot });
  return {
    settings: { read: () => database.withAuthorityReadSnapshot(() => {
      const record = readSettings(database.authority);
      const fingerprint = resolve(record.settings).fingerprint;
      return { record, runtimeStatus: settingsRuntimeStatusOf(record, settingsRuntimeIdentity(record, fingerprint), fingerprint) };
    }) },
    protectedSettings: createProtectedSettingsRuntimeReader(credentials), environment, clock, resolve,
  };
}

export function mountPreviewSectionReads(app: DashboardApp, store: PreviewStore, input: Readonly<{
  clock: Clock; setHash: Fingerprint; runDetail: RunDetailQueryDeps;
}>): void {
  const { database, admission, profile } = store;
  if (profile.state !== "active") throw new Error("preview-section-reads-profile-inactive");
  app.get("/api/v1/application-lifecycle", c => c.json(PREVIEW_LIFECYCLE));
  app.post("/api/v1/debug/errors", c => c.json({ state: "not-recorded", reason: "preview" }, 202));
  app.get("/api/v1/settings/chatgpt-account", c => c.json(chatGptStatus(store)));
  app.get("/api/v1/profile/account/duo-keys", c => c.json(ProfileDuoKeysReadSchema.parse({
    profileId: profile.profileId, epoch: profile.epoch, snapshot: createDuoCredentialStore(admission, input.clock).readSettings() })));
  registerAssistantRoutes(app, previewAssistant(store, input.clock));
  registerExplorerRoutes(app, composeExplorer({ clock: input.clock, descriptorSetHash: input.setHash }));
  registerDataRoutes(app, () => {
    const queries = composeDataQueries(input.runDetail);
    return { ...queries, rerunValues: (request: unknown) => previewRerunValues(store, queries, request) };
  });
  const opened = createWorkbookLibraryService({ repository: readOnlyWorkbooks(database.authority.workbooks), clock: input.clock,
    sync: { withDownload: () => Promise.reject(new WorkbookLibraryError("WORKBOOK_SYNC_LINK_REQUIRED")) } });
  const library = { ...opened, importSharePoint: () => Promise.reject(new WorkbookLibraryError("WORKBOOK_SYNC_LINK_REQUIRED")) };
  registerWorkbookRoutes(app, { workbooks: { library, workflows: DESCRIPTORS } });
  registerSettingsRoutes(app, { settingsEditor: settingsEditor(store, input.clock) });
}
