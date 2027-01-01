import type { PayPathFilingResult, PayPathFilingTarget } from "../paypath-filing-evidence.js";
import type { AssistantSmartHrLookupResult } from "../ucpath-check-evidence.js";
import { z } from "zod";
import type { CrossDateSearchPage, CrossDateSearchQueryInput, CrossDateSearchResult } from "../../../models/dashboard/search.js";
import type { RunDetailWire } from "../../../models/dashboard/run-detail.js";
import type { OnbaseLookupResultValue } from "../../../models/systems/onbase/read-documents.js";
import type { UcpathCheckResult } from "../../../models/workflows/ucpath-check/input.js";
import type { NotificationWire } from "../../../models/dashboard/notification-wire.js";
import type { WorkbookLibraryService } from "../../workbooks/workbook-library-service.js";
import { ASSISTANT_MAX_TOOLS, AssistantFunctionNamespaceSchema, type AssistantAttachmentRecord, type AssistantDataTarget, type AssistantFunctionNamespace, type AssistantToolTier } from "../../../models/dashboard/assistant.js";
import type { SettingsFileRecord } from "../../../models/config/settings.js";
import type { AssistantEditOwner } from "../applied-edits.js";
import type { AssistantPlugin, AssistantTool } from "./plugin.js";
import type { AssistantWorkflowFacts } from "./workflows/facts.js";
import { activityPlugin } from "./activity/index.js";
import { failurePatternsPlugin } from "./failure-patterns/index.js";
import { workflowsPlugin } from "./workflows/index.js";
import { runsPlugin } from "./runs/index.js";
import { peoplePlugin } from "./people/index.js";
import { notificationsPlugin } from "./notifications/index.js";
import { spreadsheetsPlugin } from "./spreadsheets/index.js";
import { settingsPlugin } from "./settings/index.js";
import { undoPlugin, type AssistantUndoHistory } from "./undo/index.js";
import { navigationPlugin } from "./navigation/index.js";
import { watcherPlugin } from "./watcher/index.js";

export interface AssistantPluginDeps {
  search(query: CrossDateSearchQueryInput): CrossDateSearchPage;
  runDetail(runId: string): RunDetailWire;
  ucpathCheckResult(runId: string, expectedVersion: number): z.output<typeof UcpathCheckResult> | null;
  payPathFiling?(runId: string, expectedVersion: number, target: z.output<typeof PayPathFilingTarget>): z.output<typeof PayPathFilingResult>;
  smartHrLookupResult?(runId: string, expectedVersion: number): z.output<typeof AssistantSmartHrLookupResult> | null;
  onbaseLookupResult?(runId: string, expectedVersion: number): OnbaseLookupResultValue | null;
  runReferenceLabel(runId: string, expectedVersion: number): string;
  navigationPerson?(runId: string, expectedVersion?: number): Extract<AssistantDataTarget, { kind: "person" }>;
  findLookupRuns(eid: string): readonly Readonly<{ runId: string; version: number; day: string; status: CrossDateSearchResult["state"]; label: string }>[];
  notifications(actorId: string): readonly NotificationWire[];
  workbooks(): Pick<WorkbookLibraryService, "catalog" | "read" | "types">;
  attachment(conversationId: string, id: string): (AssistantAttachmentRecord & Readonly<{ bytes: Uint8Array }>) | undefined;
  settings(): unknown;
  readonly edits?: AssistantEditOwner;
  readonly appliedEdits?: AssistantUndoHistory;
  settingsRecord?(): SettingsFileRecord;
  facts(): AssistantWorkflowFacts;
}

export const ASSISTANT_TOOL_NAMESPACE = "relay";
const KIND_TIERS: Readonly<Record<AssistantTool["kind"], readonly AssistantToolTier[]>> = {
  read: ["read"], change: ["write-local"], session: ["session"], proposal: ["write-local", "leaves-machine"] };

export function createAssistantPlugins(deps: AssistantPluginDeps, activity?: Parameters<typeof activityPlugin>[0],
  failurePatterns?: Parameters<typeof failurePatternsPlugin>[0], watcher?: Parameters<typeof watcherPlugin>[0]): readonly AssistantPlugin[] {
  const workflowLabel = (id: string) => deps.facts().facts.find(entry => entry.id === id)?.label ?? id;
  return [workflowsPlugin(() => deps.facts()), runsPlugin(deps, workflowLabel), peoplePlugin(deps, workflowLabel),
    notificationsPlugin(deps), spreadsheetsPlugin(deps), settingsPlugin(deps), undoPlugin(deps), navigationPlugin(deps),
    ...(activity === undefined ? [] : [activityPlugin(activity)]),
    ...(failurePatterns === undefined ? [] : [failurePatternsPlugin(failurePatterns, id => deps.facts().facts.some(entry => entry.id === id))]),
    ...(watcher === undefined ? [] : [watcherPlugin(watcher)])];
}

export function assistantToolRegistry(plugins: readonly AssistantPlugin[]): Readonly<{ tools: readonly AssistantTool[]; namespace: AssistantFunctionNamespace }> {
  const tools = plugins.flatMap(plugin => plugin.tools);
  if (tools.length > ASSISTANT_MAX_TOOLS || new Set(tools.map(tool => tool.name)).size !== tools.length
    || tools.some(tool => !KIND_TIERS[tool.kind].includes(tool.tier))) throw new Error("assistant-tool-registry-invalid");
  const namespace = AssistantFunctionNamespaceSchema.parse({ type: "namespace", name: ASSISTANT_TOOL_NAMESPACE,
    description: "Relay reads local data, applies reversible edits, and proposes run actions. Reads use opaque [[…]] references; proposals need the operator's typed yes.",
    tools: tools.map(tool => {
      const { $schema: _dialect, ...parameters } = z.toJSONSchema(tool.parameters);
      return { type: "function", name: tool.name, description: tool.description, strict: true, parameters };
    }) });
  return Object.freeze({ tools, namespace });
}
