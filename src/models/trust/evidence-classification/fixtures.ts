import { deepFreeze } from "../../../rules/validation/immutability.js";
import { open, person, taskOutput, workflowInput, workflowResult, writeProof } from "./support/row-builders.js";

export const fixtureRows: readonly unknown[] = deepFreeze([
  ...open(workflowResult("wiring-projection"), "done"),
  { scope: workflowInput("wiring-projection"), path: "name", classification: "direct-identifier", transform: "drop" },
  ...["archive.fileName", "archive.files", "archive.artifact.id"].map(path => ({
    scope: taskOutput("workflow:wiring-projection/read-archive"), path, classification: "direct-identifier", transform: "drop",
  })),
  ...open(taskOutput("workflow:wiring-projection/read-archive"), "archive.artifact.sha256", "archive.artifact.bytes", "archive.artifact.mediaType"),

  /* The write-sequencer's sealed transaction fixture exercises every role
     through the same declaration refusal as production; it has no bypass. */
  ...person(taskOutput("ucpath/read-write-fixture-probe"), "eid"),
  ...open(taskOutput("ucpath/read-write-fixture-probe"), "state"),
  {
    scope: taskOutput("ucpath/read-write-fixture-probe"),
    path: "secretCanary",
    classification: "secret",
    transform: "drop",
  },
  ...open(taskOutput("ucpath/fill-write-fixture"), "staged", "stagedPageState"),
  ...open(taskOutput("ucpath/submit-write-fixture"), "preClickPageState", "transactionId"),
  ...open(taskOutput("ucpath/save-write-fixture"), "preClickPageState", "transactionId"),
  ...open(writeProof("ucpath/submit-write-fixture"), "transactionId"),
  ...open(writeProof("ucpath/save-write-fixture"), "transactionId"),
  ...person(taskOutput("ucpath/read-write-fixture-verify"), "eid"),
  ...open(taskOutput("ucpath/read-write-fixture-verify"), "state"),
]);
