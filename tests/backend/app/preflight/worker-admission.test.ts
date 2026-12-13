import assert from "node:assert/strict";
import { it } from "vitest";
import { blockedClaimCause, preflightSessionFactory, workerPreflightRefusal } from "../../../../src/backend/app/preflight/worker-admission.js";
import type { RuntimePreflight } from "../../../../src/backend/app/preflight/runtime-admission.js";
import { PreflightAdmissionRefusal, type PreflightAdmissionScope } from "../../../../src/rules/preflight/preflight-admission.js";
import type { WorkerBrowserSessionFactory } from "../../../../src/workflow-kit/session.js";

const unused = async (): Promise<never> => { throw new Error("not reached"); };

it.each(["blocked", "unavailable", "scope-mismatch"] as const)("carries only the masked %s reason on a blocked refusal", reason => {
  const error = new PreflightAdmissionRefusal(reason, "synthetic private detail", { cause: new Error("synthetic private cause") });
  assert.deepEqual(workerPreflightRefusal(error), { state: "preflight-refused", code: "PREFLIGHT_BLOCKED", reason });
});

it.each([true, false, undefined])("keeps the shared browser host flag (%s) that worker close proofs are judged by", shared => {
  const factory: WorkerBrowserSessionFactory = { open: unused, probeProfile: unused, ...(shared === undefined ? {} : { sharedBrowserHost: shared }) };
  const wrapped = preflightSessionFactory(factory, {} as RuntimePreflight, {} as PreflightAdmissionScope);
  assert.equal(wrapped.sharedBrowserHost, shared);
});

it.each([
  { state: "preflight-refused", code: "PREFLIGHT_BLOCKED", reason: "blocked" },
  { state: "preflight-refused", code: "PREFLIGHT_BLOCKED", reason: "scope-mismatch" },
  { state: "preflight-refused", code: "PREFLIGHT_OBSERVATION_CHANGED" },
  { state: "preflight-refused", code: "PREFLIGHT_TIMEOUT", summary: "browser.assets" },
] as const)("emits no claim cause for a $code refusal with reason $reason", refusal => {
  const emitted: unknown[] = [];
  blockedClaimCause({ emit: event => { emitted.push(event); } }, undefined)(new Error("synthetic cause"), refusal);
  assert.deepEqual(emitted, []);
});
