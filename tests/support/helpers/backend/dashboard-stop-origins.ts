import { z } from "zod";
import { dashboardStopCauses } from "../../../../src/backend/app/bootstrap/process-crash.js";
import { AuthoritySourceClosureUnprovedError } from "../../../../src/backend/storage/source-closure.js";
import { WitnessFailureStageSchema, WitnessRegistryRefusalSchema } from "../../../../src/backend/storage/sqlite/witness-write-client.js";

const category = /^[a-z0-9-]+$/u;

const Observation = z.strictObject({
  disconnected: z.boolean(), failedReply: z.boolean(),
  refusal: z.strictObject({ stage: WitnessFailureStageSchema, aborted: z.boolean(), registryRefusal: WitnessRegistryRefusalSchema.optional() }).optional(),
});

function filteredCauses(exit: unknown) {
  if (!(exit instanceof Error && exit.cause instanceof Error && exit.cause.cause instanceof Error)) return [];
  const causes = dashboardStopCauses(exit.cause.cause);
  if (causes.some(({ origin }) => origin === "cause-chain-truncated")) return [];
  const filtered = causes.filter(({ origin }) => !category.test(origin) || origin === "cause-unavailable").length;
  return filtered > 0 ? [`witness-filtered-${filtered}`] : [];
}

function healthStop(cancellation: unknown) {
  if (!(cancellation instanceof Error) || !("healthCancellation" in cancellation)) return;
  const source = cancellation.healthCancellation;
  if (source === "health-active-stop" || source === "health-prepared-stop") return source;
}

function admissionOrigins(closure: AuthoritySourceClosureUnprovedError) {
  const errors: readonly unknown[] = closure.errors;
  const [release, exit, cancellation] = errors;
  if (!(release instanceof Error) || !("witnessAdmission" in release)) return [];
  const observation = Observation.safeParse(release.witnessAdmission);
  if (!observation.success) return [];
  const { disconnected, failedReply, refusal } = observation.data;
  const stop = healthStop(cancellation);
  const origins: string[] = stop ? [stop] : [];
  origins.push("witness-admitting", disconnected ? "witness-disconnect-observed" : "witness-disconnect-unobserved",
    failedReply ? "witness-failed-reply-received" : "witness-failed-reply-unobserved");
  if (failedReply) origins.push(...filteredCauses(exit));
  if (failedReply && refusal) {
    origins.push(`witness-stage-${refusal.stage}`);
    if (refusal.stage === "profile-registry" && refusal.registryRefusal !== undefined) origins.push(`witness-registry-${refusal.registryRefusal}`);
    if (stop) origins.push(refusal.aborted ? "witness-reply-after-stop" : "witness-reply-before-stop");
  }
  return origins;
}

export function dashboardStopOrigins(error: unknown) {
  const origins = dashboardStopCauses(error).map(cause => cause.origin).filter(origin => category.test(origin));
  if (!origins.includes("witness-write-admission-release-unproved")) return origins;
  let current = error;
  for (let depth = 0; depth < 16 && current instanceof Error; depth++) {
    if (current instanceof AuthoritySourceClosureUnprovedError) return [...origins, ...admissionOrigins(current)];
    current = current.cause;
  }
  return origins;
}
