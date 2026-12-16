import { personLookupDescriptor } from "../../../registered-workflows.js";
import { sectionResponse } from "../../../../fixtures/dashboard/run-detail/section-wire.js";
import { deriveSchemaHash } from "../../../../../../src/models/validation/schema-bound-value.js";
import { ContractFieldPathSchema } from "../../../../../../src/models/task/task-contract.js";
import { NodeIdSchema } from "../../../../../../src/rules/identity/ids.js";
import type * as FixtureIdentityTypes from "../../../../fixtures/dashboard/fixture-identity.js";
import type * as FixtureQueueTypes from "../../../../fixtures/dashboard/fixture-queue.js";

type DataEntrySeed = Readonly<{
  label: string;
  valueRedacted: string;
  fieldPath: string;
  observedAt?: string;
  source?: "live" | "derived" | "operator";
  correctedAt?: string;
  origin?: Readonly<{ step: string; dir: "read" | "write"; system?: string }>;
}>;
type Setup = {
  at: typeof FixtureIdentityTypes.at;
  CONTRACT_FINGERPRINT: typeof FixtureIdentityTypes.CONTRACT_FINGERPRINT;
  uuidOf: typeof FixtureIdentityTypes.uuidOf;
  FIXTURE_IDS: typeof FixtureQueueTypes.FIXTURE_IDS;
};

function dateOutputHash() {
  const dateNode = personLookupDescriptor.nodes.find((node) => node.id === "crm-dates");

  if (dateNode === undefined || dateNode.kind !== "task" || !("uses" in dateNode)) {
    throw new Error("the Context Data fixture requires the registered CRM dates output schema");
  }

  const DATE_OUTPUT_SCHEMA_HASH = deriveSchemaHash(dateNode.uses.output, "output");
  return DATE_OUTPUT_SCHEMA_HASH;
}

function sectionsOf({ at, CONTRACT_FINGERPRINT, uuidOf }: Setup, DATE_OUTPUT_SCHEMA_HASH: ReturnType<typeof dateOutputHash>, seed: number, entries: readonly DataEntrySeed[]) {
  const runId = uuidOf(seed);
  return Object.freeze({
    "context-data": sectionResponse({
      section: "context-data",
      payload: {
        runId,
        state: "available",
        entries: entries.map((entry) => ({
          label: entry.label,
          valueRedacted: entry.valueRedacted,
          coordinate: {
            nodeId: NodeIdSchema.parse("crm-dates"),
            fieldPath: ContractFieldPathSchema.parse(entry.fieldPath),
          },
          checkpoint: {
            state: "present",
            runId,
            attempt: 1,
            claimGeneration: 1,
            descriptorVersion: personLookupDescriptor.version,
            contractFingerprint: CONTRACT_FINGERPRINT,
            schemaHash: DATE_OUTPUT_SCHEMA_HASH,
            writtenAt: at(52),
          },
          valueState: "present",
          ...(entry.observedAt === undefined ? {} : { observedAt: entry.observedAt }),
          ...(entry.source === undefined ? {} : { source: entry.source }),
          ...(entry.correctedAt === undefined ? {} : { correctedAt: entry.correctedAt }),
          ...(entry.origin === undefined ? {} : { origin: {
            nodeId: NodeIdSchema.parse("crm-dates"),
            step: entry.origin.step,
            dir: entry.origin.dir,
            ...(entry.origin.system === undefined ? {} : { system: entry.origin.system }),
          } }),
        })),
      },
    }),
    "context-attempts": sectionResponse({
      section: "context-attempts",
      payload: { runId, entries: [{ label: "Attempt 1", valueRedacted: `${at(30)} · this attempt` }] },
    }),
  });
}

function queuedEntries({ at }: Setup): DataEntrySeed[] {
  return [
    {
      label: "Starts on",
      valueRedacted: "2026-07-15",
      fieldPath: "startsOn.value",
      observedAt: at(51),
      source: "live",
      origin: { step: "CRM dates", dir: "read", system: "crm" },
    },
    {
      label: "Invited on",
      valueRedacted: "2026-06-01",
      fieldPath: "invitedOn.value",
      observedAt: at(50),
      source: "operator",
      correctedAt: at(50),
      origin: { step: "CRM dates", dir: "read", system: "crm" },
    },
  ];
}

export function createContextDataSetup(setup: Setup) {
  const { at, FIXTURE_IDS } = setup;
  const hash = dateOutputHash();
  const FIXTURE_CONTEXT_DATA_SECTIONS = Object.freeze({
    [FIXTURE_IDS.queuedRun]: sectionsOf(setup, hash, 1, queuedEntries(setup)),
    [FIXTURE_IDS.runningRun]: sectionsOf(setup, hash, 2, [
      { label: "Selection", valueRedacted: "exact-match", fieldPath: "startsOn.value" },
      { label: "Active status", valueRedacted: "pending", fieldPath: "invitedOn.value" },
    ]),
    [FIXTURE_IDS.doneRun]: sectionsOf(setup, hash, 3, [
      { label: "Selection", valueRedacted: "exact-match", fieldPath: "startsOn.value" },
      { label: "Active status", valueRedacted: "active", fieldPath: "invitedOn.value" },
    ]),
    [FIXTURE_IDS.failedRun]: sectionsOf(setup, hash, 4, [
      { label: "Selection", valueRedacted: "exact-match", fieldPath: "startsOn.value" },
      { label: "Active status", valueRedacted: "not-reached", fieldPath: "invitedOn.value" },
    ]),
    [FIXTURE_IDS.openGateRun]: sectionsOf(setup, hash, 5, [
      { label: "Selection", valueRedacted: "ambiguous (2 candidates)", fieldPath: "startsOn.value" },
      { label: "Active status", valueRedacted: "pending", fieldPath: "invitedOn.value" },
    ]),
    [FIXTURE_IDS.gateNameMismatchRun]: sectionsOf(setup, hash, 44, [
      { label: "Selection", valueRedacted: "name mismatch", fieldPath: "startsOn.value" },
      { label: "Active status", valueRedacted: "pending", fieldPath: "invitedOn.value" },
    ]),
    [FIXTURE_IDS.parkedRun]: sectionsOf(setup, hash, 6, [
      { label: "Selection", valueRedacted: "exact-match", fieldPath: "startsOn.value", observedAt: at(44), source: "live" },
      { label: "Termination reason", valueRedacted: "Resign - No Reason Given", fieldPath: "invitedOn.value", observedAt: at(44), source: "derived" },
    ]),
    [FIXTURE_IDS.memberRun]: sectionsOf(setup, hash, 31, [
      { label: "Selection", valueRedacted: "exact-match", fieldPath: "startsOn.value" },
      { label: "Active status", valueRedacted: "active", fieldPath: "invitedOn.value" },
    ]),
    [FIXTURE_IDS.groupOf13]: sectionsOf(setup, hash, 70, [
      { label: "Selection", valueRedacted: "13 members", fieldPath: "startsOn.value" },
      { label: "Active status", valueRedacted: "mixed", fieldPath: "invitedOn.value" },
    ]),
  });

  return { FIXTURE_CONTEXT_DATA_SECTIONS };
}
