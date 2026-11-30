import type { TaskLogger } from "../../../workflow-kit/task.js";

export async function flushSettlementDiagnostics(
  flush: (() => Promise<void>) | undefined,
  log: Pick<TaskLogger, "warn">,
): Promise<void> {
  if (flush === undefined) return;
  try { await flush(); }
  catch {
    try { log.warn("Settlement diagnostic flush failed."); }
    catch { /* The worker channel reports its failure separately. */ }
  }
}
