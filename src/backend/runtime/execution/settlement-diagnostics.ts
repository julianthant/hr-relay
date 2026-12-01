import type { TaskLogger } from "../../../workflow-kit/task.js";

function reportFailure(log: Pick<TaskLogger, "warn">, message: string): void {
  try { log.warn(message); }
  catch { /* The worker channel reports its failure separately. */ }
}

export function deliverSettlementDiagnostic(deliver: () => void, log: Pick<TaskLogger, "warn">): void {
  try { deliver(); }
  catch { reportFailure(log, "Settlement diagnostic delivery failed."); }
}

export async function flushSettlementDiagnostics(
  flush: (() => Promise<void>) | undefined,
  log: Pick<TaskLogger, "warn">,
): Promise<void> {
  if (flush === undefined) return;
  try { await flush(); }
  catch { reportFailure(log, "Settlement diagnostic flush failed."); }
}
