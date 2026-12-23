import { readOathProfileTask } from "./tasks/read-oath-profile.js";
import { matchOathSignatureTask } from "./tasks/match-oath-signature.js";
import { stageOathSignatureTask } from "./tasks/stage-oath-signature.js";
import { saveOathSignatureTask } from "./tasks/save-oath-signature.js";
import { verifyOathSignatureTask } from "./tasks/verify-oath-signature.js";

export const oathTasks = Object.freeze({ readOathProfile: readOathProfileTask, matchOathSignature: matchOathSignatureTask,
  stageOathSignature: stageOathSignatureTask, saveOathSignature: saveOathSignatureTask, verifyOathSignature: verifyOathSignatureTask });
