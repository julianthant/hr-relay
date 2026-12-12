import type { AnyTaskContract } from "../../../models/task/task-contract.js";
import type { ExplorerTaskBindingWire, ExplorerTaskWire, ExplorerUiLinkWire } from "../../../models/dashboard/explorer.js";
import { deriveSchemaHash } from "../../../models/validation/schema-bound-value.js";
import type { UiTaskLink } from "../../systems/ui-task-links.js";
import { taskImplFingerprint } from "../../../workflow-kit/fingerprints.js";
import type { RuntimeFlowNode } from "../../../models/workflow/graph.js";
import type { PendingImplBindings } from "../../../workflow-kit/validation/impl-bindings.js";
import { contractSourceLink, implSourceLink } from "./explorer-sources.js";
import type { ExplorerModuleView } from "./explorer.js";
import { contractFieldWires, freshnessWire, provenanceWire, subjectWire, writeSafetyWire } from "./explorer-fields.js";

export function uiLinkIndex(entries: readonly UiTaskLink[]): ReadonlyMap<string, readonly ExplorerUiLinkWire[]> {
  const index = new Map<string, ExplorerUiLinkWire[]>();
  for (const entry of entries) {
    for (const taskId of entry.taskUses) {
      const link: ExplorerUiLinkWire = {
        catalogId: String(entry.id),
        kind: entry.kind,
        system: entry.system,
        label: entry.label,
        verifiedAt: entry.verification.verifiedAt,
        driverSource: entry.sourceLink,
      };
      const existing = index.get(String(taskId));
      if (existing === undefined) index.set(String(taskId), [link]);
      else existing.push(link);
    }
  }
  for (const links of index.values()) links.sort((a, b) => a.catalogId.localeCompare(b.catalogId));
  return index;
}

interface BindingIndex {
  readonly byTaskId: ReadonlyMap<string, ExplorerTaskBindingWire>;
}

export function bindingIndex(
  module: ExplorerModuleView,
  pending: PendingImplBindings,
): BindingIndex {
  const byTaskId = new Map<string, ExplorerTaskBindingWire>();
  for (const store of module.stores) {
    for (const task of Object.values(store.tasks)) {
      byTaskId.set(String(task.contract.id), store.kind === "browser"
        ? {
          state: "bound",
          storeNamespace: String(store.namespace),
          storeKind: "browser",
          driverSystem: store.driver.system,
          sessions: task.impl.sessions.map((session) => ({ ...session })),
        }
        : { state: "bound", storeNamespace: String(store.namespace), storeKind: "headless", sessions: [] });
    }
  }
  for (const entry of pending.tasks) {
    if (entry.workflowId !== String(module.descriptor.id)) continue;
    if (byTaskId.has(String(entry.taskId))) continue;
    byTaskId.set(String(entry.taskId), { state: "pending", note: entry.note });
  }
  return { byTaskId };
}

function taskWire(
  contract: AnyTaskContract,
  arm: "task" | "prepare" | "commit",
  context: Readonly<{
    bindings: BindingIndex;
    ui: ReadonlyMap<string, readonly ExplorerUiLinkWire[]>;
  }>,
): ExplorerTaskWire {
  const taskId = String(contract.id);
  const binding = context.bindings.byTaskId.get(taskId);
  if (binding === undefined) {
    throw new Error(
      `workflow explorer cannot place ${taskId}: no module store implements it and `
      + "src/backend/app/registries/pending-impl-bindings.json does not track it",
    );
  }
  const implFingerprint = taskImplFingerprint(contract);
  const freshness = "freshness" in contract ? freshnessWire(contract.freshness) : undefined;
  const provenance = "provenance" in contract ? provenanceWire(contract.provenance) : undefined;
  return {
    arm,
    taskId: contract.id,
    title: contract.title,
    effect: contract.effect,
    binding,
    errorCodes: [...contract.errorCodes],
    requires: [...(contract.requires ?? [])],
    providers: [...(contract.providers ?? [])],
    ...(freshness === undefined ? {} : { freshness }),
    ...(provenance === undefined ? {} : { provenance }),
    ...("artifacts" in contract && contract.artifacts !== undefined
      ? { artifacts: contract.artifacts }
      : {}),
    ...(contract.effect === "prepare" ? { checkpoint: contract.checkpoint } : {}),
    subject: subjectWire(contract),
    scenarios: [...contract.scenarios],
    ui: [...(context.ui.get(taskId) ?? [])],
    ...(writeSafetyWire(contract) === undefined ? {} : { writeSafety: writeSafetyWire(contract) }),
    inputSchemaHash: deriveSchemaHash(contract.input, "input"),
    outputSchemaHash: deriveSchemaHash(contract.output, "output"),
    fields: contractFieldWires(contract, freshness, provenance),
    contractSource: contractSourceLink(taskId, binding),
    implSource: implSourceLink(taskId, binding),
    implFingerprint,
  } as ExplorerTaskWire;
}

export function nodeTasks(
  node: RuntimeFlowNode,
  context: Parameters<typeof taskWire>[2],
): ExplorerTaskWire[] {
  if (node.kind === "task") return [taskWire(node.uses, "task", context)];
  if (node.kind === "transaction") {
    return [
      taskWire(node.prepare.uses, "prepare", context),
      taskWire(node.commit.uses, "commit", context),
    ];
  }
  return [];
}
