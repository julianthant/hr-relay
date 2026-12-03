import assert from "node:assert/strict";
import { createAssistantPlugins } from "../../../../src/backend/assistant/plugins/registry.js";
import { sessionsPlugin } from "../../../../src/backend/assistant/plugins/sessions/index.js";
import { assistantChainPlugin } from "../../../../src/backend/assistant/chains.js";

/** Each plugin's module, so its tool output surfaces sit inside the audited module set. */
const chainModule = "src/backend/assistant/chains.ts";
export const ASSISTANT_PLUGIN_MODULES: readonly string[] = Object.freeze([chainModule, ...["activity", "failure-patterns", "navigation", "notifications", "people", "runs", "sessions", "settings", "spreadsheets", "undo", "watcher", "workflows"]
  .map(domain => `src/backend/assistant/plugins/${domain}/index.ts`)]);

const unused = () => { throw new Error("assistant tool egress audit reads schemas only"); };

const readRun = "egress/assistant-tool/read_run";
const contactPaths = ["name", "relationship", "phone.number", "otherPhones[].type", "otherPhones[].number", "otherPhones[].extension",
  "address.fields.address1", "address.fields.address2",
  "address.fields.city", "address.fields.state", "address.fields.postalCode", "address.fields.country"]
  .map(path => `ucpathCheck.contacts[].${path}`);

/** Only the captured leaves named in a written operator decision may cross process egress. */
type AssistantEgressDecision = Readonly<{
  egress: "process-egress";
  origin: "operator-authored" | "external-text" | "captured-hr-value";
}>;
export const EGRESS_DECISION_LEAVES: ReadonlyMap<string, AssistantEgressDecision> = new Map<string, AssistantEgressDecision>([
  // D1 (11-06): the masked operator-authored assistant user message goes to ChatGPT.
  ["egress/assistant-user-message|content", { egress: "process-egress", origin: "operator-authored" }],
  // D3 (11-06): the stored answer's model text is replayed to ChatGPT in later turns.
  ["egress/assistant-replay|answer", { egress: "process-egress", origin: "external-text" }],
  ...contactPaths.map(path => [`${readRun}|${path}`, { egress: "process-egress", origin: "captured-hr-value" }] as const),
]);

export function assertAssistantEgressOrigins(origins: readonly Readonly<{ surface: string; path: string; origin: string }>[]) {
  const decisions = origins.filter(entry => entry.origin !== "repository-authored" && entry.origin !== "declared-redacted");
  assert.deepEqual(decisions.map(entry => `${entry.surface}|${entry.path}|${entry.origin}`),
    ["egress/assistant-user-message|content|operator-authored", "egress/assistant-replay|answer|external-text",
    ...contactPaths.map(path => `${readRun}|${path}|captured-hr-value`)]);
  assert.deepEqual([...EGRESS_DECISION_LEAVES], decisions.map(({ surface, path, origin }) => [
    `${surface}|${path}`, { egress: "process-egress", origin },
  ]));
}

/** Every assistant tool output as a process-egress surface, with the tool's own privacy declaration as its leaf origins. */
export function assistantToolEgress() {
  const plugins = [...createAssistantPlugins({ findLookupRuns: unused, runReferenceLabel: unused, search: unused, runDetail: unused, ucpathCheckResult: unused, notifications: unused, workbooks: unused, attachment: unused, settings: unused, settingsRecord: unused,
    edits: { apply: unused, notification: unused, workbooks: unused }, appliedEdits: { clock: { now: unused }, list: unused }, facts: unused }, unused, unused, { change: unused }), sessionsPlugin()];
  const tools = [
    ...plugins.flatMap(plugin => plugin.tools.flatMap(tool => tool.kind !== "proposal" ? [{ tool, module: `src/backend/assistant/plugins/${plugin.domain}/index.ts` }] : [])),
    ...assistantChainPlugin().tools.map(tool => ({ tool, module: chainModule })),
  ];
  return {
    surfaces: tools.map(({ tool, module }) => ({ id: `egress/assistant-tool/${tool.name}`, egress: "process-egress" as const, module, schema: tool.output })),
    origins: tools.flatMap(({ tool }) => tool.privacy.map(({ path, origin }) => {
      const surface = `egress/assistant-tool/${tool.name}`;
      const decision = EGRESS_DECISION_LEAVES.get(`${surface}|${path}`);
      return { surface, path, origin, ...(decision?.origin === "captured-hr-value" && decision.origin === origin
        ? { exception: "Issue #1175 operator ruling permits the authenticated UCPath contact result through read_run." } : {}) };
    })),
  };
}
