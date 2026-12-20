import { ProcessEidResultsInput } from "../../../../models/workflows/process-eid-results/input.js";
import { ReadWorkbookResult } from "../../../../models/processing/workbooks/read-result.js";
import { processEidResultTable } from "./result-table.js";
import { ProcessEidInput } from "../../../../models/workflows/process-eid/input.js";
import { ReadProcessEidRoster } from "../../../../models/workflows/process-eid/read-roster.js";
import { ProcessEidResult } from "../../../../models/workflows/process-eid/result.js";
import { ProcessEidRowInput } from "../../../../models/workflows/process-eid-row/input.js";
import { ProcessEidRowResult } from "../../../../models/workflows/process-eid-row/match-employee.js";
import { WorkflowIdSchema } from "../../../../rules/identity/ids.js";
import { requireFact } from "../../../../workflow-kit/workflow.js";
import { defineStep, inheritStepProof, type WorkflowAuthor, type WorkflowDefinition } from "../../../../workflow-kit/workflow-definition.js";

const group = { key: "roster", label: "Read roster and resolve rows",
  description: "Retain a local roster snapshot, skip assigned IDs and invalid transactions, then account for every eligible row independently.",
  operatorFields: [],
};

function build(author: WorkflowAuthor<typeof ProcessEidInput>) {
  const roster = author.task({ id: "read-roster", step: group, contract: ReadProcessEidRoster, replay: "checkpoint" }, [], ({ input }) => ({ roster: requireFact(input.roster, "read-roster", "input.roster") }));
  const members = author.delegate({ id: "members", label: "Resolve each eligible roster row",
    target: { id: WorkflowIdSchema.parse("process-eid-row"), input: ProcessEidRowInput, result: ProcessEidRowResult },
    edgeId: "process-eid-rows", cardinality: "many", await: "terminal", join: "all-settled",
    policy: { onChildFailed: "allow-partial", cascadeCancel: "cascade", afterChildRetry: "resume-parent", visibility: "inline" },
  }, [roster], { bind: ({ outputs }) => outputs["read-roster"].rows, deriveChildItemId: (_input, identity) => identity.canonicalItemId });
  const workbook = author.delegate({ id: "read-results", label: "Publish captured results",
    target: { id: WorkflowIdSchema.parse("process-eid-results"), input: ProcessEidResultsInput, result: ReadWorkbookResult.output },
    edgeId: "process-eid-results", cardinality: "one", await: "terminal", join: "one",
    when: { kind: "is-true", of: { from: "node", nodeId: "read-roster", path: "hasRows" } },
    policy: { onChildFailed: "fail-parent", cascadeCancel: "cascade", afterChildRetry: "resume-parent", visibility: "hidden-unless-failed" },
  }, [roster, members], {
    bind: ({ outputs }) => ProcessEidResultsInput.parse(processEidResultTable({ roster: outputs["read-roster"], members: [...outputs.members] })),
    deriveChildItemId: (_input, identity) => identity.canonicalItemId,
  });
  return { steps: [[group, [roster, members, workbook]]] as const,
    result: author.result(ProcessEidResult, [roster, members, workbook], ({ outputs }) => ({
      roster: outputs["read-roster"], members: [...outputs.members],
      ...(outputs["read-results"] === undefined ? {} : { workbook: outputs["read-results"].state === "done" ? outputs["read-results"].output : undefined }),
    })),
  };
}

export const processEidRosterDefinition = defineStep({ group, build,
  proof: { id: "process-eid-roster", order: 43, build: (parent: WorkflowDefinition<typeof ProcessEidInput>) => ({
    ...inheritStepProof(parent), code: "pes", label: "Process EID roster", summary: group.description, steps: build,
  }) },
});
