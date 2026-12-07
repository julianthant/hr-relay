import type { QueueSurfaceWire } from "../../../models/dashboard/projection.js";
import type { CommandResult } from "../../../rules/commands/commands.js";
import type { CommandReadbackVerification } from "./command-executor.js";

type AffectedTarget = Extract<CommandResult, { affectedTargets: unknown }>["affectedTargets"][number];

type RunTreeReadback = Readonly<{
  readRow: (runId: string) => Promise<QueueSurfaceWire | undefined>;
  root: QueueSurfaceWire;
  affected: readonly AffectedTarget[];
  unreadable: () => unknown;
  settled: (row: QueueSurfaceWire) => boolean;
}>;

export async function verifyRunTreeReadback(input: RunTreeReadback): Promise<CommandReadbackVerification> {
  const legal = new Map<string, QueueSurfaceWire>([[input.root.runId, input.root]]);
  for (const target of input.affected) {
    if (target.family !== "run") return { state: "mismatch", evidence: input.affected };
    let descendant = await input.readRow(target.runId);
    const path = new Map<string, QueueSurfaceWire>();
    while (descendant !== undefined && !legal.has(descendant.runId)) {
      const row = descendant;
      if (path.has(row.runId) || row.parent === null) return { state: "mismatch", evidence: [...path.values()] };
      path.set(row.runId, row);
      descendant = await input.readRow(row.parent.runId);
    }
    if (descendant === undefined) return { state: "mismatch", evidence: input.unreadable() };
    for (const [runId, row] of path) legal.set(runId, row);
  }
  const matches = input.affected.every(target => {
    const row = target.family === "run" ? legal.get(target.runId) : undefined;
    return row !== undefined && input.settled(row);
  });
  return { state: matches ? "matched" : "mismatch", evidence: [...legal.values()] };
}
