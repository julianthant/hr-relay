import { readSctPayrollTask } from "./tasks/read-sct-payroll.js";
import { stageSctPhaseTask } from "./tasks/stage-sct-phase.js";
import { sctCommits } from "./tasks/save-sct-phase.js";
import { matchSctPhaseTask } from "./tasks/match-sct-phase.js";
import { verifySctPhaseTask } from "./tasks/verify-sct-phase.js";

export const salaryCostTransferTasks = { readSctPayrollTask, stageSctPhaseTask, ...sctCommits, matchSctPhaseTask, verifySctPhaseTask };
