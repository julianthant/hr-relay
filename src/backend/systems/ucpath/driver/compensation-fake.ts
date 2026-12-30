import type { CompensationOperations } from "./compensation-operation.js";

export function refuseCompensationOperations(): CompensationOperations {
  const refuse = async (): Promise<never> => { throw new Error("This UCPath fixture has no compensation surface"); };
  return { readCompensationSource: refuse, stageCompensation: refuse, probeCompensation: refuse, submitCompensation: refuse, readCompensationReceipt: refuse };
}
