import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { it } from "vitest";
import { z } from "zod";
import configuredSources from "../../../../../config/dashboard-workflow-sources.json";
import { DESCRIPTORS } from "../../../../../src/backend/app/registries/workflow-registry.js";
import { ASSISTANT_WORKFLOW_FACTS_PATH, AssistantWorkflowFactsError, assistantWorkflowFacts, loadAssistantWorkflowFacts } from "../../../../../src/backend/assistant/plugins/workflows/facts.js";
import { workflowsPlugin } from "../../../../../src/backend/assistant/plugins/workflows/index.js";
import { createAssistantReferenceTable } from "../../../../../src/backend/assistant/references.js";
import { servesWorkflowRuns, WorkflowSourcePolicySchema } from "../../../../../src/models/config/dashboard-workflow-sources.js";

const served = () => {
  const sources = WorkflowSourcePolicySchema.parse(configuredSources);
  return DESCRIPTORS.filter(descriptor => servesWorkflowRuns(sources[descriptor.id]));
};

it("loads the committed workflow facts for every served workflow", () => {
  const loaded = loadAssistantWorkflowFacts(resolve(import.meta.dirname, "../../../../.."), served());
  assert.equal(loaded.sha256, assistantWorkflowFacts(served()).sha256);
  assert.deepEqual(loaded.facts.map(({ id }) => id), [
    "comp-update", "emergency-contact", "i9-check-start", "oath-signature", "oath-upload", "onbase-import", "onbase-lookup",
    "onboarding", "person-lookup", "separations", "standalone-ocr", "ucpath-check", "ucpath-transaction-lookup", "work-study",
  ]);
});

it.each([
  ["comp-update", "dry-run", "check-run"],
  ["standalone-ocr", "dashboard-upload", "unavailable"],
  ["i9-check-start", "dashboard-upload", "unavailable"],
  ["emergency-contact", "dashboard-upload", "unavailable"],
  ["oath-upload", "dashboard-upload", "unavailable"],
  ["onbase-import", "dashboard-upload", "unavailable"],
  ["onboarding", "dashboard-input", "unavailable"],
  ["work-study", "dashboard-input", "unavailable"],
  ["onbase-lookup", "live-read", "check-run"],
  ["person-lookup", "live-read", "check-run"],
  ["ucpath-check", "live-read", "unavailable"],
  ["ucpath-transaction-lookup", "live-read", "check-run"],
  ["separations", "dry-run", "check-run"],
])("describes %s summary, fresh-start and rerun capability for chat", async (workflow, start, rerun) => {
  const descriptors = served();
  const descriptor = descriptors.find(entry => entry.id === workflow);
  assert.ok(descriptor);
  const facts = assistantWorkflowFacts(descriptors);
  const [describe] = workflowsPlugin(() => facts).tools;
  assert.ok(describe?.kind === "read");
  const result = z.object({ summary: z.string().nullable(), start: z.unknown(), rerun: z.unknown() }).parse(await describe.invoke({ workflow }, {
    signal: new AbortController().signal, references: createAssistantReferenceTable(1), actorId: "local-operator", conversationId: "chat",
    operatorText: "", assertCurrent() {}, assertRetainedCurrent() {},
  }));
  assert.deepEqual(result, { summary: descriptor.summary ?? null, start, rerun });
});

it("publishes only employee ID input for OnBase lookup and excludes the import", () => {
  const { facts } = loadAssistantWorkflowFacts(resolve(import.meta.dirname, "../../../../.."), served());
  assert.deepEqual(facts.find(entry => entry.id === "onbase-lookup")?.input?.fields, ["emplId"]);
  assert.equal(facts.some(entry => entry.id === "onbase"), false);
});

it("names the served workflow whose committed facts are stale", () => {
  const root = mkdtempSync(join(tmpdir(), "assistant-facts-")), path = join(root, ASSISTANT_WORKFLOW_FACTS_PATH);
  try {
    mkdirSync(dirname(path), { recursive: true });
    const current = assistantWorkflowFacts(served()), stale = structuredClone(current.facts);
    const changed = stale.find(entry => entry.steps.length > 1);
    assert.ok(changed);
    changed.steps.pop();
    writeFileSync(path, `${JSON.stringify({ format: 1, workflows: stale })}\n`);
    assert.throws(() => loadAssistantWorkflowFacts(root, served()), (error: unknown) =>
      error instanceof AssistantWorkflowFactsError && error.code === "ASSISTANT_WORKFLOW_FACTS_STALE" && error.workflowId === changed.id);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it("reports a stored row no served workflow has without repeating its id", () => {
  const root = mkdtempSync(join(tmpdir(), "assistant-facts-")), path = join(root, ASSISTANT_WORKFLOW_FACTS_PATH);
  try {
    mkdirSync(dirname(path), { recursive: true });
    const current = assistantWorkflowFacts(served());
    writeFileSync(path, `${JSON.stringify({ format: 1, workflows: [...current.facts, { id: "PRIVATE_CANARY" }] })}\n`);
    assert.throws(() => loadAssistantWorkflowFacts(root, served()), (error: unknown) =>
      error instanceof AssistantWorkflowFactsError && error.code === "ASSISTANT_WORKFLOW_FACTS_STALE" && error.workflowId === undefined);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
