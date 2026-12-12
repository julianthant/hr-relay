import "./command-arms.js";
import { servesWorkflowRuns } from "../../../models/config/dashboard-workflow-sources.js";
import { AssistantActionManifestSchema } from "../../../models/profiles/assistant-permissions.js";
import { deriveSchemaHash } from "../../../models/validation/schema-bound-value.js";
import { AssistantModelPreferenceCommandRequestSchema, commandAssistantAvailability, type CommandRequest, CommandRequestSchema, type CommandResult, CommandResultSchema } from "../../../rules/commands/commands.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { sha256Hex } from "../../../rules/validation/sha256.js";
import type { CommandKernelDependencies } from "./command-kernel.js";

export function availability(dependencies: CommandKernelDependencies) {
  return commandAssistantAvailability((family, action) => {
    if (family === "assistant-model-preference" || family === "application" || family === "run" && action === "recover-run") return false;
    if (family === "settings") return dependencies.settings !== undefined;
    if (family === "failure-resolution") return dependencies.failureResolution !== undefined;
    if (family === "start" || family === "intake") return dependencies.workflowSources !== undefined
      && Object.entries(dependencies.workflowSources).some(([id, source]) => (family === "start" ? servesWorkflowRuns(source) : source === "served") && dependencies.descriptors.resolve(id) !== undefined
        && (family !== "intake" || dependencies.intakeProjections.resolve(id) !== undefined));
    return true;
  });
}

export function assistantManifest(dependencies: CommandKernelDependencies) {
  const entries = availability(dependencies).filter(entry => entry.availability !== "unavailable" && (
    entry.family === "notification" || entry.family === "workflow-batch"
    || entry.family === "start" && dependencies.assistantRevalidate !== undefined
    || entry.family === "settings" && entry.action !== "apply-protected-settings"
    || entry.family === "worker-browser" && entry.action === "spawn-worker" && dependencies.assistantRevalidate !== undefined
    || entry.family === "run" && (entry.action === "pause" || entry.action === "resume" || entry.action === "cancel") && dependencies.assistantRevalidate !== undefined
  )).map(entry => ({ family: entry.family, action: entry.action, classification: entry.classification, subject: entry.family === "start" ? "classified" as const : "none" as const }));
  const identity = { commands: availability(dependencies), schema: deriveSchemaHash(CommandRequestSchema, "input"),
    surface: dependencies.assistantSurface?.() ?? null,
    knowledge: dependencies.assistantFactsSha256?.() ?? null,
    workflows: dependencies.workflowSources === undefined ? null : Object.entries(dependencies.workflowSources).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0) };
  const revision = Number.parseInt(sha256Hex(canonicalJsonStringify(identity)).slice(0, 12), 16) + 1;
  return AssistantActionManifestSchema.parse({ revision, entries });
}

export async function executePreference(dependencies: CommandKernelDependencies, input: unknown,
  executeSync: (request: CommandRequest, parentCommandId?: string, preferenceCurrent?: () => true) => CommandResult): Promise<CommandResult> {
  const request = AssistantModelPreferenceCommandRequestSchema.parse(input);
  if (Buffer.byteLength(JSON.stringify(request)) > 256 * 1024) throw new Error("Command request exceeds 256 KiB");
  if (request.requestedBy !== "local-operator" || request.source.startsWith("assistant")
    || dependencies.authorityProfileId !== request.target.profileId || dependencies.prepareAssistantModelPreference === undefined) return CommandResultSchema.parse({
      state: "rejected", commandId: request.commandId, code: "capability-unavailable", message: "assistant-preference-unavailable",
    });
  const current = await dependencies.prepareAssistantModelPreference(request);
  const assertCurrent = (): true => {
    const value: unknown = current();
    if (value instanceof Promise) void value.catch(() => {});
    if (value !== true) throw new Error("assistant-model-preference-authority-not-current");
    return true;
  };
  assertCurrent();
  const result = executeSync(request, undefined, assertCurrent);
  try { assertCurrent(); }
  catch (error) {
    if (result.state === "applied" || result.state === "already-applied") {
      throw new Error("assistant-model-preference-committed-currentness-unproved", { cause: error });
    }
    throw error;
  }
  return result;
}
