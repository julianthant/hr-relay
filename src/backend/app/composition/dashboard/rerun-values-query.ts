import { nodeIdOfTaskSpanPath } from "../../../runs/lifecycle/support.js";
import type { RunDetailQueryDeps } from "../../../runs/queries/run-detail-types.js";
import { readRerunValues, type RerunValuesDependencies } from "../../../runs/start/rerun-values.js";
import type { VerifyOcrRerunPdf } from "../../../runs/start/standalone-ocr-rerun.js";

function rerunExecutions(projection: RunDetailQueryDeps["projection"], runId: string): ReturnType<NonNullable<RerunValuesDependencies["executions"]>> {
  const row = projection.runFold(runId);
  if (row === undefined) return [];
  if (row.queued.runId !== runId) throw new Error("RERUN_VALUES_EVIDENCE_MISMATCH");
  const taskExecutions = row.taskSpans.flatMap((span) => {
    const nodeId = nodeIdOfTaskSpanPath(span.spanPath);
    if (nodeId === undefined) return [];
    return [{
      nodeId,
      attempt: span.attempt,
      ...(span.startedAt === undefined ? {} : { startedAt: span.startedAt }),
      ...(span.endedAt === undefined ? {} : { endedAt: span.endedAt }),
      ...(span.outcome === undefined ? {} : { outcome: span.outcome }),
    }];
  });
  const gateExecutions = row.openGates.map(({ gate, openedAt }) => ({
    nodeId: gate, attempt: row.attempt, startedAt: openedAt,
  }));
  return [...taskExecutions, ...gateExecutions];
}

export function composeRerunValuesQuery({ canonical, projection }: RunDetailQueryDeps, verifyOcrRerunPdf?: VerifyOcrRerunPdf) {
  return (request: unknown) => {
    if (canonical === undefined) throw new Error("RERUN_VALUES_NOT_CONFIGURED");
    return readRerunValues({
      ...canonical,
      verifyOcrRerunPdf,
      executions: runId => rerunExecutions(projection, runId),
    }, request);
  };
}
