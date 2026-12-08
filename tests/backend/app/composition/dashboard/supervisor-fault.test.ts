import assert from "node:assert/strict";
import { it } from "vitest";
import { supervisorFaultMessage } from "../../../../../src/backend/app/composition/dashboard/supervisor-fault.js";
import { WorkerPoolError } from "../../../../../src/backend/runtime/workers/worker-pool.js";
import { PreflightRunnerTimeoutError } from "../../../../../src/models/preflight/preflight.js";
import { PreflightCheckIdSchema } from "../../../../../src/models/preflight/preflight-contract.js";
import { PreflightAdmissionRefusal } from "../../../../../src/rules/preflight/preflight-admission.js";

const ORIGIN = { workerId: "worker-7" };
const TIMED_OUT = new PreflightRunnerTimeoutError(PreflightCheckIdSchema.parse("authority.health"), 10_000);
const REFUSED = new PreflightAdmissionRefusal("unavailable", "Preflight detectors could not verify readiness.", { cause: TIMED_OUT });

it.each([
  ["no origin and no timeout", new Error("supervisor failed"), undefined, undefined],
  ["an origin alone", new Error("supervisor failed"), ORIGIN, "workerId=worker-7"],
  ["an origin with its own pid", new Error("supervisor failed"), { ...ORIGIN, pid: 41 }, "workerId=worker-7 pid=41"],
  ["a pool error's pid and field", new WorkerPoolError("WORKER_TARGET_STALE", { detail: { pid: 52, field: "slot" } }), ORIGIN, "workerId=worker-7 pid=52 field=slot"],
  ["a launch preflight timeout", REFUSED, ORIGIN, "workerId=worker-7 check=authority.health"],
  ["a timeout inside an aggregate without an origin", new AggregateError([new Error("detector failed"), TIMED_OUT]), undefined, "check=authority.health"],
  ["a pool error caused by a refused launch", new WorkerPoolError("WORKER_TARGET_STALE", { cause: REFUSED, detail: { pid: 52 } }), ORIGIN,
    "workerId=worker-7 pid=52 check=authority.health"],
])("describes a supervisor fault with %s", (_title, error, origin, expected) => {
  assert.equal(supervisorFaultMessage(error, origin), expected);
});
