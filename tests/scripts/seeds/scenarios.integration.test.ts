import { execFile } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { z } from "zod";
import sources from "../../../config/dashboard-workflow-sources.json" with { type: "json" };
import { seedScenarios } from "../../../scripts/seeds/scenarios.js";
import { WORKFLOW_MODULES } from "../../../src/backend/app/registries/workflow-registry.js";
import { servesWorkflowRuns, WorkflowSourcePolicySchema } from "../../../src/models/config/dashboard-workflow-sources.js";
import { DashboardEnvironmentSchema } from "../../../src/models/dashboard/environment.js";
import { RUNTIME_PROFILE_ENV } from "../../../src/models/config/secrets.js";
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
  marker: z.string(), environment: DashboardEnvironmentSchema,
});

async function seedAndRead(name: string) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "relay-scenario-")));
  const timingLines = (output: string) => output.split("\n").filter(line => /^scenario (?:shutdown|backup) \w+/u.test(line));
  try {
    const { stdout } = await run(process.execPath, ["--conditions=development", "--import", "tsx", scenarioProbePath, name, directory], {
      env: { ...process.env, [RUNTIME_PROFILE_ENV]: "development" }, timeout: 25_000,
    });
    process.stdout.write(`Scenario deadline error diagnostics (${name}): ${timingLines(stdout).join(", ")}\n`);
    const result = stdout.split("\n").find(line => line.startsWith("scenario-result "));
    if (result === undefined) throw new Error("scenario probe produced no dashboard readback");
    return ReadbackSchema.parse(JSON.parse(result.slice("scenario-result ".length)));
  } catch (error) {
    if (error instanceof Error && "stdout" in error && typeof error.stdout === "string") {
      throw new Error(`Scenario probe failed (${name}): ${timingLines(error.stdout).join(", ")}`, { cause: error });
    }
    throw error;
  } finally { rmSync(directory, { recursive: true, force: true }); }
}

it.each(Object.keys(seedScenarios))("seeds the %s scenario and reads it through the dashboard backend", async name => {
  expect(Object.keys(seedScenarios).sort()).toEqual(["empty", "everyday", "needs-you"]);
  const { rows, workbooks, messageKinds, notices, marker, environment } = await seedAndRead(name);
  expect(marker).toBe(name);
  expect(environment).toEqual({ kind: "installed", profile: "development" });
  if (name === "empty") {
    expect({ rows, workbooks, messageKinds, notices }).toEqual({ rows: [], workbooks: [], messageKinds: [], notices: [] });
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
    expect(workbooks).toHaveLength(7);
    expect(messageKinds).toEqual(["turn", "answer", "turn", "proposal"]);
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
  }
});
