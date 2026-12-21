import { deepFreeze } from "../../../../rules/validation/immutability.js";
import { open, privateHr, population, taskOutput, workflowResult, writeProof } from "./row-builders.js";
import type { EvidenceValueScope } from "../../evidence-classification.js";

function target(scope: EvidenceValueScope, prefix: string) {
  return [...open(scope, `${prefix}document.bytes`, `${prefix}document.mediaType`),
    ...privateHr(scope, `${prefix}document.id`, `${prefix}document.sha256`, `${prefix}fileName`)];
}
function proof(scope: EvidenceValueScope, prefix: string) {
  return [...privateHr(scope, `${prefix}ticketNumber`, `${prefix}attachment.ticketNumber`,
    `${prefix}attachment.id`, `${prefix}attachment.sha256`, `${prefix}attachment.fileName`,
    `${prefix}submission.ticketNumber`, `${prefix}submission.bindingDigest`),
    ...open(scope, `${prefix}attachment.bytes`, `${prefix}attachment.mediaType`)];
}
const probe = taskOutput("servicenow/match-inquiry");

export const inquiryRows: readonly unknown[] = deepFreeze([
  ...["workflow:oath-upload/read-signers", "servicenow/read-attachment", "servicenow/stage-inquiry"].flatMap(id => target(taskOutput(id), "")),
  ...open(taskOutput("servicenow/stage-inquiry"), "stagedPageState"),
  ...proof(taskOutput("servicenow/submit-inquiry"), ""), ...proof(writeProof("servicenow/submit-inquiry"), ""),
  ...proof(probe, "proof."), ...open(probe, "state", "reason", "matches", "observedAt", "evidence.source", "evidence.sourceState", "evidence.observedAt"),
  ...population(probe, "evidence"), ...privateHr(probe, "queryDigest", "evidence.idempotencyKeyDigest", "evidence.queryDigest", "evidence.evidenceRef"),
  ...["oath-upload", "oath-upload-inquiry"].flatMap(id => [...open(workflowResult(id), "disposition"), ...proof(workflowResult(id), "proof.")]),
]);
