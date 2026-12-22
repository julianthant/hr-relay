import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { it } from "vitest";
import { ASSISTANT_TOOL_NAMESPACE, assistantToolRegistry, createAssistantPlugins } from "../../../../src/backend/assistant/plugins/registry.js";
import { createAssistantTypedProposals } from "../../../../src/backend/assistant/typed-proposals.js";
import { sessionsPlugin } from "../../../../src/backend/assistant/plugins/sessions/index.js";
import { assistantChainPlugin } from "../../../../src/backend/assistant/chains.js";
import { requireOperatorSource } from "../../../../src/backend/assistant/applied-edits.js";
import type { AssistantChangeContext } from "../../../../src/backend/assistant/plugins/plugin.js";
import { createAssistantReferenceTable } from "../../../../src/backend/assistant/references.js";
import { AssistantAcceptedTurnSchema } from "../../../../src/models/dashboard/assistant.js";
import { EGRESS_DECISION_LEAVES } from "../../../architecture/logs/helpers/assistant-tool-egress.js";
import { surfaceLeaves } from "../../../architecture/logs/helpers/redaction-surface-audit/schema-leaves.js";

const unused = () => { throw new Error("registry test reads declarations only"); };
const plugins = (edits = false) => createAssistantPlugins({ findLookupRuns: unused, runReferenceLabel: unused, search: unused, runDetail: unused, ucpathCheckResult: unused, notifications: unused, workbooks: unused, attachment: unused, settings: unused, facts: unused,
  ...(edits ? { settingsRecord: unused, edits: { apply: unused, notification: unused, workbooks: unused },
    appliedEdits: { clock: { now: unused }, list: unused } } : {}) }, unused, unused, edits ? { change: unused } : undefined);

it("offers every plugin's tools in one strict namespace with unique names", () => {
  const registry = assistantToolRegistry(plugins());
  assert.equal(registry.namespace.name, ASSISTANT_TOOL_NAMESPACE);
  assert.deepEqual(registry.tools.map(tool => tool.name), ["describe_workflow", "find_runs", "read_run", "read_run_logs", "find_people", "list_notifications", "read_spreadsheets", "inspect_attachment", "read_settings", "navigate", "list_today_activity", "report_failure_patterns"]);
  assert.deepEqual(registry.namespace.tools.map(tool => tool.name), registry.tools.map(tool => tool.name));
  for (const tool of registry.tools) assert.ok(tool.description.length > 40, tool.name);
  const help = registry.tools.find(tool => tool.name === "describe_workflow");
  assert.ok(help);
  assert.equal(help.parameters.safeParse({ workflow: "help: Check again" }).success, true);
  assert.equal(help.parameters.safeParse({ workflow: "help: Check again", screen: "run-checks" }).success, false);
  const [first] = plugins(); assert.ok(first);
  assert.throws(() => assistantToolRegistry([first, first]), /assistant-tool-registry-invalid/u);
});

it("fits the full served tool set (23 tools) exactly at the cap", () => {
  const proposals = createAssistantTypedProposals({} as Parameters<typeof createAssistantTypedProposals>[0]);
  const declared = [...plugins(true), proposals.plugin, sessionsPlugin(), assistantChainPlugin()];
  const registry = assistantToolRegistry(declared);
  assert.equal(registry.tools.length, 23);
  assert.equal(registry.tools.find(tool => tool.name === "change_run_watch")?.kind, "change");
  assert.deepEqual(registry.tools.filter(tool => ["list_today_edits", "undo_edit"].includes(tool.name)).map(tool => tool.name), ["list_today_edits", "undo_edit"]);
  assert.deepEqual(registry.namespace.tools.find(tool => tool.name === "list_today_edits")?.parameters.required, []);
  for (const tool of registry.namespace.tools) {
    assert.doesNotMatch(JSON.stringify(tool.parameters), /"oneOf"/u, tool.name);
    assert.equal(Object.hasOwn(tool.parameters, "$schema"), false, tool.name);
  }
  assert.deepEqual(proposals.plugin.tools.map(tool => tool.name), ["propose_workflow_start", "propose_rerun", "propose_run_action"]);
  const [first] = plugins(true); assert.ok(first);
  assert.throws(() => assistantToolRegistry([...declared, { domain: "extra", tools: [{ ...first.tools[0], name: "extra_read" }] }]),
    /assistant-tool-registry-invalid/u, "a twenty-fourth tool refuses");
});

it("declares privacy origins for exactly the free-text, open JSON and approved leaves of every tool output", () => {
  for (const tool of assistantToolRegistry(plugins(true)).tools) {
    if (tool.kind === "proposal") continue;
    const decision = (path: string) => EGRESS_DECISION_LEAVES.get(`egress/assistant-tool/${tool.name}|${path}`);
    const paths = surfaceLeaves(tool.output).filter(leaf =>
      leaf.kind === "free-text" || leaf.kind === "open-json" || decision(leaf.path) !== undefined).map(leaf => leaf.path).sort();
    assert.deepEqual(tool.privacy.map(entry => entry.path).sort(), paths, tool.name);
    for (const { path, origin } of tool.privacy) {
      const approved = decision(path);
      assert.ok(approved === undefined ? origin === "repository-authored" || origin === "declared-redacted" : origin === approved.origin,
        `${tool.name} ${path}`);
    }
  }
});

it("requires a leaf-specific egress decision for every captured HR value", () => {
  for (const tool of assistantToolRegistry(plugins(true)).tools) {
    for (const { path, origin } of tool.privacy) {
      if (origin === "captured-hr-value") assert.ok(EGRESS_DECISION_LEAVES.has(`egress/assistant-tool/${tool.name}|${path}`), `${tool.name} ${path}`);
    }
  }
});

it("emits unions as anyOf and never as oneOf, and offers the model no approval argument", () => {
  const schemas = JSON.stringify(assistantToolRegistry([...plugins(true), sessionsPlugin(), assistantChainPlugin()]).namespace.tools.map(tool => tool.parameters));
  assert.match(schemas, /"anyOf"/u);
  assert.doesNotMatch(schemas, /"oneOf"|approvalMode/u);
});

it("accepts a typed value only when the operator message holds it verbatim", () => {
  const conversationId = randomUUID();
  const context: AssistantChangeContext = {
    signal: new AbortController().signal, references: createAssistantReferenceTable(1),
    actorId: "local-operator", conversationId, operatorText: "Set the note to Synthetic Value", editReads: new Map(),
    assertCurrent: unused, assertRetainedCurrent: unused,
    acceptedTurn: AssistantAcceptedTurnSchema.parse({
      conversationId, messageId: randomUUID(), profileId: randomUUID(), epoch: 1,
      acceptedAt: "2026-01-01T12:00:00.000Z", ordinal: 1, acceptedRevision: 2, proposalAnswer: null,
    }),
  };
  assert.doesNotThrow(() => requireOperatorSource(context, "Synthetic Value"));
  assert.throws(() => requireOperatorSource(context, "Synthetic Values"), /ASSISTANT_VALUE_NEEDS_SOURCE/u);
});
