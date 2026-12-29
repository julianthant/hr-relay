import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { z } from "zod";
import sources from "../../../config/dashboard-workflow-sources.json" with { type: "json" };
import { seedScenarios } from "../../../scripts/seeds/scenarios.js";
import { foldRows, inboxProjection } from "../../../src/dashboard/state/inbox-wiring-adapter.js";
import { NotificationWireSchema } from "../../../src/models/dashboard/notification-wire.js";
import { GateDecisionWireSchema } from "../../../src/models/dashboard/run-detail.js";
import { WORKFLOW_MODULES } from "../../../src/backend/app/registries/workflow-registry.js";
import { servesWorkflowRuns, WorkflowSourcePolicySchema } from "../../../src/models/config/dashboard-workflow-sources.js";
import { DashboardEnvironmentSchema } from "../../../src/models/dashboard/environment.js";
import { RUNTIME_PROFILE_ENV } from "../../../src/models/config/secrets.js";
import { testProcessImport } from "../../support/compiled-process.js";
import { interactiveFailure, probeFailure, scenarioProbePath } from "./scenario-probe.js";

const run = promisify(execFile);
const workflowSources = WorkflowSourcePolicySchema.parse(sources);
const servedWorkflows = WORKFLOW_MODULES.map(({ descriptor }) => descriptor.id).filter(id => servesWorkflowRuns(workflowSources[id]));
const DisplayNameSchema = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("present"), value: z.string() }),
  z.strictObject({ state: z.literal("absent"), reason: z.string() }),
]);
const seedSaves = new Map<string, number | null>([["empty", 0], ["everyday", 9], ["needs-you", 2], ["signed-out", null]]);
const ReadbackSchema = z.strictObject({
  rows: z.array(z.strictObject({ runId: z.string(), workflowId: z.string(), status: z.string(), displayName: DisplayNameSchema })),
  workbooks: z.array(z.string()), messageKinds: z.array(z.string()), notices: z.array(z.unknown()),
  search: z.array(z.strictObject({ runId: z.string(), workflowId: z.string(), dryRun: z.boolean(), subject: z.string() })),
  loginCleared: z.boolean().nullable(), saves: z.number().int().nullable(), marker: z.string(), environment: DashboardEnvironmentSchema, referenceGate: GateDecisionWireSchema.nullable(),
  rosterEvents: z.array(z.string()), rosterChoices: z.array(z.strictObject({ status: z.string(), reason: z.string(), rows: z.array(z.string()) })),
  interactiveIsolation: z.boolean(),
  lookupFields: z.array(z.strictObject({ label: z.string(), value: z.string() })),
});

function needsYouSentences(notices: readonly unknown[]) {
  const wires = NotificationWireSchema.array().parse(notices);
  const projected = inboxProjection(foldRows(wires), "2026-11-24T20:00:00.000Z");
  if (projected.state.state !== "ready") throw new Error("seeded inbox was not ready");
  return projected.state.items.filter(item => item.standing === true || (item.priority === true && item.read === false));
}

function expectEverydayNotices(rows: z.infer<typeof ReadbackSchema>["rows"], notices: readonly unknown[]) {
  const roster = rows.find(row => row.workflowId === "onboarding" && row.status === "awaiting-approval"
    && row.displayName.state === "present" && row.displayName.value === "Synthetic Robin");
  expect(roster).toBeDefined();
  const runNotices = NotificationWireSchema.array().parse(notices).flatMap(notice =>
    notice.kind === "notification" && (notice.link?.kind === "run" || notice.link?.kind === "failure")
      ? [{ trigger: notice.trigger, link: notice.link, sourceEvent: notice.sourceEvent, occurredAt: notice.occurredAt }] : []);
  const now = "2026-11-24T20:00:00.000Z";
  expect(runNotices.filter(notice => notice.link.runId === roster?.runId)).toEqual([{
    trigger: "gate-waiting", link: { kind: "run", runId: roster?.runId }, sourceEvent: { state: "available", kind: "gate-opened" }, occurredAt: now,
  }]);
  const history = runNotices.filter(notice => notice.link.runId !== roster?.runId);
  expect(history).toHaveLength(3);
  expect(history.map(({ trigger, link, sourceEvent }) => ({ trigger, link: link.kind, sourceEvent }))).toEqual(expect.arrayContaining([
    { trigger: "gate-waiting", link: "run", sourceEvent: { state: "available", kind: "gate-opened" } },
    { trigger: "failed", link: "failure", sourceEvent: { state: "available", kind: "run-failed" } },
    { trigger: "write-parked", link: "run", sourceEvent: { state: "available", kind: "write-parked" } },
  ]));
  expect(history.every(notice => Date.parse(notice.occurredAt) < Date.parse(now))).toBe(true);
}

async function seedAndRead(name: string, interactive = false) {
  const temporary = realpathSync(mkdtempSync(join(tmpdir(), "relay-scenario-")));
  const directory = join(temporary, "store");
  mkdirSync(directory, { mode: 0o700 });
  try {
    const probe = run(process.execPath, ["--conditions=development", "--import", testProcessImport(),
      scenarioProbePath, name, directory, ...(interactive ? ["interactive"] : [])], {
      env: { ...process.env, TMPDIR: temporary, TMP: temporary, TEMP: temporary, [RUNTIME_PROFILE_ENV]: "development" }, timeout: 25_000,
    });
    const { stdout } = await probe.catch((error: unknown) => {
      if (interactive) throw interactiveFailure(probe.child, error);
      throw error;
    });
    const result = stdout.split("\n").find(line => line.startsWith("scenario-result "));
    if (result === undefined) throw new Error("scenario probe produced no dashboard readback");
    const compiledAgain = readdirSync(temporary).filter(entry => entry.startsWith("tsx-")).flatMap(entry => readdirSync(join(temporary, entry)));
    return { ...ReadbackSchema.parse(JSON.parse(result.slice("scenario-result ".length))), compiledAgain: compiledAgain.length };
  } finally { rmSync(temporary, { recursive: true, force: true }); }
}

it.each(Object.keys(seedScenarios))("seeds the %s scenario and reads it through the dashboard backend", async name => {
  expect(Object.keys(seedScenarios).sort()).toEqual(["empty", "everyday", "needs-you", "signed-out"]);
  const { rows, workbooks, messageKinds, notices, search, marker, environment, referenceGate, rosterChoices, rosterEvents,
    lookupFields, loginCleared, saves, compiledAgain, interactiveIsolation } = await seedAndRead(name);
  expect(interactiveIsolation).toBe(false);
  expect(compiledAgain).toBe(0);
  expect(saves).toBe(seedSaves.get(name));
  expect(loginCleared).toBe(name === "signed-out" ? null : true);
  expect(marker).toBe(name);
  expect(environment).toEqual({ kind: "installed", profile: "development" });
  expect(NotificationWireSchema.array().parse(notices)).not.toContainEqual(expect.objectContaining({ trigger: "verified-done" }));
  expect(rosterEvents).toEqual(name === "everyday" ? ["run.queued", "run.claimed", "gate.opened"] : []);
  expect(rosterChoices).toEqual(name !== "everyday" ? [] : [{ status: "awaiting-approval", reason: "row-ambiguous", rows: [
    '"Sample Onboarding Roster A.xlsx" · Hires · Row 12', '"Sample Onboarding Roster B.xlsx" · Hires · Row 8'] }]);
  if (name === "empty" || name === "signed-out") {
    expect({ rows, workbooks, messageKinds, notices }).toEqual({ rows: [], workbooks: [], messageKinds: [], notices: [] });
    expect({ search, referenceGate }).toEqual({ search: [], referenceGate: null });
    expect(lookupFields).toEqual([]);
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
    expect(workbooks).toHaveLength(9);
    expect(workbooks).toEqual(expect.arrayContaining(["Sample Onboarding Roster A.xlsx", "Sample Onboarding Roster B.xlsx"]));
    expect(referenceGate).toMatchObject({ state: "open", decision: {
      title: "Legal name differs from the spreadsheet",
      spreadsheetDifferences: [{ source: "Sample reference roster › Spring 2026, row 14", rows: [{ label: "Legal name", run: "Synthetic Casey", spreadsheet: "Synthetic Taylor" }] }],
      options: [expect.objectContaining({ label: "Continue anyway" }), expect.objectContaining({ label: "Cancel run" })],
    } });
    expect(lookupFields).toEqual(expect.arrayContaining([
      { label: "Employee ID", value: "10000001" }, { label: "Name", value: "Synthetic Sam" }, { label: "Employment status", value: "Active" }]));
    expect(messageKinds).toEqual(["turn", "answer", "turn", "proposal"]);
    expect(search.length).toBeGreaterThan(0);
    expect(search.every(row => row.workflowId === "person-lookup" && row.dryRun === false && row.subject.includes("Morgan"))).toBe(true);
    expect(JSON.stringify(notices)).not.toContain("Synthetic example");
    expectEverydayNotices(rows, notices);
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

it("refuses native roster mutations before effects and preserves operator-created lookup controls in the interactive sample", async () => {
  const result = await seedAndRead("everyday", true);
  expect(result.interactiveIsolation).toBe(true);
  expect(result.compiledAgain).toBe(0);
  expect(result.rosterEvents).toEqual(["run.queued", "run.claimed", "gate.opened"]);
  expect(result.rosterChoices).toEqual([{ status: "awaiting-approval", reason: "row-ambiguous", rows: [
    '"Sample Onboarding Roster A.xlsx" · Hires · Row 12', '"Sample Onboarding Roster B.xlsx" · Hires · Row 8'] }]);
});

it("reports only process status and the last completed interactive phase on child failure", () => {
  const failure = { stdout: "scenario-phase shutdown\nscenario-result private\nscenario-phase emission\nscenario-phase private\n", stderr: "private" };
  expect(interactiveFailure({ exitCode: null, killed: true, signalCode: "SIGTERM" }, failure).message)
    .toBe("Interactive probe failed: exitCode=null killed=true signal=SIGTERM lastCompleted=emission");
  expect(interactiveFailure({ exitCode: 1, killed: false, signalCode: null }, { stdout: "scenario-phase rename\nscenario-phase cancellation" }).message)
    .toBe("Interactive probe failed: exitCode=1 killed=false signal=null lastCompleted=rename");
});

it.each(["seed-return", "profile-readback", "shutdown", "emission"])("reports only process status and the completed ordinary probe phase %s", phase => {
  const failure = { stdout: `scenario-phase ${phase}\nscenario-result private\nscenario-phase private\nscenario-phase rename`, stderr: "private" };
  expect(probeFailure(false, { exitCode: null, killed: true, signalCode: "SIGTERM" }, failure).message)
    .toBe(`Ordinary probe failed: exitCode=null killed=true signal=SIGTERM lastCompleted=${phase}`);
});

it("reports no completed ordinary phase when the seed has not returned", () => {
  expect(probeFailure(false, { exitCode: 1, killed: false, signalCode: null }, { stdout: "scenario-phase seed-return" }).message)
    .toBe("Ordinary probe failed: exitCode=1 killed=false signal=null lastCompleted=none");
});
