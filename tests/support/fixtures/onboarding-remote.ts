import { I9CreateRemoteRecord as remote } from "../../../src/models/systems/i9/create-remote-record.js";
import { defineTaskContract } from "../../../src/models/task/task-contract.js";

const { id, title, effect, input, output, errorCodes, subject, scenarios, writeSafety, example } = remote;
export const I9CreateRemoteRecord = defineTaskContract({ id, title, effect, input, output, errorCodes, subject, scenarios, writeSafety, example, launch: { state: "live" } });
