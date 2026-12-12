import type { WorkflowModuleRole } from "./module-role.js";

export function workflowSourceFolder(id: string, role: WorkflowModuleRole): string {
  switch (role.kind) {
    case "standalone":
    case "composition":
      return `src/workflows/${id}`;
    case "chunk-harness":
      return `src/workflows/${String(role.of)}/steps/${role.step}`;
  }
}

export function workflowSourcePath(id: string, role: WorkflowModuleRole): string {
  return `${workflowSourceFolder(id, role)}/${role.kind === "chunk-harness" ? "step.ts" : "workflow.ts"}`;
}

export function isStepHelperPath(path: string): boolean {
  return /^src\/workflows\/[^/]+\/steps\/[^/]+\/(?!step\.ts$)[a-z0-9]+(?:-[a-z0-9]+)*\.ts$/u.test(path);
}

export function workflowScenarioFolder(id: string, role: WorkflowModuleRole): string {
  return `tests/scenario/workflows/${workflowSourceFolder(id, role).slice("src/workflows/".length)}`;
}

export function workflowStructuralScenarioPath(id: string, role: WorkflowModuleRole): string {
  return `${workflowScenarioFolder(id, role)}/structural.scenario.test.ts`;
}
