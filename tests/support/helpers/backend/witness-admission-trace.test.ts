import assert from "node:assert/strict";
import { it } from "vitest";
import { RuntimeCustodyUncertainError } from "../../../../src/backend/storage/maintenance/startup-person-stores.js";
import { AuthoritySourceClosureUnprovedError } from "../../../../src/backend/storage/source-closure.js";
import { isWitnessAdmissionRefusal } from "./witness-admission-trace.js";

function witnessFailures(exitCause?: Error): readonly Error[] {
  const exit = Object.assign(new Error("witness-write-exit-code-1", { cause: exitCause }), { code: "WITNESS_WRITE_EXIT_CODE_1" });
  return [new Error("witness-write-admission-release-unproved"), new Error("witness-write-admission-exited", { cause: exit }),
    new Error("health-observation-stopped")];
}

function shutdownFailure(failures: readonly Error[] = witnessFailures(), extra?: Error) {
  const closure = new AuthoritySourceClosureUnprovedError(failures);
  const producers = extra === undefined ? [closure] : [closure, extra];
  return new RuntimeCustodyUncertainError([new RuntimeCustodyUncertainError([new RuntimeCustodyUncertainError(producers)])]);
}

it("accepts only the injected pre-Ready shutdown refusal chain", () => {
  const independent = new Error("Synthetic read lane closure failure");
  assert.equal(isWitnessAdmissionRefusal(shutdownFailure()), true);
  assert.equal(isWitnessAdmissionRefusal(shutdownFailure(witnessFailures(), independent)), false);
  assert.equal(isWitnessAdmissionRefusal(shutdownFailure([...witnessFailures(), independent])), false);
  assert.equal(isWitnessAdmissionRefusal(shutdownFailure(witnessFailures(independent))), false);
  assert.equal(isWitnessAdmissionRefusal(shutdownFailure(witnessFailures().slice(0, 2))), false);
});
