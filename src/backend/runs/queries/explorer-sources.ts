import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { SourcePathSchema, type ExplorerTaskBindingWire, type SourceLinkWire } from "../../../models/dashboard/explorer.js";

export const SCENARIO_DIRECTORY = "tests/scenario";

export const EXPLORER_SOURCE_ROOT = resolve(import.meta.dirname, "..", "..", "..", "..");
export function resolved(path: string): SourceLinkWire {
  return { state: "resolved", path: SourcePathSchema.parse(path) };
}

export function unresolved(attemptedPath: string, reason: string): SourceLinkWire {
  return { state: "unresolved", attemptedPath: SourcePathSchema.parse(attemptedPath), reason };
}

export function sourceLink(path: string, reason: string): SourceLinkWire {
  return existsSync(join(EXPLORER_SOURCE_ROOT, path)) ? resolved(path) : unresolved(path, reason);
}

function taskSourceOwner(binding: ExplorerTaskBindingWire) {
  if (binding.state !== "bound") return undefined;
  const namespace = binding.storeNamespace;
  if (namespace.startsWith("workflow:")) {
    const workflow = namespace.slice("workflow:".length);
    return { model: `src/models/workflows/${workflow}`, implementation: `src/workflows/${workflow}/tasks` };
  }
  const directory = binding.storeKind === "browser" ? "systems" : "processing";
  return { model: `src/models/${directory}/${namespace}`, implementation: `src/backend/${directory}/${namespace}/tasks` };
}

const TASK_SOURCE_FILENAMES = new Map<string, { contract: string; implementation?: string }>([
  ["normalization/read-contact-advice", { contract: "normalize-contact" }],
  ["ucpath/create-sct-redistribution", { contract: "save-sct-phase", implementation: "save-sct-phase" }],
  ["ucpath/save-sct-draft", { contract: "save-sct-phase", implementation: "save-sct-phase" }],
  ["ucpath/save-sct-validation", { contract: "save-sct-phase", implementation: "save-sct-phase" }],
  ["ucpath/search-person-org-assignments", { contract: "search-person-org", implementation: "search-person-org" }],
  ["ucpath/submit-sct", { contract: "save-sct-phase", implementation: "save-sct-phase" }],
  ["workbooks/read-reference-fields", { contract: "reference-fields", implementation: "compare-reference-fields" }],
  ["workbooks/read-worksheet-row-choice", { contract: "read-reference", implementation: "read-reference" }],
]);

export function contractSourceLink(taskId: string, binding: ExplorerTaskBindingWire): SourceLinkWire {
  const owner = taskSourceOwner(binding);
  if (owner === undefined) return unresolved("src/models", "no registered task store declares this contract's source owner");
  const file = TASK_SOURCE_FILENAMES.get(taskId)?.contract ?? taskId.slice(taskId.indexOf("/") + 1);
  return sourceLink(`${owner.model}/${file}.ts`, "no contract source exists at this path");
}

export function implSourceLink(taskId: string, binding: ExplorerTaskBindingWire): SourceLinkWire {
  const owner = taskSourceOwner(binding);
  if (owner === undefined) return unresolved("src", "no registered task store declares this implementation's source owner");
  const file = TASK_SOURCE_FILENAMES.get(taskId)?.implementation ?? taskId.slice(taskId.indexOf("/") + 1);
  return sourceLink(`${owner.implementation}/${file}.ts`, "no implementation exists in the task's owner directory");
}
