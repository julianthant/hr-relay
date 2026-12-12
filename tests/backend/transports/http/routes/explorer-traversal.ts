import type { ExplorerWorkflowWire } from "../../../../../src/models/dashboard/explorer.js";
import type { ExplorerReviewSpec } from "../../../../../src/models/dashboard/explorer-review-spec.js";

export function* taskFailures(nodes: ExplorerWorkflowWire["nodes"]) {
  for (const node of nodes) {
    for (const task of node.tasks) {
      for (const code of task.errorCodes) yield { node, task, code };
    }
  }
}

export function* cardRows(steps: ExplorerReviewSpec["steps"]) {
  for (const entry of steps) {
    for (const card of entry.blocks) {
      if (card.kind !== "card") continue;
      for (const row of card.rows) yield { entry, card, row };
    }
  }
}
