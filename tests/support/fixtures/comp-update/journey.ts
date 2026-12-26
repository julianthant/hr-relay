import { compileWorkflow, composeWorkflowModule } from "../../../../src/workflow-kit/workflow-definition.js";
import { compensationWorkflow } from "../../../../src/workflows/comp-update/workflow.js";
import { sessionFactoryHarness } from "../../helpers/phase1f-executor-harness.js";
import { compensationExecutorFixture } from "./executor.js";

export function compensationJourney(held: () => Promise<void>, submitted: () => void) {
  const { ucpath, kronos, stores } = compensationExecutorFixture({ preview: true });
  const workflow = composeWorkflowModule(compileWorkflow(compensationWorkflow), stores.stores);
  const sessions = sessionFactoryHarness({
    ucpath: () => ({
      ...ucpath,
      async readCompensationSource() {
        await held();
        return ucpath.readCompensationSource();
      },
      async submitCompensation() {
        submitted();
        throw new Error("Unexpected compensation submit");
      },
    }),
    "new-kronos": () => kronos,
  });
  return { sessions, executionRegistry: { stores, resolve: (id: string) => id === workflow.descriptor.id ? workflow : undefined } };
}
