
import assert from "node:assert/strict";
import { describe,expect,it,vi } from "vitest";
import { createComposedDashboardReadHost } from "../../../../src/backend/app/composition/dashboard/runtime-resources.js";
import { createProfileFixtureSet } from "../../../support/helpers/admission-fixture.js";
import { z } from "zod";
import { DESCRIPTORS, descriptorSetHash as descriptorSetHash_m0 } from "../../../../src/backend/app/registries/workflow-registry.js";
import { projectWorkbookCompatibilityFromRepository } from "../../../../src/backend/workbooks/workbook-library-service.js";
import { buildBootstrap,type BootstrapQueryDeps } from "../../../../src/backend/runs/queries/bootstrap.js";
import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import { composeShell } from "../../../../src/backend/app/composition/dashboard/shell.js";
import { createContentAddressedArtifactWriter } from "../../../../src/backend/storage/artifacts/content-addressed-artifact-writer.js";
import { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import { registerShellRoutes } from "../../../../src/backend/transports/http/routes/shell.js";
import type { DashboardApp } from "../../../../src/backend/transports/http/routes/api-types.js";
import { projectStartRows, projectStartSteps } from "../../../../src/backend/runs/start/step-selection.js";
import { FrontendBootstrapWireSchema,WorkflowBootstrapPrimitiveSchema } from "../../../../src/models/dashboard/bootstrap.js";
import { defineCanonicalInput } from "../../../../src/models/workflow/canonical-input.js";
import { STANDARD_WORKFLOW_ACTIONS } from "../../../../src/models/workflow/presentation.js";
import { EidSchema } from "../../../../src/rules/identity/ids.js";
import { manualClock } from "../../../../src/rules/time/clock.js";
import { flow as flow_m0 } from "../../../../src/workflow-kit/flow.js";
import { defineWorkflowRole } from "../../../../src/workflow-kit/validation/module-role.js";
import { defineWorkflowDescriptor } from "../../../../src/workflow-kit/workflow.js";
import { FixtureReadReceipt } from "../../../support/fixtures/descriptor-fixtures.js";
import { healthyDashboardPreflightReport } from "../../../support/fixtures/preflight-seams.js";
import { AUDITING_FORM,FOLDING_FORM,omissionCascadingDescriptor,READING_FORM } from "../../../support/fixtures/start-step-omission-fixtures.js";
import { AT,makeWorld,type DashboardWorld } from "../../../support/helpers/backend/dashboard-harness.js";

import { PROTECTED_SETTINGS_SCHEMA_HASH } from "../../../../src/models/config/protected-settings.js";
import { StorageAuthoritySummarySchema } from "../../../../src/models/storage/storage-status.js";
import { PreflightReportSchema } from "../../../../src/models/preflight/preflight.js";

import { fixtureDescriptor } from "../../../support/fixtures/descriptor-fixtures.js";
import { workflowDryRunSupport } from '../../../../src/workflow-kit/workflow.js';

{

const VersionSevenInput = z.strictObject({ eid: EidSchema });
const VersionSevenCanonicalInput = defineCanonicalInput(
  VersionSevenInput,
  z.strictObject({ eid: EidSchema }),
  [{ eid: "10873698" }],
);
const VERSION_SEVEN_DESCRIPTOR = defineWorkflowDescriptor({
  id: "version-seven-fixture",
  version: 7,
  contractFingerprint: descriptorSetHash_m0(["version-seven-fixture"]),
  code: "vs",
  label: "Version seven fixture",
  icon: "Search",
  category: "operations",
  canonicalInput: VersionSevenCanonicalInput,
  inputSubject: "eid",
  surface: { shape: "single" },
  enqueue: "reject-active",
  actions: STANDARD_WORKFLOW_ACTIONS,
  surfaces: {},
  details: [],
  identity: { matchKey: ({ eid }) => `eid:${eid}` },
  presentation: { title: ({ eid }) => `EID ${eid}` },
  scenarios: ["ucpath/person-org-happy"],
  flow: flow_m0(VersionSevenInput).step("probe", FixtureReadReceipt, {
    dependsOn: [],
    replay: "checkpoint",
    bind: ({ input }) => ({ eid: input.eid }),
  }).build({
    schema: z.strictObject({ eid: EidSchema }),
    dependsOn: ["probe"],
    derive: ({ input }) => ({ eid: input.eid }),
  }),
});

function depsOf(world: DashboardWorld): BootstrapQueryDeps {
  return {
    appVersion: "0.1.0",
    clock: manualClock(AT),
    modules: DESCRIPTORS.map((descriptor) => ({
      descriptor,
      role: defineWorkflowRole({ kind: "standalone" }),
    })),
    descriptorSetHash: descriptorSetHash_m0(DESCRIPTORS.map((d) => d.contractFingerprint)),
    settingsSchemaHash: descriptorSetHash_m0(["settings-schema"]),
    projection: world.projection,
    actorLabel: () => "Fixture Operator",
    authorityMeta: () => ({ schemaVersion: 13, authorityGeneration: 4 }),
    workbookCompatibility: workflows => projectWorkbookCompatibilityFromRepository(world.database.authority.workbooks, workflows),

    preflightReport: () => healthyDashboardPreflightReport(manualClock(AT)),
  };
}

describe("bootstrap start-surface block", () => {
  it("serves, for every registered workflow, exactly what its descriptor declares", async () => {
    const world = await makeWorld();
    try {
      const wire = FrontendBootstrapWireSchema.parse(await buildBootstrap(depsOf(world)));
      const served = new Map(
        WorkflowBootstrapPrimitiveSchema.array().parse(wire.workflows)
          .map((entry) => [String(entry.id), entry.start] as const),
      );
      expect([...served.keys()].sort())
        .toEqual(DESCRIPTORS.map((d) => String(d.id)).sort());
      const systemsByStep: Readonly<Record<string, Readonly<Record<string, readonly string[]>>>> = {
        "process-eid": { roster: [] },
        "person-lookup": { searching: ["ucpath"], "cross-verify": ["crm"], "active-status": ["ucpath"], "reference-check": [], "crm-dates": ["crm"] },
        separations: { "kuali-extraction": ["kuali"], "identity-check": ["ucpath"], "kronos-timecard": ["new-kronos"], "identity-review": [], "reference-check": [], "pending-termination": ["ucpath"], "ucpath-transaction": ["ucpath"], "kuali-finalization": ["ucpath", "kuali"] },
        "crm-doc-download": { "search-records": ["crm"], reference: [], "read-idocs": ["crm"], "package-worksheets": [] },
        onboarding: { "crm-data": ["crm"], "ucpath-search": ["ucpath"], "i9-search": [], "hire-review": ["ucpath"], "reference-check": [],
          "i9-creation": ["i9"], "ucpath-hire": ["ucpath"], "master-results": [] },
        "emergency-contact": { "read-document": [], members: [] },
        "emergency-contact-member": { "contact-plan": ["ucpath"], "reference-check": [], "contact-preview": ["ucpath"] },
        "i9-check-start": { documents: [], "roster-reference": [], retention: [], publication: [] },
        "oath-upload": { "read-document": [], members: [], inquiry: ["servicenow"] },
        "onbase-import": { "read-document": [], members: [] },
        "oath-signature": { "crm-witness": ["crm"], employment: ["ucpath"], "reference-check": [], "signature-save": ["ucpath"] },
        "work-study": { "ucpath-auth": ["ucpath"], "reference-check": [], transaction: ["ucpath"] },
        "ucpath-transaction-lookup": { search: ["ucpath"] },
        "onbase-lookup": { "reference-check": [], lookup: ["onbase"] },
        "ucpath-check": { "job-row": ["ucpath"], transaction: ["ucpath"], "emergency-contacts": ["ucpath"] },
      };
      for (const descriptor of DESCRIPTORS) {
        expect(served.get(String(descriptor.id)), String(descriptor.id)).toEqual({
          ...(descriptor.summary === undefined ? {} : { summary: descriptor.summary }),
          launchModes: descriptor.id === "onboarding" ? {
            state: "preview-only", supportsDryRun: true, liveInputMode: "rehire",
            reason: "Live new hires cannot be verified",
            stopPoint: "Stops before saving an I-9 profile or submitting a hire",
          } : descriptor.id === "oath-upload" ? {
            state: "preview-only", supportsDryRun: true, reason: "Oath Upload requires a dry run",
            stopPoint: "Stops before signer Save and inquiry submission",
          } : { state: "live", supportsDryRun: workflowDryRunSupport(descriptor).state === "supported" },
          enqueue: descriptor.enqueue,
          version: descriptor.version,

          readiness: descriptor.requiredWorkbookFields.length === 0
            ? { scope: "workbook-sources", state: "ready" }
            : { scope: "workbook-sources", state: "unavailable", reasonCode: "WORKBOOK_LIBRARY_EMPTY",
              reason: "Import a Library spreadsheet before choosing a source.",
              fixAction: { kind: "import-workbook", workflowId: descriptor.id } },
          requiredWorkbookFields: [...descriptor.requiredWorkbookFields],
          ...(descriptor.workbookReference === undefined ? {} : { workbookReference: descriptor.workbookReference }),
          ...(["person-lookup", "separations", "onboarding", "work-study", "i9-check-start", "emergency-contact", "emergency-contact-member", "oath-signature", "oath-upload", "onbase-import", "onbase-lookup"]
            .includes(String(descriptor.id))
            ? { workbookCheck: { id: "reference-check", keyFieldId: String(descriptor.id) === "onboarding" ? "email" : "eid" } }
            : {}),
          steps: projectStartSteps(descriptor).map((step) => ({
            key: step.key,
            label: step.label,
            includedByDefault: step.includedByDefault,
            systems: systemsByStep[String(descriptor.id)]?.[step.key],
            control: step.control.state === "selectable"
              ? { state: "selectable", inputField: step.control.inputField }
              : step.control.state === "omittable"
                ? { state: "omittable", form: step.control.form, forces: step.control.forces,
                  ...(step.control.stop === undefined ? {} : { stop: step.control.stop }) }
                : { state: "required", reason: step.control.reason },
          })),
          rows: projectStartRows(descriptor).map((row) => ({
            key: row.key, label: row.label, includedByDefault: row.includedByDefault, kind: row.kind,
            ...(row.off === undefined ? {} : { off: row.off }),
            ...(row.stop === undefined ? {} : { stop: row.stop }),
            ...(row.requiresStep === undefined ? {} : { requiresStep: row.requiresStep }),
            ...(row.lockReason === undefined ? {} : { lockReason: row.lockReason }),
            members: row.members.map((member) => ({ ...member })),
            ...(row.target === undefined ? {} : { target: { ...row.target } }),
            ...(row.manual === undefined ? {} : { manual: { form: row.manual.form, forces: [...row.manual.forces] } }),
            ...(row.selection === undefined ? {} : { selection: { inputField: row.selection.inputField } }),
          })),
          ...(descriptor.surfaces.inputRun === undefined
            ? {}
            : { inputRun: descriptor.surfaces.inputRun }),
          ...(descriptor.surfaces.uploadRun === undefined ? {} : { uploadRun: { ...descriptor.surfaces.uploadRun, supportsDryRun: workflowDryRunSupport(descriptor).state === 'supported' } }),
        });
      }
      const doors = [...served.values()].map((start) => start?.inputRun !== undefined);
      expect(doors).toContain(true);
    } finally {
      await world.dispose();
    }
  });

  it("serves a synthetic bumped descriptor version verbatim", async () => {
    const world = await makeWorld();
    try {
      const wire = FrontendBootstrapWireSchema.parse(await buildBootstrap({
        ...depsOf(world),
        modules: [{
          descriptor: VERSION_SEVEN_DESCRIPTOR,
          role: defineWorkflowRole({ kind: "standalone" }),
        }],
      }));

      expect(wire.workflows).toHaveLength(1);
      expect(WorkflowBootstrapPrimitiveSchema.array().parse(wire.workflows)[0]?.start.version).toBe(VERSION_SEVEN_DESCRIPTOR.version);
      expect(WorkflowBootstrapPrimitiveSchema.array().parse(wire.workflows)[0]?.start.inputRun).toBeUndefined();
    } finally {
      await world.dispose();
    }
  });

  it("serves a declared omission's form and cascade on the step's control", async () => {
    const world = await makeWorld();
    try {
      const wire = FrontendBootstrapWireSchema.parse(await buildBootstrap({
        ...depsOf(world),
        modules: [{
          descriptor: omissionCascadingDescriptor,
          role: defineWorkflowRole({ kind: "standalone" }),
        }],
      }));
      const served = WorkflowBootstrapPrimitiveSchema.array().parse(wire.workflows)[0]?.start.steps;
      assert.deepEqual(served, [
        {
          key: "reading",
          label: "Reading",
          includedByDefault: true,
          systems: ["ucpath"],
          control: { state: "omittable", form: READING_FORM, forces: ["folding"] },
        },
        {
          key: "folding",
          label: "Folding",
          includedByDefault: true,
          systems: ["ucpath"],
          control: { state: "omittable", form: FOLDING_FORM, forces: [] },
        },
        {
          key: "auditing",
          label: "Auditing",
          includedByDefault: true,
          systems: ["ucpath"],
          control: { state: "omittable", form: AUDITING_FORM, forces: [] },
        },
      ]);
    } finally {
      await world.dispose();
    }
  });
});
it('serves implemented saved-row and CRM starts without stale implementation refusals', async () => {
  const world = await makeWorld();
  try {
    const wire = await buildBootstrap(depsOf(world));
    function assertPdfStarts() {
      expect(wire.workflows.map(value => WorkflowBootstrapPrimitiveSchema.parse(value)).find(workflow => workflow.id === 'i9-check-start')?.start?.uploadRun?.pdfInput).toEqual({
        documentsField: 'documents', asOfField: 'asOf', reviewerField: 'reviewerName',
      });
      expect(wire.workflows.map(value => WorkflowBootstrapPrimitiveSchema.parse(value)).find(workflow => workflow.id === 'emergency-contact')?.start?.uploadRun?.pdfInput).toEqual({
        documentField: 'document', fileNameField: 'fileName', readingIdField: 'readingId', fixed: { roster: null, reading: { kind: 'subscription' } },
      });
      const uploadDryRun = (id: string) => wire.workflows.map(value => WorkflowBootstrapPrimitiveSchema.parse(value)).find(workflow => workflow.id === id)?.start?.uploadRun?.supportsDryRun;
      expect([uploadDryRun('emergency-contact'), uploadDryRun('i9-check-start')]).toEqual([true, true]);
    }
    assertPdfStarts();
    const emergency = DESCRIPTORS.find(descriptor => descriptor.id === "emergency-contact");
    assert.ok(emergency);
    assert.equal(emergency.surfaces.uploadRun?.supportsDryRun, false);
    assert.equal(workflowDryRunSupport(emergency).state, "supported");
    const onboarding = wire.workflows.map(value => WorkflowBootstrapPrimitiveSchema.parse(value)).find(workflow => workflow.id === 'onboarding');
    expect(onboarding?.availability).toEqual({ state: 'available' });
    expect(onboarding?.start?.inputRun?.workbookRows).toEqual({ typeId: 'onboarding-roster', inputField: 'email' });
    expect(onboarding?.start?.inputRun?.typedInput?.initialMode).toBe(null);
    const crm = wire.workflows.map(value => WorkflowBootstrapPrimitiveSchema.parse(value)).find(workflow => workflow.id === 'crm-doc-download');
    expect(crm?.availability).toEqual({ state: 'available' });
    expect(crm?.start?.inputRun?.parser).toBeDefined();
  } finally { await world.dispose(); }
});

}

{

function armsOf(key: "authority"): readonly string[] {
  const field = StorageAuthoritySummarySchema.shape[key];
  assert.ok(field instanceof z.ZodEnum, `${key} is expected to be a closed enum`);
  return Object.values(field.enum).map(String);
}

function depsOf(
  world: DashboardWorld,
  storage: Readonly<{ authorityReachable: boolean }>,
): BootstrapQueryDeps {
  return {
    appVersion: "0.1.0",
    clock: manualClock(AT),
    modules: [{ descriptor: fixtureDescriptor, role: defineWorkflowRole({ kind: "standalone" }) }],
    descriptorSetHash: descriptorSetHash_m0([fixtureDescriptor.contractFingerprint]),
    settingsSchemaHash: descriptorSetHash_m0(["settings-schema"]),
    projection: world.projection,
    actorLabel: () => "Fixture Operator",
    authorityMeta: () => {

      if (!storage.authorityReachable) throw new Error("authority database is unreadable");
      return { schemaVersion: 13, authorityGeneration: 4 };
    },
    workbookCompatibility: workflows => projectWorkbookCompatibilityFromRepository(world.database.authority.workbooks, workflows),

    preflightReport: () => PreflightReportSchema.parse({
      configFingerprint: "a".repeat(64),
      checkedAt: AT.toISOString(),
      requestedCapabilities: ["dashboard.serve", "provider.nominatim"],
      results: [
        { status: "pass", check: "runtime.compatibility", summary: "runtime compatible" },
        { status: "pass", check: "config.valid", summary: "config valid" },
        { status: "pass", check: "filesystem.health", summary: "filesystem healthy" },
        { status: "pass", check: "authority.health", summary: "authority healthy" },
        { status: "pass", check: "ports.available", summary: "ports available" },
        {
          status: "warning",
          check: "provider.nominatim",
          summary: "Nominatim provider unavailable",
          impact: "operator review required",
          remediation: "configure a registered provider cell or leave the optional capability unavailable",
        },
      ],
    }),
  };
}

async function assertReadLane(input: Parameters<typeof composeShell>[0]) {
  const app: DashboardApp = new Hono();
  const shell = composeShell(input);
  const getMeta = vi.spyOn(AuthorityDatabase.prototype, "getMeta").mockImplementation(() => { throw new Error("main-connection read"); });
  try {
    registerShellRoutes(app, shell);
    const response = await app.request("/api/v1/bootstrap");
    assert.equal(response.status, 200, await response.clone().text());
    const wire = FrontendBootstrapWireSchema.parse(await response.json());
    assert.deepEqual(wire.storage, { authority: "healthy" });
    assert.equal(getMeta.mock.calls.length, 0);
    return wire;
  } finally {
    getMeta.mockRestore();
    shell.hub.close();
  }
}

describe("bootstrap storage summary", () => {
  it("serves both ordinary and protected command schema identities", async () => {
    const world = await makeWorld();
    try {
      const deps = depsOf(world, { authorityReachable: true });
      const wire = await buildBootstrap(deps);
      assert.equal(wire.settingsSchemaHash, deps.settingsSchemaHash);
      assert.equal(wire.protectedSchemaHash, PROTECTED_SETTINGS_SCHEMA_HASH);
      assert.equal(FrontendBootstrapWireSchema.safeParse({
        ...wire,
        protectedSchemaHash: undefined,
      }).success, false);
    } finally {
      await world.dispose();
    }
  });

  it("projects the retained strict preflight report in registry order", async () => {
    const world = await makeWorld();
    try {
      const wire = await buildBootstrap(depsOf(world, { authorityReachable: true }));
      assert.deepEqual(wire.preflight, [
        {
          id: "runtime.compatibility",
          label: "runtime.compatibility",
          verdict: "pass",
          detail: "runtime compatible",
          blocks: [],
          checkedAt: AT.toISOString(),
        },
        {
          id: "config.valid",
          label: "config.valid",
          verdict: "pass",
          detail: "config valid",
          blocks: [],
          checkedAt: AT.toISOString(),
        },
        {
          id: "filesystem.health",
          label: "filesystem.health",
          verdict: "pass",
          detail: "filesystem healthy",
          blocks: [],
          checkedAt: AT.toISOString(),
        },
        {
          id: "authority.health",
          label: "authority.health",
          verdict: "pass",
          detail: "authority healthy",
          blocks: [],
          checkedAt: AT.toISOString(),
        },
        {
          id: "ports.available",
          label: "ports.available",
          verdict: "pass",
          detail: "ports available",
          blocks: [],
          checkedAt: AT.toISOString(),
        },
        {
          id: "provider.nominatim",
          label: "provider.nominatim",
          verdict: "warning",
          detail: "Nominatim provider unavailable — operator review required",
          blocks: [],
          remediation: "configure a registered provider cell or leave the optional capability unavailable",
          checkedAt: AT.toISOString(),
        },
      ]);
    } finally {
      await world.dispose();
    }
  });

  it("projects retained preflight failures with their exact blocks and remediation", async () => {
    const world = await makeWorld();
    try {
      const deps = depsOf(world, { authorityReachable: true });
      assert.ok(deps.preflightReport);
      const retained = deps.preflightReport();
      const failing = PreflightReportSchema.parse({
        ...retained,
        results: retained.results.map((result) => result.check === "filesystem.health"
          ? {
              status: "fail",
              check: result.check,
              summary: "artifact root is not privately writable",
              blocks: ["dashboard.serve"],
              remediation: "restore the configured artifact root with mode 0700",
            }
          : result),
      });

      const wire = await buildBootstrap({ ...deps, preflightReport: () => failing });

      assert.ok(wire.preflight);
      assert.deepEqual(wire.preflight.find(({ id }) => id === "filesystem.health"), {
        id: "filesystem.health",
        label: "filesystem.health",
        verdict: "fail",
        detail: "artifact root is not privately writable",
        blocks: ["dashboard.serve"],
        remediation: "restore the configured artifact root with mode 0700",
        checkedAt: AT.toISOString(),
      });
    } finally {
      await world.dispose();
    }
  });

  it("emits every authority arm the wire declares", async () => {
    const world = await makeWorld();
    try {
      const reached = new Set<string>();
      for (const authorityReachable of [true, false]) {
        const wire = await buildBootstrap(depsOf(world, { authorityReachable }));
        reached.add(FrontendBootstrapWireSchema.parse(wire).storage.authority);
      }
      expect([...reached].sort()).toEqual([...armsOf("authority")].sort());
    } finally {
      await world.dispose();
    }
  });

  it("serves GET /api/v1/bootstrap through the composed shell with authority and workbook compatibility read on the read lane", async () => {
    const profiles = createProfileFixtureSet();
    try {
      const profile = await profiles.create();
      const world = await makeWorld({ profileFixture: async () => profile });
      try {
        const lanes = createComposedDashboardReadHost({ admission: profile.admission, database: world.database, clock: world.clock });
        try {
          const artifacts = createContentAddressedArtifactWriter({ admission: profile.admission });
          await artifacts.ready;
          const deps = depsOf(world, { authorityReachable: true });
          const input: Parameters<typeof composeShell>[0] = {
            database: world.database, readLanes: lanes, clock: world.clock, ids: { uuid: randomUUID }, artifacts,
            descriptors: { resolve: () => undefined }, appVersion: deps.appVersion, actorLabel: deps.actorLabel, descriptorSetHash: deps.descriptorSetHash,
            preflightReport: deps.preflightReport, workbookCompatibility: () => { throw new Error("bootstrap read workbook compatibility on the main thread"); },
            projection: world.projection,
            activity: { read: () => { throw new Error("unused activity"); }, readSelected: () => { throw new Error("unused activity"); } },
            backfillGaps: { detected: () => { throw new Error("unused gap"); } },
          };
          const wire = await assertReadLane(input);
          const upload = wire.workflows.find(workflow => workflow.id === "oath-upload");
          const signer = wire.workflows.find(workflow => workflow.id === "oath-signature");
          assert.ok(upload);
          assert.ok(signer);
          expect(upload.start.launchModes).toEqual({
            state: "preview-only", supportsDryRun: true, reason: "Oath Upload requires a dry run",
            stopPoint: "Stops before signer Save and inquiry submission",
          });
          expect(signer.start.launchModes.state).toBe("live");
          expect(upload.start.uploadRun?.supportsDryRun).toBe(true);
          expect(upload.start.readiness.state).toBe("unavailable");
          expect(wire.workflows.filter(({ start: { launchModes } }) =>
            launchModes.state === "preview-only" && launchModes.reason === "Oath Upload requires a dry run").map(workflow => workflow.id))
            .toEqual(["oath-upload"]);
          expect(WorkflowBootstrapPrimitiveSchema.safeParse({
            ...upload, start: { ...upload.start, launchModes: { ...upload.start.launchModes, stopPoint: "" } },
          }).success).toBe(false);

          const readAttachment = vi.fn(async () => null);
          const supplied = await assertReadLane({ ...input, inquiryReceipt: { readAttachment } });
          const withReader = supplied.workflows.find(workflow => workflow.id === upload.id);
          assert.ok(withReader);
          expect(withReader.start).toEqual({ ...upload.start, launchModes: { state: "live", supportsDryRun: true } });
          expect(withReader.start.readiness).toEqual(upload.start.readiness);
          expect(withReader.start.uploadRun).toEqual(upload.start.uploadRun);
          expect(readAttachment).not.toHaveBeenCalled();
        } finally {
          await lanes.close();
        }
      } finally { await world.dispose(); }
    } finally { await profiles.close(); }
  });

  it("an unreachable authority stays explicitly unavailable", async () => {
    const world = await makeWorld();
    try {

      const wire = await buildBootstrap(depsOf(world, { authorityReachable: false }));
      assert.deepEqual(
        wire.storage,
        { authority: "unavailable" },
      );
    } finally {
      await world.dispose();
    }
  });
});
}
