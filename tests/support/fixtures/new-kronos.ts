async function unexpected(): Promise<never> {
  throw new Error("This search and timecard fixture does not allow People operations");
}

export const refusePayRuleOperations = Object.freeze({
  read: unexpected, readPayRules: unexpected, stagePayRule: unexpected, savePayRule: unexpected,
});
