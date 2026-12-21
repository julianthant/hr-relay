import assert from "node:assert/strict";
import { Hono } from "hono";
import { it } from "vitest";
import { DASHBOARD_CATALOG_MODULES, descriptorSetHash } from "../../../../src/backend/app/registries/workflow-registry.js";
import { composeShellReads } from "../../../../src/backend/app/composition/dashboard/shell-reads.js";
import type { DashboardApp } from "../../../../src/backend/transports/http/routes/api-types.js";
import { registerShellReadRoutes } from "../../../../src/backend/transports/http/routes/shell-reads.js";
import { createWorkbookLibraryService } from "../../../../src/backend/workbooks/workbook-library-service.js";
import { FrontendBootstrapWireSchema } from "../../../../src/models/dashboard/bootstrap.js";
import { standaloneRosterWorkbook } from "../../../support/fixtures/ocr/standalone-start.js";
import { makeWorld } from "../../../support/helpers/backend/dashboard-harness.js";
import { unexpectedWorkbookSync } from "../../../support/helpers/backend/workbook-sync.js";

async function boot(world: Awaited<ReturnType<typeof makeWorld>>) {
  const { database, clock, projection } = world;
  const workbooks = createWorkbookLibraryService({ repository: database.authority.workbooks, clock, sync: unexpectedWorkbookSync });
  const { routes } = composeShellReads({
    database, clock, projection, sourceIdentity: database.backup.getSourceDatabaseIdentity(),
    appVersion: "0.1.0", actorLabel: () => "Fixture Operator", preflightReport: undefined,
    descriptorSetHash: descriptorSetHash(DASHBOARD_CATALOG_MODULES.map(({ descriptor }) => descriptor.contractFingerprint)),
    workbookCompatibility: workbooks.compatibility,
  });
  const app: DashboardApp = new Hono();
  registerShellReadRoutes(app, routes);
  const response = await app.request("/api/v1/bootstrap");
  assert.equal(response.status, 200, await response.clone().text());
  const wire = FrontendBootstrapWireSchema.parse(await response.json());
  assert.deepEqual(wire.storage, { authority: "healthy" });
  const standalone = wire.workflows.find(workflow => workflow.id === "standalone-ocr");
  assert.ok(standalone);
  return { standalone, workflows: wire.workflows };
}

it("reports Standalone OCR workbook sources unavailable with an empty library and keeps the saved roster default", async () => {
  const world = await makeWorld();
  try {
    assert.deepEqual(world.database.authority.workbooks.catalog(), []);
    const { standalone, workflows } = await boot(world);
    assert.deepEqual(standalone.availability, { state: "available" });
    assert.equal(standalone.role.kind, "composition");
    assert.deepEqual(standalone.start.readiness, {
      scope: "workbook-sources",
      state: "unavailable",
      reasonCode: "WORKBOOK_LIBRARY_EMPTY",
      reason: "Import a Library spreadsheet before choosing a source.",
      fixAction: { kind: "import-workbook", workflowId: standalone.id },
    });
    const pdfInput = standalone.start.uploadRun?.pdfInput;
    assert.ok(pdfInput && "fixed" in pdfInput);
    assert.equal(pdfInput.fixed.rosterMode, "saved");
    assert.deepEqual(standalone.start.requiredWorkbookFields, ["eid", "fullName"]);
    assert.equal(standalone.start.workbookReference?.id, "ocr-roster");
    const others = workflows.filter(workflow => workflow.id !== standalone.id && workflow.start.workbookReference !== undefined);
    assert.ok(others.length > 0);
    for (const workflow of others) {
      const { readiness } = workflow.start;
      assert.ok(readiness.state === "unavailable", workflow.id);
      assert.equal(readiness.reasonCode, "WORKBOOK_LIBRARY_EMPTY", workflow.id);
    }
  } finally {
    await world.dispose();
  }
});

it("preserves missing-field and compatible-roster bootstrap states", async () => {
  const world = await makeWorld();
  try {
    const { database, clock } = world;
    const workbooks = createWorkbookLibraryService({ repository: database.authority.workbooks, clock, sync: unexpectedWorkbookSync });
    const workbook = standaloneRosterWorkbook();
    const [{ columnBindings: _columnBindings, ...unmapped }] = workbook.sheets;
    workbooks.create({ ...workbook, name: "Unmapped spreadsheet", sheets: [unmapped] });
    const { standalone } = await boot(world);
    const { readiness } = standalone.start;
    assert.ok(readiness.state === "unavailable");
    assert.equal(readiness.reasonCode, "WORKBOOK_FIELDS_MISSING");
    workbooks.create(standaloneRosterWorkbook());
    const compatible = await boot(world);
    assert.deepEqual(compatible.standalone.start.readiness, {
      scope: "workbook-sources", state: "selection-needed",
      fixAction: { kind: "choose-workbook-sources", workflowId: standalone.id },
    });
  } finally {
    await world.dispose();
  }
});
