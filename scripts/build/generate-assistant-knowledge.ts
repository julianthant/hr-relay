import configuredSources from "../../config/dashboard-workflow-sources.json";
import { DESCRIPTORS } from "../../src/backend/app/registries/workflow-registry.js";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ASSISTANT_WORKFLOW_FACTS_PATH, assistantWorkflowFacts } from "../../src/backend/assistant/plugins/workflows/facts.js";
import { servesWorkflowRuns, WorkflowSourcePolicySchema } from "../../src/models/config/dashboard-workflow-sources.js";

/** Writes (or with `check`, verifies) the hash-pinned facts for Assistant-visible workflows. */
export function generateAssistantKnowledge(repoRoot: string, check: boolean): void {
  const target = resolve(repoRoot, ASSISTANT_WORKFLOW_FACTS_PATH);
  const sources = WorkflowSourcePolicySchema.parse(configuredSources);
  const bytes = `${assistantWorkflowFacts(DESCRIPTORS.filter(descriptor => servesWorkflowRuns(sources[descriptor.id]))).bytes}\n`;
  if (check) { if (readFileSync(target, "utf8") !== bytes) throw new Error("assistant-knowledge-stale"); }
  else writeFileSync(target, bytes, { encoding: "utf8", mode: 0o644 });
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  generateAssistantKnowledge(resolve(import.meta.dirname, "../.."), process.argv.includes("--check"));
}
