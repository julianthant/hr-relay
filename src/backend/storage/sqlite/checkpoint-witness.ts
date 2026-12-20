import { z } from "zod";
import { deriveSchemaHash } from "../../../models/validation/schema-bound-value.js";
import { RunCheckpointRecordSchema, checkpointLookupKey } from "../../../models/workflow/checkpoint.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { sha256Hex } from "../../../rules/validation/sha256.js";
import { descriptorRuntimeNodes, type AnyWorkflowDescriptor } from "../../../workflow-kit/workflow.js";
import { inspectNativeAuthority } from "./authority-inspection.js";
import { inspectRunDamage } from "./authority-run-damage.js";
import { admittedDamage } from "./native-record-row.js";
import { advanceRestoreFenceDigest } from "./restore-write-fences.js";

type Database = Parameters<typeof inspectNativeAuthority>[0];
type Row = Readonly<Record<string, unknown>>;
type Proof = ReturnType<typeof advanceRestoreFenceDigest>;
export type ReadDescriptors = () => readonly AnyWorkflowDescriptor[];
const checkpoints = new Set(["run_checkpoints"]);

function projectedRow(row: Row, damaged?: ReadonlySet<string>) {
  const payload = z.string().parse(row.payload_json);
  const record = RunCheckpointRecordSchema.parse(JSON.parse(payload));
  if (canonicalJsonStringify(record) !== payload) return row;
  const output = damaged?.has(checkpointLookupKey(record)) ? row.output_digest
    : sha256Hex(`hrauto:checkpoint-output:v1\0${canonicalJsonStringify(record.output)}`);
  return { ...row, payload_json: canonicalJsonStringify({ ...record, output }) };
}

function checkpointWitness(database: Database, proof: Proof, damaged?: ReadonlySet<string>) {
  if (!proof.sections.some(section => section.name === "run_checkpoints")) return undefined;
  return advanceRestoreFenceDigest(database, checkpoints, proof, row => projectedRow(row, damaged)).digest;
}

export function signedDigests(database: Database, proof = advanceRestoreFenceDigest(database, new Set())) {
  const checkpoints = checkpointWitness(database, proof);
  return { fences: proof.digest, ...(checkpoints && { checkpoints }) };
}

function declaredOutput(row: Row, damaged: ReadonlySet<string>, descriptors: readonly AnyWorkflowDescriptor[]) {
  const record = RunCheckpointRecordSchema.parse(JSON.parse(z.string().parse(row.payload_json)));
  if (!damaged.has(checkpointLookupKey(record))) return row;
  const descriptor = descriptors.find(candidate => candidate.id === record.workflowId);
  const node = descriptor && descriptorRuntimeNodes(descriptor).find(candidate => candidate.id === record.nodeId);
  if (node?.kind !== "task") return row;
  const output = { ...record.output, schemaHash: deriveSchemaHash(node.uses.output, "output") };
  return { ...row, payload_json: canonicalJsonStringify({ ...record, output }) };
}

export function provesCheckpointMismatch(database: Database, prior: { fences: string; checkpoints?: string | undefined },
  descriptors: ReadDescriptors) {
  const checked = inspectRunDamage(database, () => inspectNativeAuthority(database));
  const damage = admittedDamage(database);
  if (checked.kind !== "confined" || !damage || damage.owner.runId !== checked.runId) return false;
  const keys = new Set([...damage.rows.values()].map(owner => checkpointLookupKey(owner)));
  const proof = advanceRestoreFenceDigest(database, new Set());
  const workflows = descriptors();
  const declared = advanceRestoreFenceDigest(database, checkpoints, proof, row => declaredOutput(row, keys, workflows));
  if (declared.digest === prior.fences) return true;
  return prior.checkpoints !== undefined && checkpointWitness(database, proof, keys) === prior.checkpoints;
}
