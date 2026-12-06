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
import { RUNTIME_PROFILE_ENV } from "../../../src/models/config/secrets.js";
import { scenarioProbePath } from "./scenario-probe.js";

const run = promisify(execFile);
const workflowSources = WorkflowSourcePolicySchema.parse(sources);
const servedWorkflows = WORKFLOW_MODULES.map(({ descriptor }) => descriptor.id).filter(id => servesWorkflowRuns(workflowSources[id]));
const ReadbackSchema = z.strictObject({
  rows: z.array(z.strictObject({ runId: z.string(), workflowId: z.string(), status: z.string(), displayName: z.string().nullish() })),
  workbooks: z.array(z.string()), messageKinds: z.array(z.string()), notices: z.array(z.unknown()),
});

async function seedAndRead(name: string) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "relay-scenario-")));
  try {
    const { stdout } = await run(process.execPath, ["--conditions=development", "--import", "tsx", scenarioProbePath, name, directory], {
      env: { ...process.env, [RUNTIME_PROFILE_ENV]: "development" }, timeout: 25_000,
    });
    const result = stdout.split("\n").find(line => line.startsWith("scenario-result "));
    if (result === undefined) throw new Error("scenario probe produced no dashboard readback");
    return ReadbackSchema.parse(JSON.parse(result.slice("scenario-result ".length)));
  } finally { rmSync(directory, { recursive: true, force: true }); }
}

it.each(Object.keys(seedScenarios))("seeds the %s scenario and reads it through the dashboard backend", async name => {
  expect(Object.keys(seedScenarios).sort()).toEqual(["empty", "everyday", "needs-you"]);
  const { rows, workbooks, messageKinds, notices } = await seedAndRead(name);
  if (name === "empty") {
    expect({ rows, workbooks, messageKinds }).toEqual({ rows: [], workbooks: [], messageKinds: [] });
  } else if (name === "everyday") {
    for (const workflowId of servedWorkflows) {
      const workflowRows = rows.filter(row => row.workflowId === workflowId);
      expect(workflowRows.map(row => row.status), workflowId)
        .toEqual(expect.arrayContaining(["queued", "running", "cancelling", "done", "failed", "cancelled"]));
      expect(workflowRows.every(row => /^Synthetic [A-Z][a-z]+$/u.test(row.displayName ?? "")), workflowId).toBe(true);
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
      expect.objectContaining({ trigger: "storage", sourceEvent: expect.objectContaining({ kind: "storage-degraded" }) }),
    ]));
  }
});
