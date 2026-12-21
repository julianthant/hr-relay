import assert from "node:assert/strict";
import { it } from "vitest";
import { ASSISTANT_TOOL_NAMESPACE, assistantToolRegistry, createAssistantPlugins } from "../../../../src/backend/assistant/plugins/registry.js";
import { createAssistantTypedProposals } from "../../../../src/backend/assistant/typed-proposals.js";
import { sessionsPlugin } from "../../../../src/backend/assistant/plugins/sessions/index.js";
import { assistantChainPlugin } from "../../../../src/backend/assistant/chains.js";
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
  const help = registry.tools.find(tool => tool.name === "describe_workflow"); assert.ok(help);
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
