import { FailureFingerprintSchema } from "../identity/ids.js";
import { sha256Hex } from "../validation/sha256.js";

export function deriveFailureFingerprint(input: Readonly<{
  workflowId: string;
  nodeId?: string;
  taskId?: string;
  code: string;
}>): string {
  const nodePart = input.nodeId === undefined ? "absent-node" : input.nodeId;
  const taskPart = input.taskId === undefined ? "absent-task" : input.taskId;
  return FailureFingerprintSchema.parse(sha256Hex(
    `hrauto:failure-class:v1\0${input.workflowId}\0${nodePart}\0${taskPart}\0${input.code}`,
  ));
}
