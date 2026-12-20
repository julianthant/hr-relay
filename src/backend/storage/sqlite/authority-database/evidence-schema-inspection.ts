import { createHash } from "node:crypto";
import { join } from "node:path";
import { RunResultRecordSchema } from "../../../../models/run/result.js";
import type { EvidenceSchemaConversion } from "../../../../models/storage/evidence-schema-admission.js";
import { RunCheckpointRecordSchema, type RunCheckpointRecord } from "../../../../models/workflow/checkpoint.js";
import { GateResultRecordSchema } from "../../../../models/workflow/gates.js";
import { canonicalJsonStringify } from "../../../../rules/validation/canonical-json.js";
import { sha256Hex } from "../../../../rules/validation/sha256.js";
import { DelegationManifestSchema } from "../../../../rules/workflow/dependencies.js";
import { WriteIntentRecordSchema } from "../../../../rules/write-safety/write-safety.js";
import type { AnyWorkflowDescriptor } from "../../../../workflow-kit/workflow.js";
import type { RuntimeAdmission } from "../../admission/admission.js";
import { readIntPragma } from "../authority-connection.js";
import { inspectServingImage } from "../authority-run-damage.js";
import { verifiedEvidenceSchemaRecords } from "../authority-upgrades.js";
import { collectEvidenceSchemaAdmissions } from "../evidence-schema-upgrade.js";
import { admittedDamage, CheckpointDigestMismatch, nativeOrdinaryRecordFromRow } from "../native-record-row.js";
import { withAuthorityDatabaseReadOnly } from "../readonly-authority-snapshot.js";
import { runRecordFromRow } from "../run-record-row.js";

type ReadDatabase = Parameters<Parameters<typeof withAuthorityDatabaseReadOnly>[2]>[0];
type ProvedPlans = Readonly<{ proved(database: ReadDatabase, descriptors: string): boolean; note(database: ReadDatabase, descriptors: string): void }>;

const EVIDENCE_PLAN_INPUTS = [
  "SELECT * FROM runs ORDER BY rowid",
  "SELECT * FROM write_intents ORDER BY rowid",
  "SELECT * FROM run_results ORDER BY rowid",
  "SELECT * FROM gate_results ORDER BY rowid",
  "SELECT * FROM run_delegations ORDER BY rowid",
  "SELECT * FROM run_checkpoints ORDER BY rowid",
  "SELECT * FROM database_upgrades ORDER BY rowid",
] as const;

function inputValue(value: unknown): unknown {
  return value instanceof Uint8Array ? { bytes: createHash("sha256").update(value).digest("hex") } : value;
}

export function evidencePlanInputs(database: ReadDatabase): string {
  const digest = createHash("sha256").update(canonicalJsonStringify(readIntPragma(database, "user_version")));
  for (const query of EVIDENCE_PLAN_INPUTS) {
    digest.update(canonicalJsonStringify(query));
    for (const row of database.prepare(query).iterate()) {
      digest.update(canonicalJsonStringify(Object.fromEntries(Object.entries(row).map(([key, value]) => [key, inputValue(value)]))));
    }
  }
  return digest.digest("hex");
}

function planCheckpoints(database: ReadDatabase) {
  const damage = admittedDamage(database);
  const checkpoints: RunCheckpointRecord[] = [];
  for (const row of database.prepare("SELECT * FROM run_checkpoints ORDER BY run_id,node_id").all()) {
    try { checkpoints.push(RunCheckpointRecordSchema.parse(nativeOrdinaryRecordFromRow("run_checkpoints", row))); }
    catch (error) {
      if (!(error instanceof CheckpointDigestMismatch) || !damage?.rows.has(canonicalJsonStringify(error.owner))) throw error;
    }
  }
  return checkpoints;
}

export function inspectEvidenceSchemaUpgrade(admission: RuntimeAdmission, descriptors: readonly AnyWorkflowDescriptor[], plans?: ProvedPlans) {
  admission.upgrade.assertStoppedProtectedSettingsUpgrade();
  return withAuthorityDatabaseReadOnly(admission, join(admission.stateRoot, "state.db"), database => {
    const inspection = inspectServingImage(database), damage = admittedDamage(database);
    const descriptorSet = sha256Hex(canonicalJsonStringify(descriptors.map(descriptor => [descriptor.id, descriptor.contractFingerprint]).toSorted()));
    if (!damage && plans?.proved(database, descriptorSet) === true) {
      const proved = verifiedEvidenceSchemaRecords(database, admission, { installationId: inspection.installationId, profileId: inspection.profileId });
      const none: EvidenceSchemaConversion[] = [];
      return { inspection, records: [...proved.values()], pending: none };
    }
    const plan = collectEvidenceSchemaAdmissions({ descriptors,
      runs: database.prepare("SELECT * FROM runs ORDER BY id").all().map(runRecordFromRow),
      writes: database.prepare("SELECT * FROM write_intents ORDER BY id").all().map(row => WriteIntentRecordSchema.parse(nativeOrdinaryRecordFromRow("write_intents", row))),
      results: database.prepare("SELECT * FROM run_results ORDER BY run_id").all().map(row => RunResultRecordSchema.parse(nativeOrdinaryRecordFromRow("run_results", row))),
      gates: database.prepare("SELECT * FROM gate_results ORDER BY run_id,node_id").all().map(row => GateResultRecordSchema.parse(nativeOrdinaryRecordFromRow("gate_results", row))),
      delegations: database.prepare("SELECT * FROM run_delegations ORDER BY id").all().map(row => DelegationManifestSchema.parse(nativeOrdinaryRecordFromRow("run_delegations", row))),
      checkpoints: planCheckpoints(database) });
    const records = verifiedEvidenceSchemaRecords(database, admission, { installationId: inspection.installationId, profileId: inspection.profileId });
    const pending: EvidenceSchemaConversion[] = [];
    const recorded = (id: EvidenceSchemaConversion["id"], fresh: readonly unknown[], entries: (conversion: EvidenceSchemaConversion) => readonly unknown[]) => {
      const record = records.get(id);
      if (record === undefined) return fresh.length === 0;
      const existing = entries(record.evidenceSchemas).map(entry => canonicalJsonStringify(entry));
      if (fresh.some(entry => !existing.includes(canonicalJsonStringify(entry)))) throw new Error("evidence-schema-conversion-source-changed");
      return true;
    };
    const binding = { installationId: admission.profileBinding.installationId, profileId: admission.profileBinding.profileId };
    if (!recorded("profile-name-domain", plan.admissions, conversion => conversion.id === "profile-name-domain" ? conversion.admissions : []))
      pending.push({ id: "profile-name-domain", ...binding, admissions: [...plan.admissions] });
    if (!recorded("retired-input-generation", plan.retirements, conversion => conversion.id === "retired-input-generation" ? conversion.retirements : []))
      pending.push({ id: "retired-input-generation", ...binding, retirements: [...plan.retirements] });
    if (damage && pending.length) throw new Error("checkpoint-damage-conversion-pending");
    if (!damage && pending.length === 0) plans?.note(database, descriptorSet);
    return { inspection, records: [...records.values()], pending };
  });
}
