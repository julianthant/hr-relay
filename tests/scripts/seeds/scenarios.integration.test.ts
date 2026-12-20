import { execFile } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { z } from "zod";
import sources from "../../../config/dashboard-workflow-sources.json" with { type: "json" };
import { seedScenarios } from "../../../scripts/seeds/scenarios.js";
import { inboxProjection } from "../../../src/dashboard/state/inbox-wiring-adapter.js";
import { NotificationWireSchema } from "../../../src/models/dashboard/notification-wire.js";
import { GateDecisionWireSchema } from "../../../src/models/dashboard/run-detail.js";
import { WORKFLOW_MODULES } from "../../../src/backend/app/registries/workflow-registry.js";
import { servesWorkflowRuns, WorkflowSourcePolicySchema } from "../../../src/models/config/dashboard-workflow-sources.js";
import { DashboardEnvironmentSchema } from "../../../src/models/dashboard/environment.js";
import { RUNTIME_PROFILE_ENV } from "../../../src/models/config/secrets.js";
import { testProcessImport } from "../../support/compiled-process.js";
import { scenarioProbePath } from "./scenario-probe.js";

const run = promisify(execFile);
const workflowSources = WorkflowSourcePolicySchema.parse(sources);
const servedWorkflows = WORKFLOW_MODULES.map(({ descriptor }) => descriptor.id).filter(id => servesWorkflowRuns(workflowSources[id]));
const DisplayNameSchema = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("present"), value: z.string() }),
  z.strictObject({ state: z.literal("absent"), reason: z.string() }),
]);
const ReadbackSchema = z.strictObject({
  rows: z.array(z.strictObject({ runId: z.string(), workflowId: z.string(), status: z.string(), displayName: DisplayNameSchema })),
  workbooks: z.array(z.string()), messageKinds: z.array(z.string()), notices: z.array(z.unknown()),
  search: z.array(z.strictObject({ runId: z.string(), workflowId: z.string(), dryRun: z.boolean(), subject: z.string() })),
  loginCleared: z.boolean().nullable(), marker: z.string(), environment: DashboardEnvironmentSchema, referenceGate: GateDecisionWireSchema.nullable(),
});

function needsYouSentences(notices: readonly unknown[]) {
  const wires = NotificationWireSchema.array().parse(notices);
  const projected = inboxProjection(wires, "2026-11-24T20:00:00.000Z");
  if (projected.state.state !== "ready") throw new Error("seeded inbox was not ready");
  return projected.state.items.filter(item => item.standing === true || (item.priority === true && item.read === false));
}

async function seedAndRead(name: string) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "relay-scenario-")));
  try {
    const { stdout } = await run(process.execPath, ["--conditions=development", "--import", testProcessImport(), scenarioProbePath, name, directory], {
      env: { ...process.env, [RUNTIME_PROFILE_ENV]: "development" }, timeout: 25_000,
    });
    const result = stdout.split("\n").find(line => line.startsWith("scenario-result "));
    if (result === undefined) throw new Error("scenario probe produced no dashboard readback");
    return ReadbackSchema.parse(JSON.parse(result.slice("scenario-result ".length)));
  } finally { rmSync(directory, { recursive: true, force: true }); }
}

it.each(Object.keys(seedScenarios))("seeds the %s scenario and reads it through the dashboard backend", async name => {
  expect(Object.keys(seedScenarios).sort()).toEqual(["empty", "everyday", "needs-you", "signed-out"]);
  const { rows, workbooks, messageKinds, notices, search, marker, environment, referenceGate, loginCleared } = await seedAndRead(name);
  expect(loginCleared).toBe(name === "signed-out" ? null : true);
  expect(marker).toBe(name);
  expect(environment).toEqual({ kind: "installed", profile: "development" });
  expect(NotificationWireSchema.array().parse(notices)).not.toContainEqual(expect.objectContaining({ trigger: "verified-done" }));
  if (name === "empty" || name === "signed-out") {
    expect({ rows, workbooks, messageKinds, notices }).toEqual({ rows: [], workbooks: [], messageKinds: [], notices: [] });
    expect({ search, referenceGate }).toEqual({ search: [], referenceGate: null });
  } else if (name === "everyday") {
    for (const workflowId of servedWorkflows) {
      const workflowRows = rows.filter(row => row.workflowId === workflowId);
      expect(workflowRows.map(row => row.status), workflowId)
        .toEqual(expect.arrayContaining(["queued", "running", "cancelling", "done", "failed", "cancelled"]));
      const names = workflowRows.map(row => row.displayName);
      if (workflowId === "separations") {
        const withheld = { state: "absent", reason: "the operator's display name is withheld because this run carries protected input" };
        expect(names).toEqual(names.map(() => withheld));
      } else {
        expect(names.every(name => name.state === "present" && /^Synthetic [A-Z][a-z]+$/u.test(name.value)), workflowId).toBe(true);
      }
    }
    expect(workbooks).toHaveLength(8);
    expect(workbooks).toContain("Sample Overtime Elections.xlsx");
    expect(referenceGate).toMatchObject({ state: "open", decision: {
      title: "Legal name differs from the spreadsheet",
      context: "Sample reference roster › Spring 2026, row 14",
      strip: { label: "Legal name", value: "Synthetic Casey", outcome: "Spreadsheet: Synthetic Case" },
      options: [expect.objectContaining({ label: "Continue anyway" }), expect.objectContaining({ label: "Cancel run" })],
    } });
    expect(messageKinds).toEqual(["turn", "answer", "turn", "proposal"]);
    expect(search.length).toBeGreaterThan(0);
    expect(search.every(row => row.workflowId === "person-lookup" && row.dryRun === false && row.subject.includes("Morgan"))).toBe(true);
    expect(JSON.stringify(notices)).not.toContain("Synthetic example");
    expect(needsYouSentences(notices)).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "run", tone: "warning", detail: "A write is parked." }),
    ]));
  } else {
    expect(rows.map(row => row.status)).toEqual(expect.arrayContaining(["failed", "blocked"]));
    expect(rows.every(row => row.status === "failed" || row.status === "blocked")).toBe(true);
    const write = rows.find(row => row.status === "blocked" && row.workflowId === "separations");
    expect(write).toBeDefined();
    expect(notices).toEqual(expect.arrayContaining([
      expect.objectContaining({ trigger: "failed" }),
      expect.objectContaining({ trigger: "write-parked", link: { kind: "run", runId: write?.runId } }),
      expect.objectContaining({ trigger: "storage", sourceEvent: { state: "available", kind: "storage-degraded" } }),
    ]));
    expect(JSON.stringify(notices)).not.toContain("Synthetic example");
    expect(needsYouSentences(notices)).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "run", tone: "warning", detail: "A write is parked." }),
    ]));
  }
});
