import { VerifySctPhase } from "../../../../models/systems/ucpath/verify-sct-phase.js";
import { defineTask } from "../../../../workflow-kit/task.js";
import { ucpathDriver } from "../driver-declaration.js";
import { matchSctPhaseTask } from "./match-sct-phase.js";

export const verifySctPhaseTask = defineTask(ucpathDriver, VerifySctPhase, matchSctPhaseTask.impl);
