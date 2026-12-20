import type { UcpathCompensationDriver } from "../../../../models/ui/ucpath-compensation.js";

export function refuseCompensationOperations(): UcpathCompensationDriver {
  const refuse = async (): Promise<never> => { throw new Error("This UCPath fixture has no compensation surface"); };
  return { readCompensationSource: refuse, stageCompensation: refuse, probeCompensation: refuse, submitCompensation: refuse, readCompensationReceipt: refuse };
}
