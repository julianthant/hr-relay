import { expect, it } from "vitest";
import {
  parseWorkerArguments,
  WorkerLaunchUncertainError,
  WorkerLaunchUncertainReportSchema,
  type WorkerCliArguments,
} from "../../../../src/backend/app/composition/worker-compose.js";
import { UUID_5, UUID_6 } from "../../../support/fixtures/phase1c-contract-fixtures.js";

it("reports an uncertain launch with held custody and keeps the underlying error out of the report", () => {
  const args: WorkerCliArguments = parseWorkerArguments([
    "person-lookup", "--pool-index", "2", "--worker-id", "person-lookup-worker-17", "--ordinal", "17",
    "--launch-command-id", UUID_5, "--profile-id", UUID_6, "--session-generation", "3",
  ]);
  if (args.launch === undefined) throw new Error("expected a worker launch");
  const cause = new Error("launch failed");
  const error = new WorkerLaunchUncertainError(args.launch.workerId, args.workflowId, [cause]);

  expect(error.cause).toBe(cause);
  expect(WorkerLaunchUncertainReportSchema.parse(error.report)).toEqual({
    state: "launch-uncertain", custody: "held", workerId: "person-lookup-worker-17", workflowId: "person-lookup",
  });
  expect(WorkerLaunchUncertainReportSchema.safeParse({ ...error.report, cause }).success).toBe(false);
  expect(WorkerLaunchUncertainReportSchema.safeParse({ ...error.report, custody: "released" }).success).toBe(false);
});
