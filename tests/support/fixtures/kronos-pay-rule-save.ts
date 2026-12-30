import { NewKronosSavePayRule as original } from "../../../src/models/systems/new-kronos/save-pay-rule.js";
import { defineTaskContract } from "../../../src/models/task/task-contract.js";

const { __sealed: _seal, ...contract } = original;
export const NewKronosSavePayRule = defineTaskContract({ ...contract, launch: { state: "live" } });
