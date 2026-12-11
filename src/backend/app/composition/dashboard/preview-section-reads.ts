import { ApplicationLifecycleSchema } from "../../../../models/dashboard/application-lifecycle.js";
import { ASSISTANT_DEFAULT_EFFORT, ASSISTANT_DEFAULT_MODEL, AssistantHistoryWireSchema, AssistantM1RespondEnvelopeSchema, AssistantModelPreferenceViewSchema } from "../../../../models/dashboard/assistant.js";
import { ChatGptAccountStatusSchema } from "../../../../models/dashboard/chatgpt-account.js";
import { WireErrorSchema } from "../../../../models/dashboard/primitives.js";
import { hostConfigFacts } from "../../../../models/config/host-display.js";
import { workerBootstrapEnvironment } from "../../../../models/config/secrets.js";
import { settingsRuntimeIdentity } from "../../../../models/config/settings.js";
import { ProfileDuoKeysReadSchema } from "../../../../models/profiles/public-profile.js";
import type { Clock } from "../../../../rules/time/clock.js";
import type { Fingerprint } from "../../../../rules/identity/ids.js";
import type { RunDetailQueryDeps } from "../../../runs/queries/run-detail-types.js";
import { buildSettingsEditor } from "../../../runs/queries/settings-editor.js";
import { createProtectedSettingsRuntimeReader, readSettings, settingsRuntimeStatusOf } from "../../../runtime/settings/settings-runtime.js";
import { resolveConfigWithProvenance } from "../../config/resolve.js";
import { createAssistantActivityQuery } from "../../../assistant/activity.js";
import { CanonicalCredentialError, CredentialMaintenanceHold, createCanonicalCredentials } from "../../../storage/configuration/canonical-credential-store.js";
import { createChatGptCredentialRepository } from "../../../storage/configuration/chatgpt-credential-repository.js";
import { createCredentialStore } from "../../../storage/configuration/credential-store.js";
import type { DashboardApp } from "../../../transports/http/routes/api.js";
import { registerAssistantRoutes } from "../../../transports/http/routes/assistant.js";
import { registerDataRoutes } from "../../../transports/http/routes/data.js";
import { registerExplorerRoutes } from "../../../transports/http/routes/explorer.js";
import { registerWorkbookReadRoutes } from "../../../transports/http/routes/workbook-reads.js";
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
  const { admission, database, profile } = store;
  if (profile.state !== "active") throw new Error("preview-section-reads-profile-inactive");
  const owner = { profileId: profile.profileId, epoch: profile.epoch };
  const activity = createAssistantActivityQuery({
    database, clock, assertCurrent: () => admission.assertProfileRuntime(),
    workflowLabel: workflowId => DESCRIPTORS.find(descriptor => descriptor.id === workflowId)?.label,
  });
  return {
    respond: () => Promise.resolve(NO_REPLY),
    activity: activity.read,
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
  app.get("/api/v1/profile/account/duo-keys", c => {
    try {
      const snapshot = createCanonicalCredentials(admission, { clock: input.clock }).readDuoSettings();
      return c.json(ProfileDuoKeysReadSchema.parse({ profileId: profile.profileId, epoch: profile.epoch, snapshot }));
    } catch (error) {
      if (!(error instanceof CanonicalCredentialError && error.cause instanceof CredentialMaintenanceHold)) throw error;
      return c.json(WireErrorSchema.parse({
        state: "error", code: error.cause.code, message: error.cause.message, retryable: false,
      }), 409);
    }
  });
  registerAssistantRoutes(app, previewAssistant(store, input.clock));
  registerExplorerRoutes(app, composeExplorer({ clock: input.clock, descriptorSetHash: input.setHash }));
  registerDataRoutes(app, () => composeDataQueries(input.runDetail));
  const syncRefusal = new WorkbookLibraryError("WORKBOOK_SYNC_LINK_REQUIRED");
  const library = createWorkbookLibraryService({ repository: readOnlyWorkbooks(database.authority.workbooks), clock: input.clock,
    sync: { withDownload: () => Promise.reject(syncRefusal) } });
  app.post("/api/v1/workbooks/import", c => c.json(WireErrorSchema.parse({
    state: "error", code: syncRefusal.code, message: syncRefusal.message, retryable: false,
  }), 409));
  registerWorkbookReadRoutes(app, { workbooks: { library, workflows: DESCRIPTORS } });
  const editor = settingsEditor(store, input.clock);
  app.get("/api/v1/settings/editable", c => c.json(buildSettingsEditor(editor)));
}
