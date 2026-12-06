import assert from "node:assert/strict";
import { it } from "vitest";
import { preflightSessionFactory } from "../../../../src/backend/app/preflight/worker-admission.js";
import type { RuntimePreflight } from "../../../../src/backend/app/preflight/runtime-admission.js";
import type { PreflightAdmissionScope } from "../../../../src/rules/preflight/preflight-admission.js";
import type { WorkerBrowserSessionFactory } from "../../../../src/workflow-kit/session.js";

const unused = async (): Promise<never> => { throw new Error("not reached"); };

it.each([true, false, undefined])("keeps the shared browser host flag (%s) that worker close proofs are judged by", shared => {
  const factory: WorkerBrowserSessionFactory = { open: unused, probeProfile: unused, ...(shared === undefined ? {} : { sharedBrowserHost: shared }) };
  const wrapped = preflightSessionFactory(factory, {} as RuntimePreflight, {} as PreflightAdmissionScope);
  assert.equal(wrapped.sharedBrowserHost, shared);
});
