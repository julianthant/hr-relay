import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { sourceLabel } from "../../../../src/dashboard/surfaces/intake/intake-model.js";
import { rerunIdentifierFacts, rerunMembershipDetailFacts, rerunStage } from "../../../../src/dashboard/surfaces/intake/intake-rerun-model.js";
import {
  abbreviated, manifestFacts, manifestIdentifierFacts, manifestRowDetailFacts, manifestStage,
} from "../../../../src/dashboard/surfaces/intake/intake-stage-model.js";
import { IntakeSessionWireSchema, type IntakeSessionWire } from "../../../../src/models/intake/wire.js";
import { FIXTURE_INTAKE_RERUN, FIXTURE_INTAKE_VALIDATED } from "../../../support/fixtures/dashboard/fixture-intake.js";

const MANIFEST_ID = "3f2a9c14-77b8-4d6e-9a01-5c8e2b4f6a90";
const MANIFEST_CREATED_AT = "2026-08-21T18:30:00.000Z";
const MANIFEST_TOTALS = {
  sourceRows: 5,
  valid: 3,
  rejected: 1,
  rejectionEvents: 1,
  excluded: 1,
  corrected: 1,
};
const TERMINAL_MANIFEST = {
  manifestId: MANIFEST_ID,
  mappingFingerprint: FIXTURE_INTAKE_VALIDATED.artifact.sha256,
  mappingSnapshotHash: FIXTURE_INTAKE_VALIDATED.artifact.sha256,
  intakeProjectionFingerprint: FIXTURE_INTAKE_VALIDATED.artifact.sha256,
  workflowContractFingerprint: FIXTURE_INTAKE_VALIDATED.artifact.sha256,
  canonicalInputSchemaHash: FIXTURE_INTAKE_VALIDATED.artifact.sha256,
  createdAt: MANIFEST_CREATED_AT,
  totals: MANIFEST_TOTALS,
  sourceRowDispositions: [
    { sourceRow: 1, disposition: "valid", itemId: "11111111-1111-4111-8111-111111111111", currentRejectIds: [] },
    { sourceRow: 2, disposition: "valid", itemId: "22222222-2222-4222-8222-222222222222", currentRejectIds: [] },
    { sourceRow: 3, disposition: "valid", itemId: "33333333-3333-4333-8333-333333333333", currentRejectIds: [] },
    {
      sourceRow: 4,
      disposition: "rejected",
      currentRejectIds: ["44444444-4444-4444-8444-444444444444"],
    },
    { sourceRow: 5, disposition: "excluded", currentRejectIds: [] },
  ],
  validRows: [
    {
      sourceRow: 1,
      itemId: "11111111-1111-4111-8111-111111111111",
      inputHash: FIXTURE_INTAKE_VALIDATED.artifact.sha256,
      parsedInput: { emplId: "10456712" },
    },
    {
      sourceRow: 2,
      itemId: "22222222-2222-4222-8222-222222222222",
      inputHash: FIXTURE_INTAKE_VALIDATED.artifact.sha256,
      parsedInput: { emplId: "10998801" },
    },
    {
      sourceRow: 3,
      itemId: "33333333-3333-4333-8333-333333333333",
      inputHash: FIXTURE_INTAKE_VALIDATED.artifact.sha256,
      parsedInput: { emplId: "10123456" },
    },
  ],
};

describe("the manifest block, from the wire and nowhere else", () => {

  const enqueued: IntakeSessionWire = IntakeSessionWireSchema.parse({
    ...FIXTURE_INTAKE_VALIDATED,
    state: "enqueued",
    intakeManifestId: MANIFEST_ID,
    manifest: TERMINAL_MANIFEST,
    rerun: {
      intakeManifestId: MANIFEST_ID,
      createdAt: MANIFEST_CREATED_AT,
      totals: MANIFEST_TOTALS,
      diff: { kind: "same-plan" },
    },
  });

  it("draws the source with its digest, terminal fingerprints, artifact and the manifest's own instant", () => {
    const keys = manifestFacts(enqueued).map((fact) => fact.key);
    assert.deepEqual(keys, [
      "plan id",
      "source",
      "artifact",
      "mapping version",
      "mapping snapshot",
      "mappable fields",
      "workflow contract",
      "input schema",
      "created",
      "totals",
    ]);
    const source = manifestFacts(enqueued).find((fact) => fact.key === "source");
    assert.equal(source?.value, `${sourceLabel(enqueued)} · sha ${enqueued.artifact.sha256.slice(0, 12)}`);
    assert.equal(manifestFacts(enqueued).find((fact) => fact.key === "artifact")?.value, abbreviated(enqueued.artifact.id));
  });

  it("keeps each full opaque identifier available behind the dense manifest rows", () => {
    assert.deepEqual(manifestIdentifierFacts(enqueued), [
      { key: "plan id", value: MANIFEST_ID },
      { key: "source sha256", value: enqueued.artifact.sha256 },
      { key: "artifact id", value: enqueued.artifact.id },
      { key: "mapping version", value: enqueued.manifest?.mappingFingerprint },
      { key: "mapping snapshot", value: enqueued.manifest?.mappingSnapshotHash },
      { key: "mappable fields", value: enqueued.manifest?.intakeProjectionFingerprint },
      { key: "workflow contract", value: enqueued.manifest?.workflowContractFingerprint },
      { key: "input schema", value: enqueued.manifest?.canonicalInputSchemaHash },
    ]);
  });

  it("reads `created` off the MANIFEST, never off the upload that preceded it", () => {
    const shifted: IntakeSessionWire = IntakeSessionWireSchema.parse({
      ...enqueued,
      createdAt: "2020-01-01T00:00:00.000Z",
    });
    const created = manifestFacts(shifted).find((fact) => fact.key === "created");
    assert.ok(created !== undefined);
    assert.equal(created.value, manifestFacts(enqueued).find((fact) => fact.key === "created")?.value);
  });

  it("keeps the terminal creation instant when the prior-rerun view is absent", () => {
    const withoutRerun: IntakeSessionWire = { ...enqueued, rerun: undefined };
    const keys = manifestFacts(withoutRerun).map((fact) => fact.key);
    assert.ok(keys.includes("created"));
    assert.equal(
      manifestFacts(withoutRerun).find((fact) => fact.key === "created")?.value,
      manifestFacts(enqueued).find((fact) => fact.key === "created")?.value,
    );
  });

  it("names a file without enqueue history as predating that field", () => {
    const unnamed: IntakeSessionWire = { ...enqueued, sourceName: undefined };
    const source = manifestFacts(unnamed).find((fact) => fact.key === "source");
    assert.ok(source !== undefined);
    assert.ok(source.value.startsWith("(this session predates file names) · sha "), source.value);
  });
});

describe("a manifest identity is reserved before it is committed", () => {
  it("says reserved, never committed, while a validated session holds its preflight identity", () => {
    const reserved: IntakeSessionWire = IntakeSessionWireSchema.parse({
      ...FIXTURE_INTAKE_VALIDATED,
      reservedManifestId: MANIFEST_ID,
    });

    assert.deepEqual(manifestStage(reserved), {
      kind: "reserved",
      manifestId: MANIFEST_ID,
    });
  });

  it("names the absent legacy arm instead of inventing a manifest identity", () => {
    assert.deepEqual(manifestStage(FIXTURE_INTAKE_VALIDATED), { kind: "unavailable" });
  });
});

describe("a terminal manifest is rendered from its terminal projection", () => {
  const enqueued: IntakeSessionWire = IntakeSessionWireSchema.parse({
    ...FIXTURE_INTAKE_VALIDATED,
    state: "enqueued",
    reservedManifestId: MANIFEST_ID,
    intakeManifestId: MANIFEST_ID,
    manifest: TERMINAL_MANIFEST,
    rerun: {
      intakeManifestId: MANIFEST_ID,
      createdAt: MANIFEST_CREATED_AT,
      totals: MANIFEST_TOTALS,
      diff: { kind: "same-plan" },
    },
  });

  it("keeps the committed id, all fingerprints, derived totals and disposition rows together", () => {
    const stage = manifestStage(enqueued);
    assert.equal(stage.kind, "terminal");
    if (stage.kind !== "terminal") return;

    assert.deepEqual(stage.facts.map((fact) => fact.key), [
      "plan id",
      "source",
      "artifact",
      "mapping version",
      "mapping snapshot",
      "mappable fields",
      "workflow contract",
      "input schema",
      "created",
      "totals",
    ]);
    assert.equal(stage.facts[0]?.value, abbreviated(MANIFEST_ID));
    assert.equal(stage.facts.at(-1)?.value, "5 rows · 3 valid · 1 rejected · 1 excluded · 1 corrected");
    assert.deepEqual(stage.rows.map((row) => [row.sourceRow, row.disposition, row.itemId, row.inputHash, row.parsedInput]), [
      [1, "valid", "11111111-1111-4111-8111-111111111111", FIXTURE_INTAKE_VALIDATED.artifact.sha256, "emplId=10456712"],
      [2, "valid", "22222222-2222-4222-8222-222222222222", FIXTURE_INTAKE_VALIDATED.artifact.sha256, "emplId=10998801"],
      [3, "valid", "33333333-3333-4333-8333-333333333333", FIXTURE_INTAKE_VALIDATED.artifact.sha256, "emplId=10123456"],
      [4, "rejected", undefined, undefined, "rejects: 44444444…"],
      [5, "excluded", undefined, undefined, "—"],
    ]);
  });

  it("keeps a valid row's full evidence available to its detail disclosure", () => {
    const stage = manifestStage(enqueued);
    assert.equal(stage.kind, "terminal");
    if (stage.kind !== "terminal") return;
    const row = stage.rows[0];
    assert.ok(row !== undefined);

    assert.deepEqual(manifestRowDetailFacts(row), [
      { key: "item id", value: "11111111-1111-4111-8111-111111111111" },
      { key: "input hash", value: FIXTURE_INTAKE_VALIDATED.artifact.sha256 },
      { key: "parsed input", value: "emplId=10456712" },
    ]);
  });
});

describe("rerun is a named absence, or its exact changed evidence", () => {
  it("keeps a source with no earlier manifest as an explicit empty state", () => {
    assert.deepEqual(rerunStage(FIXTURE_INTAKE_VALIDATED), { kind: "none" });
  });

  it("preserves axes, membership, and hash-only changed inputs without exposing parsed values", () => {
    const changed: IntakeSessionWire = IntakeSessionWireSchema.parse({
      ...FIXTURE_INTAKE_VALIDATED,
      reservedManifestId: MANIFEST_ID,
      rerun: {
        intakeManifestId: MANIFEST_ID,
        createdAt: MANIFEST_CREATED_AT,
        totals: MANIFEST_TOTALS,
        diff: {
          kind: "changed",
          changes: [{ what: "mapping", was: "a".repeat(64), now: "b".repeat(64) }],
          added: [TERMINAL_MANIFEST.validRows[0]],
          removed: [TERMINAL_MANIFEST.validRows[1]],
          changedInputs: [{
            itemId: TERMINAL_MANIFEST.validRows[2]?.itemId ?? "33333333-3333-4333-8333-333333333333",
            beforeInputHash: "c".repeat(64),
            afterInputHash: "d".repeat(64),
          }],
        },
      },
    });
    const stage = rerunStage(changed);
    assert.equal(stage.kind, "changed");
    if (stage.kind !== "changed") return;

    assert.deepEqual(stage.axes, [{ label: "the mapping", was: "a".repeat(64), now: "b".repeat(64) }]);
    assert.deepEqual(stage.added.map((row) => row.itemId), ["11111111-1111-4111-8111-111111111111"]);
    assert.deepEqual(stage.removed.map((row) => row.itemId), ["22222222-2222-4222-8222-222222222222"]);
    assert.deepEqual(stage.changedInputs, [{
      itemId: "33333333-3333-4333-8333-333333333333",
      beforeInputHash: "c".repeat(64),
      afterInputHash: "d".repeat(64),
    }]);
    assert.equal(JSON.stringify(stage.changedInputs).includes("emplId"), false);
  });

  it("keeps the full prior manifest and changed-axis hashes in one detail disclosure", () => {
    const stage = rerunStage(FIXTURE_INTAKE_RERUN);
    assert.equal(stage.kind, "changed");
    if (stage.kind !== "changed") return;

    assert.deepEqual(rerunIdentifierFacts(stage), [
      { key: "prior manifest id", value: "7b92095b-bb90-4ca2-b373-8402790fb7f8" },
      { key: "the mapping — previous", value: "a".repeat(64) },
      { key: "the mapping — current", value: "b".repeat(64) },
    ]);
  });

  it("keeps each membership input hash whole behind its compact row", () => {
    const stage = rerunStage(FIXTURE_INTAKE_RERUN);
    assert.equal(stage.kind, "changed");
    if (stage.kind !== "changed") return;
    const row = stage.added[0];
    assert.ok(row !== undefined);

    assert.deepEqual(rerunMembershipDetailFacts(row), [
      { key: "item id", value: row.itemId },
      { key: "input hash", value: row.inputHash },
    ]);
  });
});
