import { HISTORICAL_WORKBOOK_SCHEMA_HASHES } from "../../../../src/models/dashboard/workbooks-historical.js";
import { DESCRIPTORS } from "../../../../src/backend/app/registries/workflow-registry.js";
import { z } from "zod";
import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { readRerunValues } from "../../../../src/backend/runs/start/rerun-values.js";
import { RunRecordSchema, type RunRecord } from "../../../../src/models/run/record.js";
import { deriveSchemaHash } from "../../../../src/models/validation/schema-bound-value.js";
import { ConfigSnapshotRecordSchema } from "../../../../src/models/config/snapshot.js";
import { sha256Hex } from "../../../../src/rules/validation/sha256.js";
import { canonicalJsonStringify } from "../../../../src/rules/validation/canonical-json.js";
import { defineWorkflowDescriptor } from "../../../../src/workflow-kit/workflow.js";
import { flow } from "../../../../src/workflow-kit/flow.js";
import { sourceBoundReadContract } from "../../../support/fixtures/source-bound-read-fixtures.js";
import { protectedSecretSource } from "../../../support/helpers/protected-secret-source.js";
import { RerunValuesResponseSchema } from "../../../../src/models/dashboard/rerun-values.js";
import { ONBOARDING_INPUT_EXAMPLE, OnboardingCanonicalInput, OnboardingInput } from "../../../../src/models/workflows/onboarding/input.js";
import { workbookInputBinding } from "../../../../src/backend/runs/workbooks.js";
import { bindRunWorkbookReference } from "../../../../src/models/dashboard/workbooks.js";
import { EmergencyContactCanonicalInput } from "../../../../src/models/workflows/emergency-contact/input.js";
import { I9_CHECK_START_EXAMPLE } from "../../../../src/models/workflows/i9-check/start.js";
import { OCR_INPUT_EXAMPLE } from "../../../../src/models/workflows/ocr/input.js";
import { OCR_ROSTER_FIELDS, OCR_ROSTER_TYPE_ID } from "../../../../src/models/workflows/ocr/roster.js";
import { InputRunSurfaceSchema } from "../../../../src/models/workflow/ingress.js";
import { rerunValuesDeps, createRerunValuesTestFixtures, failed, failedLaunch, request } from "../../../support/fixtures/rerun-values-fixtures.js";

const { disposers, launchHarness, harness } = createRerunValuesTestFixtures();

describe("source-bound Rerun value read", () => {
  it("offers supported pre-roster Onboarding values through the trusted reader without rewriting retained input", async () => {
    const h = await harness(); const source = await failed(h);
    const current = DESCRIPTORS.find(entry => entry.id === "onboarding"); assert.ok(current);
    const parser = { split: { kind: "whole-text" }, rules: [{ when: { kind: "pattern", pattern: "email" }, emit: "email" }] };
    const descriptor = defineWorkflowDescriptor({ id: current.id, version: current.version, contractFingerprint: current.contractFingerprint,
      code: current.code, label: current.label, icon: current.icon, category: current.category,
      canonicalInput: OnboardingCanonicalInput, inputSubject: "email", surface: current.surface,
      enqueue: current.enqueue, actions: current.actions, details: [], scenarios: ["source-read/happy"],
      identity: { matchKey: input => input.email.toLowerCase() }, presentation: { title: input => input.email },
      surfaces: { inputRun: InputRunSurfaceSchema.parse({
      placeholder: "Email", parser, typedInput: { modeField: "mode", modeLabel: "Hire mode", initialMode: "new-hire",
        description: "Read retained hire input", controls: [], modes: ["new-hire", "rehire"].map(value => ({
          value, label: value, inputLabel: "Email", placeholder: "Email",
          defaults: [{ field: "postalCodeOverride", value: { kind: "text", text: "92093" } },
            { field: "configuredJobEndDate", value: { kind: "text", text: "06/30/2027" } }],
          parser: { kind: "entries", spec: parser }, display: { kind: "first-present", fields: ["email"] }, identityFields: ["email"],
        })) },
      }) },
      flow: flow(OnboardingInput).step("read", sourceBoundReadContract,
        { dependsOn: [], replay: "checkpoint", bind: () => ({ eid: "10812345" }) })
        .build({ schema: sourceBoundReadContract.output, dependsOn: ["read"], derive: ({ outputs }) => outputs.read }),
    });
    const retainedSchema = z.strictObject({ email: OnboardingInput.shape.email, mode: OnboardingInput.shape.mode,
      postalCodeOverride: OnboardingInput.shape.postalCodeOverride, configuredJobEndDate: OnboardingInput.shape.configuredJobEndDate });
    const value = retainedSchema.parse({ email: ONBOARDING_INPUT_EXAMPLE.email, mode: "rehire",
      postalCodeOverride: "92093", configuredJobEndDate: "06/30/2027" });
    const { sessionId: _sessionId, completion: _completion, ...withoutSession } = source;
    const run = RunRecordSchema.parse({ ...withoutSession,
      envelope: { ...source.envelope, workflow: descriptor.id, contractFingerprint: "c".repeat(64) },
      lifecycle: { state: "terminal", outcome: "interrupted", endedAt: h.clock.now().toISOString() },
      input: { ...source.input, parsed: { ...source.input.parsed, schemaHash: deriveSchemaHash(retainedSchema, "output"), value } } });
    const before = canonicalJsonStringify(run);
    const result = readRerunValues({ ...rerunValuesDeps(h), descriptors: { resolve: () => descriptor },
      reader: { read: () => ({ state: "present", disposition: "live", run }) } }, request(run));
    assert.ok(result.state === "available", JSON.stringify(result));
    assert.deepEqual(result.snapshot.sourceInput, { state: "partial", value, identityCopied: true });
    assert.ok(result.snapshot.steps.every(step => step.state === "unfinished"));
    assert.deepEqual(run.input.parsed.protectedBindings, source.input.parsed.protectedBindings);
    assert.equal(canonicalJsonStringify(run), before);
  });

  it("refuses retained input missing protected bindings when the trusted reader decodes it", async () => {
    const h = await harness(); const source = await failed(h);
    const { protectedBindings: _protectedBindings, ...withoutBindings } = source.input.parsed;
    let reads = 0;
    const result = readRerunValues({ ...rerunValuesDeps(h), reader: { read: () => {
      reads++;
      return { state: "present", disposition: "live", run: RunRecordSchema.parse({ ...source,
        input: { ...source.input, parsed: withoutBindings } }) };
    } } }, request(source));
    assert.equal(reads, 1);
    assert.deepEqual(result, { state: "refused", code: "source-invalid" });
  });

  it.each([false, true])("projects verified Onboarding source without roster after descriptor advance %s", async older => {
    const h = await harness(); const source = await failed(h);
    const descriptor = DESCRIPTORS.find(entry => entry.id === "onboarding"); assert.ok(descriptor);
    const value = { ...ONBOARDING_INPUT_EXAMPLE, mode: "rehire", postalCodeOverride: "92093" };
    const { sessionId: _sessionId, completion: _completion, ...withoutSession } = source;
    const run = RunRecordSchema.parse({ ...withoutSession,
      envelope: { ...source.envelope, workflow: descriptor.id, descriptorVersion: descriptor.version,
        contractFingerprint: older ? "c".repeat(64) : descriptor.contractFingerprint },
      lifecycle: { state: "terminal", outcome: "interrupted", endedAt: h.clock.now().toISOString() },
      input: { ...source.input, parsed: { ...source.input.parsed, schemaHash: deriveSchemaHash(descriptor.canonicalInput, "output"), value } } });
    const result = readRerunValues({ ...rerunValuesDeps(h), descriptors: { resolve: () => descriptor },
      reader: { read: () => ({ state: "present", disposition: "live", run }) } }, request(run));
    assert.ok(result.state === "available", JSON.stringify(result));
    const expected = { email: value.email, mode: "rehire", postalCodeOverride: "92093", configuredJobEndDate: value.configuredJobEndDate };
    assert.deepEqual(result.snapshot.sourceInput, { state: "available", value: expected });
    assert.deepEqual(OnboardingInput.parse(expected), expected);
    assert.deepEqual(run.input.parsed.value, value);
    if (!older) {
      const { mode: _mode, ...withoutMode } = value;
      const changed = { ...run, input: { ...run.input, parsed: { ...run.input.parsed, value: withoutMode } } };
      const malformed = readRerunValues({ ...rerunValuesDeps(h), descriptors: { resolve: () => descriptor },
        reader: { read: () => ({ state: "present", disposition: "live", run: changed }) } }, request(changed));
      assert.deepEqual(malformed, { state: "refused", code: "source-invalid" });
    }
  });

  it.each([true, false])("serves how the source ran, dry run %s, with no spreadsheets when it picked none", async dryRun => {
    const h = await harness(); const source = await failed(h);
    const read = (changed: Partial<RunRecord["envelope"]>) => {
      const run = RunRecordSchema.parse({ ...source, envelope: { ...source.envelope, dryRun, priority: "bulk", ...changed } });
      const result = readRerunValues({ ...rerunValuesDeps(h), reader: { read: () => ({ state: "present", disposition: "live", run }) } }, request(run));
      assert.ok(result.state === "available", JSON.stringify(result)); return result.snapshot;
    };
    const shown = read({ browserMode: "headed" });
    assert.equal(shown.source.dryRun, dryRun); assert.equal(shown.source.priority, "bulk"); assert.equal(shown.source.browserMode, "headed");
    assert.equal(Object.hasOwn(shown, "spreadsheets"), false);
    assert.equal(read({ browserMode: "headless" }).source.browserMode, "headless");
  });

  it("serves a saved I-9 Check's manual readings as they were asserted, and refuses input the current workflow would not accept", async () => {
    const h = await harness(); const source = await failed(h);
    const descriptor = DESCRIPTORS.find(entry => entry.id === "i9-check-start"); assert.ok(descriptor);
    const sha256 = OCR_INPUT_EXAMPLE.document.sha256;
    const value = { ...I9_CHECK_START_EXAMPLE, documents: I9_CHECK_START_EXAMPLE.documents.map(document => ({ ...document, reading: { kind: "manual", actorId: "local-operator",
      assertions: [{ sourcePage: 1, extraction: { formType: "i9", source: { kind: "operator", actorId: "local-operator" }, readAt: "2026-11-01T00:00:00.000Z",
        sourceSha256: sha256, sourcePage: 1, pageKind: "blank", record: null, pageFingerprint: "f".repeat(64) } }] } })) };
    const { sessionId: _sessionId, completion: _completion, ...withoutSession } = source;
    const read = (input: unknown, contractFingerprint: string) => {
      const run = RunRecordSchema.parse({ ...withoutSession, envelope: { ...source.envelope, workflow: descriptor.id, descriptorVersion: descriptor.version, contractFingerprint },
        lifecycle: { state: "terminal", outcome: "interrupted", endedAt: h.clock.now().toISOString() },
        input: { ...source.input, parsed: { ...source.input.parsed, schemaHash: deriveSchemaHash(descriptor.canonicalInput, "output"), value: input } } });
      const result = readRerunValues({ ...rerunValuesDeps(h), descriptors: { resolve: () => descriptor },
        reader: { read: () => ({ state: "present", disposition: "live", run }) } }, request(run));
      assert.ok(result.state === "available", JSON.stringify(result)); return result.snapshot.sourceInput;
    };
    assert.deepEqual(read(value, descriptor.contractFingerprint), { state: "available", value });
    assert.deepEqual(read(value, "c".repeat(64)), { state: "available", value }, "an older run whose input still holds");
    assert.deepEqual(read((({ asOf, ...rest }) => ({ ...rest, asOfDate: asOf }))(value), "c".repeat(64)), { state: "unavailable", reason: "incompatible" });
  });

  it.each([true, false])("serves an older run's unrecorded browser mode from the settings it ran under, headless %s", async headless => {
    const h = await harness(); const source = await failed(h);
    const { browserMode: _browserMode, ...envelope } = source.envelope;
    const { sessionId: _sessionId, completion: _completion, ...withoutSession } = source;
    const retained = h.database.authority.configSnapshots.get(envelope.configSnapshotId); assert.ok(retained);
    const config = { ...retained.config, browser: { ...retained.config.browser, headless } };
    const fingerprint = sha256Hex(canonicalJsonStringify(config));
    const snapshot = ConfigSnapshotRecordSchema.parse({ ...retained, config, fingerprint });
    const read = (configFingerprint: string, stored: typeof snapshot | undefined) => {
      const run = RunRecordSchema.parse({ ...withoutSession, envelope: { ...envelope, configFingerprint },
        lifecycle: { state: "terminal", outcome: "interrupted", endedAt: h.clock.now().toISOString() } });
      const authority = { ...h.database.authority, configSnapshots: { ...h.database.authority.configSnapshots, get: () => stored } };
      const result = readRerunValues({ ...rerunValuesDeps(h), reader: { read: () => ({ state: "present", disposition: "live", run }) },
        database: { authority, withAuthorityReadSnapshot: h.database.withAuthorityReadSnapshot.bind(h.database) } }, request(run));
      assert.ok(result.state === "available", JSON.stringify(result)); return result.snapshot.source;
    };
    assert.equal(read(fingerprint, snapshot).browserMode, headless ? "headless" : "headed");
    assert.equal(Object.hasOwn(read(fingerprint, undefined), "browserMode"), false, "its settings are gone");
    assert.equal(Object.hasOwn(read("d".repeat(64), snapshot), "browserMode"), false, "the stored settings are not the ones it ran under");
  });

  it("restores the historical spreadsheet and worksheets without replaying its row choice", async () => {
    const h = await harness(); const source = await failed(h);
    const worksheets = [{ sheetId: "people", name: "People" }, { sheetId: "extra", name: "Extra" }];
    const type = { id: "onboarding-roster", name: "Roster", keyFieldId: "email", fields: ["email"], defaultWorkbookId: null };
    const selectedRow = { sheetId: "people", rowId: "person" };
    const rows = [{ key: "hire@example.test", state: "matched", matches: [{ ...selectedRow, values: { email: "hire@example.test" } }] }];
    const saved = { libraryId: "roster", version: 1, versionId: "saved", versionName: "Saved", worksheets, type, rows };
    const asked = { typeId: type.id, libraryId: "roster", keys: ["hire@example.test"], fields: ["email"] };
    const served = (references: readonly unknown[]) => {
      const run = RunRecordSchema.parse({ ...source, input: { ...source.input, workbookReferences: references } });
      const result = readRerunValues({ ...rerunValuesDeps(h), reader: { read: () => ({ state: "present", disposition: "live", run }) } }, request(run));
      assert.ok(result.state === "available", JSON.stringify(result)); return result.snapshot.spreadsheets;
    };
    const pick = { typeId: type.id, libraryId: "roster" };
    assert.deepEqual(served([{ schemaHash: HISTORICAL_WORKBOOK_SCHEMA_HASHES.selectedRow,
      value: { request: { ...asked, versionId: "saved", selectedRow }, snapshot: saved } }]),
      [{ ...pick, sheetId: "people" }, { ...pick, sheetId: "extra" }]);
  });

  it("serves Emergency Contact source input with its captured roster reset, ready to submit again", async () => {
    const h = await harness(); const source = await failed(h);
    const descriptor = DESCRIPTORS.find(entry => entry.id === "emergency-contact"); assert.ok(descriptor);
    const binding = workbookInputBinding(descriptor.canonicalInput); assert.ok(binding);
    const type = { id: OCR_ROSTER_TYPE_ID, name: "Roster", keyFieldId: "eid", fields: [...OCR_ROSTER_FIELDS], defaultWorkbookId: null };
    const reference = bindRunWorkbookReference({ mode: "all", typeId: type.id, libraryId: "roster", expectedVersion: 1, sheetId: "people", fields: [...OCR_ROSTER_FIELDS] },
      { libraryId: "roster", version: 1, worksheets: [{ sheetId: "people", name: "People" }], type,
        rows: [{ key: "10812345", state: "matched", matches: [{ sheetId: "people", rowId: "person", values: { eid: "10812345", fullName: "Person Example" } }] }] });
    const { sourceRunId: _sourceRunId, formType: _formType, approval: _approval, ...scan } = OCR_INPUT_EXAMPLE;
    const ingress = EmergencyContactCanonicalInput.parse({ ...scan, onbaseFiling: "file" });
    const value = descriptor.canonicalInput.parse(binding.bind(ingress, [reference], h.clock.now().toISOString()));
    assert.throws(() => binding.assertSubmission(value), /caller-supplied roster/u);
    const { sessionId: _sessionId, completion: _completion, ...withoutSession } = source;
    const run = RunRecordSchema.parse({ ...withoutSession,
      envelope: { ...source.envelope, workflow: descriptor.id, descriptorVersion: descriptor.version, contractFingerprint: descriptor.contractFingerprint },
      lifecycle: { state: "terminal", outcome: "interrupted", endedAt: h.clock.now().toISOString() },
      input: { ...source.input, workbookReferences: [reference], parsed: { ...source.input.parsed, schemaHash: deriveSchemaHash(descriptor.canonicalInput, "output"), value } } });
    const result = readRerunValues({ ...rerunValuesDeps(h), descriptors: { resolve: () => descriptor },
      reader: { read: () => ({ state: "present", disposition: "live", run }) } }, request(run));
    assert.ok(result.state === "available", JSON.stringify(result));
    assert.ok(result.snapshot.sourceInput.state === "available", JSON.stringify(result.snapshot.sourceInput));
    assert.deepEqual(result.snapshot.sourceInput.value, ingress);
    binding.assertSubmission(result.snapshot.sourceInput.value);
    assert.deepEqual(result.snapshot.spreadsheets, [{ typeId: type.id, libraryId: "roster", sheetId: "people" }]);
  });

  it("keeps caller roster refused and never invents a source mode", () => {
    const binding = workbookInputBinding(OnboardingCanonicalInput); assert.ok(binding);
    const sourceToIngress = binding.sourceToIngress?.bind(undefined); assert.ok(sourceToIngress);
    assert.throws(() => binding.assertSubmission(ONBOARDING_INPUT_EXAMPLE), /caller-supplied roster/u);
    const { mode: _mode, ...missingMode } = ONBOARDING_INPUT_EXAMPLE;
    for (const value of [missingMode, { ...ONBOARDING_INPUT_EXAMPLE, mode: "unknown" }]) {
      assert.throws(() => sourceToIngress(value));
    }
  });

  it("preserves available source input for an unprotected plain-input workflow", async () => {
    const h = await launchHarness(); disposers.push(h.dispose);
    assert.ok(h.descriptor.surfaces.inputRun);
    assert.equal(h.descriptor.surfaces.inputRun.typedInput, undefined);
    const source = await failedLaunch(h);
    assert.deepEqual(source.input.parsed.protectedBindings, []);
    const result = readRerunValues({ reader: h.lifecycle, database: h.database,
      descriptors: { resolve: () => h.descriptor } }, request(source));
    assert.ok(result.state === "available");
    assert.deepEqual(result.snapshot.sourceInput, { state: "available", value: source.input.parsed.value });
  });
  it.each(["safe-identity", "embedded-protected-value"] as const)("withholds protected input in the %s HTTP response", async kind => {
    const descriptor = DESCRIPTORS.find(entry => entry.id === "separations"); assert.ok(descriptor);
    const name = kind === "safe-identity" ? "Fixture Hidden Operator" : "1234567";
    const secrets = protectedSecretSource({ profileName: name, profileInitials: "FO" });
    let secretReads = 0;
    const h = await launchHarness({ enqueue: "reject-active", selection: { descriptor,
      protectedSecrets: { read: () => {
        secretReads += 1;
        return secrets.read();
      } } } });
    disposers.push(h.dispose);
    const submission = { documentNumber: "12345678" };
    const plan = await h.client.submitStartPlan({ workflowId: descriptor.id, submissions: [submission], dryRun: true,
      browserMode: "headless", captureBrowserScreenshots: false });
    assert.deepEqual(plan.refused, []);
    assert.ok(secretReads > 0);
    const queued = h.start(plan);
    assert.equal((await h.execute(queued)).state, "failed");
    const source = h.fresh(queued);
    const before = canonicalJsonStringify(source);
    const response = await h.app.request(`http://localhost/api/v1/runs/${source.envelope.runId}/rerun-values?expectedVersion=${source.version}`);
    assert.equal(response.status, 200);
    const serialized = await response.text();
    assert.equal(serialized.includes(name), false);
    assert.equal(serialized.includes("timekeeperName"), false);
    assert.equal(serialized.includes("withheld-protected-input"), false);
    const result = RerunValuesResponseSchema.parse(JSON.parse(serialized)); assert.ok(result.state === "available");
    if (kind === "embedded-protected-value") {
      assert.deepEqual(result.snapshot.sourceInput, { state: "unavailable", reason: "protected" });
      assert.equal(serialized.includes(submission.documentNumber), false);
    } else {
      assert.deepEqual(result.snapshot.sourceInput, { state: "partial", value: submission, identityCopied: true });
      const readsBeforeRerun = secretReads;
      const nextPlan = await h.client.submitStartPlan({ workflowId: descriptor.id, submissions: [submission], dryRun: true,
        browserMode: "headless", captureBrowserScreenshots: false,
        selectedStepKeys: descriptor.timeline.map(step => step.key),
        rerunSource: { ...request(source), intent: "rerun", selectedStepKeys: descriptor.timeline.map(step => step.key), copiedFrom: [] } });
      assert.deepEqual(nextPlan.refused, []);
      assert.equal(secretReads, readsBeforeRerun + 1);
      const next = h.start(nextPlan);
      assert.notEqual(next.envelope.runId, source.envelope.runId);
      assert.deepEqual(next.input.raw, submission);
      assert.equal(z.record(z.string(), z.unknown()).parse(next.input.parsed.value).timekeeperName, name);
      assert.deepEqual(next.input.parsed.protectedBindings, source.input.parsed.protectedBindings);
      assert.equal(JSON.stringify(nextPlan).includes(name), false);
      assert.equal(JSON.stringify(h.submissions).includes(name), false);
      assert.equal(JSON.stringify(h.finalCommands).includes(name), false);
      assert.deepEqual(h.database.authority.writeIntents.listByRun(next.envelope.runId), []);
      assert.deepEqual(h.world.events, []);
    }
    assert.equal(canonicalJsonStringify(h.fresh(source)), before);
    assert.deepEqual(h.database.authority.writeIntents.listByRun(source.envelope.runId), []);
  });

  it.each(["padded-name", "missing-control"] as const)("prefills older typed %s only where current input accepts exact values", async kind => {
    const h = await harness(); const source = await failed(h);
    const descriptor = DESCRIPTORS.find(entry => entry.id === "person-lookup"); assert.ok(descriptor);
    const value = kind === "padded-name" ? { mode: "match", lastName: " Example ", firstName: "Person", dob: "01/15/2000", crmCheck: true, includeCrmDates: false }
      : { mode: "search", emplId: "10000001", crmCheck: false, keepNonHdh: true };
    const { sessionId: _sessionId, ...withoutSession } = source;
    const run = RunRecordSchema.parse({ ...withoutSession, envelope: { ...source.envelope, workflow: descriptor.id },
      input: { ...source.input, parsed: { ...source.input.parsed, value } } });
    const result = readRerunValues({ ...rerunValuesDeps(h), descriptors: { resolve: () => descriptor },
      database: { authority: { ...h.database.authority, failures: { ...h.database.authority.failures,
        listByRun: (id: string) => h.database.authority.failures.listByRun(id).map(failure => ({ ...failure, workflowId: descriptor.id })) } },
        withAuthorityReadSnapshot: h.database.withAuthorityReadSnapshot.bind(h.database) },
      reader: { read: () => ({ state: "present", disposition: "live", run }) } }, request(run));
    assert.ok(result.state === "available", JSON.stringify(result));
    assert.equal(result.snapshot.sourceInput.state, "partial");
    if (result.snapshot.sourceInput.state !== "partial") throw new Error("partial typed source required");
    assert.equal(result.snapshot.sourceInput.identityCopied, kind !== "padded-name");
    assert.deepEqual(result.snapshot.sourceInput.value, kind === "padded-name"
      ? { mode: "match", crmCheck: true, includeCrmDates: false }
      : { mode: "search", emplId: "10000001", crmCheck: false, keepNonHdh: true });
  });
});
