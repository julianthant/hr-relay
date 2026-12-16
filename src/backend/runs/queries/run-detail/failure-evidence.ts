import { projectFailureDisplay } from "../../../../models/dashboard/failure-display.js";
import { projectFailureResolution } from "../failure-resolution.js";
import { z } from "zod";
import { FailureDetailWireSchema } from "../../../../models/dashboard/run-detail.js";
import { projectFailureForOperator, type FailureRecord } from "../../../../models/trust/failure.js";
import { canonicalJsonStringify } from "../../../../rules/validation/canonical-json.js";
import { DiagnosticBundleSchema, type DiagnosticBundle } from "../../../../models/trust/diagnostic.js";
import type { RunDetailQueryDeps, RunDetailTrustDeps } from "../run-detail-types.js";
import { DiagnosticBundleCorruptError } from "../../commands/refusals.js";

export function failureDetailWire(
  runId: string,
  failure: FailureRecord,
  trust: RunDetailTrustDeps,
  { protectedInput, captures }: { protectedInput: boolean; captures: RunDetailQueryDeps["captures"] },
): z.infer<typeof FailureDetailWireSchema> {
  const projected = projectFailureForOperator(failure, protectedInput);
  const diagnosticBundleId = validateFailureDiagnosticBundle(runId, failure, captures);
  const seen = trust.countFailuresByFingerprint(projected.fingerprint);
  const resolution = trust.failureResolution?.read(runId, failure.failureId);
  if (trust.failureResolution !== undefined && resolution === undefined) throw new Error("failure-resolution-annotation-missing");
  return FailureDetailWireSchema.parse({
    runId,
    failureId: projected.failureId,
    ...(resolution === undefined ? {} : {resolution:{capture:projectFailureResolution(resolution, protectedInput)}}),
    traceId: projected.traceId,
    attempt: projected.attempt,
    workflowId: projected.workflowId,
    ...(projected.nodeId === undefined ? {} : { nodeId: projected.nodeId }),
    ...(projected.taskId === undefined ? {} : { taskId: projected.taskId }),
    fingerprint: projected.fingerprint,
    code: projected.code,
    summary: projected.summary,
    display: projectFailureDisplay(projected),
    transient: projected.transient,
    writeState: projected.writeState,
    subject: projected.subject === undefined
      ? { state: "absent", reason: "this failure bound no transaction subject" }
      : { state: "present", ...projected.subject },
    ...(projected.page === undefined ? {} : { page: projected.page }),
    ...(projected.action === undefined ? {} : { action: projected.action }),
    causeChain: projected.causeChain,
    remediation: projected.remediation,

    sameFingerprintSeen: Math.max(1, seen),
    diagnosticBundle: diagnosticBundleId === undefined
      ? {
        state: "absent",
        reason: "no diagnostic bundle was captured",
      }
      : { state: "present", bundleId: diagnosticBundleId },
    occurredAt: projected.occurredAt,
  });
}

function validateFailureDiagnosticBundle(
  runId: string,
  failure: FailureRecord,
  captures: RunDetailQueryDeps["captures"],
): string | undefined {
  const bundleId = failure.diagnosticBundleId;
  if (bundleId === undefined) return undefined;

  const corrupt = (reason: string, cause?: unknown): never => {
    throw new DiagnosticBundleCorruptError(
      `failure ${failure.failureId} diagnostic bundle linkage is corrupt: ${reason}`,
      ...(cause === undefined ? [] : [{ cause }]),
    );
  };
  if (captures === undefined) return corrupt("no diagnostic capture authority is available");

  let stored: DiagnosticBundle | undefined;
  try {
    const value = captures.authority.get(bundleId);
    stored = value === undefined ? undefined : DiagnosticBundleSchema.parse(value);
  } catch (error: unknown) {
    return corrupt("the exact bundle record could not be read", error);
  }
  if (stored === undefined) return corrupt("the named bundle record is absent");
  if (stored.bundleId !== bundleId) return corrupt("the exact-id lookup returned another bundle");
  assertFailureBundleOrigin(stored, runId, failure.failureId, corrupt);

  let listed: readonly DiagnosticBundle[];
  try {
    listed = captures.authority.listByRun(runId).map((value) => DiagnosticBundleSchema.parse(value));
  } catch (error: unknown) {
    return corrupt("the run-indexed bundle set could not be read", error);
  }
  const bundleIds = new Set<string>();
  let indexed: DiagnosticBundle | undefined;
  for (const bundle of listed) {
    if (bundle.runId !== runId) return corrupt("the run index returned a foreign run identity");
    if (bundleIds.has(bundle.bundleId)) return corrupt("the run index repeated a bundle identity");
    bundleIds.add(bundle.bundleId);
    if (bundle.bundleId === bundleId) indexed = bundle;
  }
  if (indexed === undefined) return corrupt("the named bundle is absent from the run index");
  if (canonicalJsonStringify(indexed) !== canonicalJsonStringify(stored)) {
    return corrupt("the exact bundle record disagrees with the run index");
  }
  return bundleId;
}

function assertFailureBundleOrigin(
  bundle: DiagnosticBundle,
  runId: string,
  failureId: string,
  corrupt: (reason: string, cause?: unknown) => never,
): void {
  if (bundle.runId !== runId) return corrupt("the named bundle belongs to another run");
  if (bundle.origin.kind === "operator-request" || bundle.origin.failureId !== failureId) {
    return corrupt("the named bundle does not originate from this failure");
  }
}
