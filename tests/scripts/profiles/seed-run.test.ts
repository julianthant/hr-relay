import { expect, it } from "vitest";
import { planCopySeed } from "../../../scripts/profiles/seed-copy.js";
import { previewSeedPlan } from "../../../scripts/seeds/everyday-runs.js";
import { WORKFLOW_MODULES, workflowQueueCapabilities } from "../../../src/backend/app/registries/workflow-registry.js";
import { taskSpanPath } from "../../../src/backend/logs/span-emitter.js";
import { COPY_HISTORY_SEED_BUILD } from "../../../src/backend/storage/sqlite/isolated-history-store.js";
import { CompareReferenceFields } from "../../../src/models/processing/workbooks/reference-fields.js";
import { NodeIdSchema } from "../../../src/rules/identity/ids.js";
import { descriptorRuntimeNodes } from "../../../src/workflow-kit/workflow.js";

type SeedRow = ReturnType<typeof planCopySeed>["runs"][number];
const instants = ["2026-11-24T08:00:30.000Z", "2026-11-24T08:05:00.000Z", "2026-11-24T20:00:00.000Z", "2026-11-25T07:59:30.000Z", "2026-03-08T08:05:00.000Z"];
const planAt = (at: string) => planCopySeed({ now: new Date(at), existing: [], modules: WORKFLOW_MODULES, capabilities: workflowQueueCapabilities,
  profileId: "11111111-1111-4111-8111-111111111111", buildId: COPY_HISTORY_SEED_BUILD });
const midday = planAt("2026-11-24T20:00:00.000Z");
const label = ({ workflow, state, day }: SeedRow) => `${workflow.id} ${state} ${day}`;

function nodeOutcomes({ workflow, run, events }: SeedRow) {
  const outcomes = new Map<string, string>();
  for (const node of descriptorRuntimeNodes(workflow)) {
    const path = taskSpanPath(run.envelope.traceId, NodeIdSchema.parse(node.id), 1, 1);
    const mine = events.filter(event => event.t !== "transaction.previewed" && "spanPath" in event
      && (event.spanPath === path || event.spanPath.startsWith(`${run.envelope.traceId}/${node.id}#join-`)));
    const ended = mine.find(event => event.t === "span.ended");
    if (events.some(event => event.t === "transaction.previewed" && event.node === node.id)) outcomes.set(node.id, "previewed");
    else if (ended?.t === "span.ended") outcomes.set(node.id, `${ended.outcome}${"notRunReason" in ended ? ` ${String(ended.notRunReason)}` : ""}`);
    else if (mine.length > 0) outcomes.set(node.id, "open");
  }
  return outcomes;
}

function completed(workflowId: string) {
  const row = midday.runs.find(candidate => candidate.workflow.id === workflowId && candidate.state === "succeeded");
  if (row === undefined) throw new Error(`completed sample missing: ${workflowId}`);
  return nodeOutcomes(row);
}

it.each([
  ["person-lookup", "crm-dates", "skipped condition-false"],
  ["oath-signature", "skipped-signature", "skipped branch-not-selected"],
  ["oath-signature", "signature-save", "previewed"],
  ["i9-check-start", "read-documents", "done"],
  ["i9-check-start", "check-people", "done"],
  ["separations", "file-termination", "previewed"],
  ["separations", "finalize-kuali", "previewed"],
  ["onboarding", "hire-create", "skipped branch-not-selected"],
  ["onboarding", "concurrent-hire-create", "previewed"],
  ["onboarding", "concurrent-hire-receipt", undefined],
  ["onboarding", "concurrent-master-results", undefined],
  ["work-study", "save-transaction", "previewed"],
  ["i9-check-start", "save-workbook", undefined],
])("records a completed %s sample's %s action as %s", (workflow, node, outcome) => {
  expect(completed(workflow).get(node)).toBe(outcome);
});

it("leaves every action after a previewed delegation unrecorded", () => {
  const upload = completed("oath-upload"), contact = completed("emergency-contact");
  expect([upload.get("read-document"), upload.get("approved-records"), contact.get("read-document"), contact.get("approved-records")])
    .toEqual(["done", "done", "done", "done"]);
  expect(["members", "read-signers", "read-attachment", "submit-inquiry"].filter(node => upload.has(node))).toEqual([]);
  expect(["members", "read-result"].filter(node => contact.has(node))).toEqual([]);
});

const previewedDelegations = ["oath-upload/members", "emergency-contact/members"];

it("starts no action before the actions and saves it depends on have settled", () => {
  for (const row of midday.runs) {
    const outcomes = nodeOutcomes(row);
    const nodes = descriptorRuntimeNodes(row.workflow);
    const unsaved = new Set<string>(row.run.envelope.dryRun ? nodes.filter(node => node.kind === "transaction"
      || previewedDelegations.includes(`${row.workflow.id}/${node.id}`)).map(node => node.id) : []);
    for (const node of nodes) {
      if (!["open", "done"].some(state => outcomes.get(node.id)?.startsWith(state) === true)) continue;
      for (const dependency of node.dependsOn) {
        const outcome = outcomes.get(dependency) ?? "missing";
        expect(outcome === "done" && unsaved.has(dependency) ? "unsaved" : outcome, `${label(row)} ${node.id} after ${dependency}`).toMatch(/^(?:done|skipped)/u);
      }
    }
  }
});

it("records no save as finished in a dry run", () => {
  for (const row of midday.runs.filter(({ run }) => run.envelope.dryRun)) {
    const outcomes = nodeOutcomes(row);
    const saves = descriptorRuntimeNodes(row.workflow).filter(node => node.kind === "transaction");
    expect(saves.filter(node => outcomes.get(node.id) === "done").map(node => node.id), label(row)).toEqual([]);
  }
});

it("waits only at a declared gate whose comparison finished and asked for a review", () => {
  const waiting = previewSeedPlan(midday).runs.filter(({ state }) => state === "waiting");
  expect(new Set(waiting.map(row => row.workflow.id)))
    .toEqual(new Set(["person-lookup", "separations", "onboarding", "work-study", "oath-signature"]));
  for (const row of waiting) {
    const { lifecycle, envelope } = row.run;
    if (lifecycle.state !== "parked-gate") throw new Error(`${label(row)} is not waiting at a gate`);
    const nodes = descriptorRuntimeNodes(row.workflow);
    const gateNodeId = NodeIdSchema.parse(lifecycle.gateId);
    const index = nodes.findIndex(node => node.id === gateNodeId);
    expect(nodes[index]?.kind, label(row)).toBe("gate");
    expect(lifecycle.resumeAt).toBe(nodes[index + 1]?.id ?? lifecycle.gateId);
    const outcomes = nodeOutcomes(row);
    const compared = nodes.slice(0, index).map(node => node.id).filter(id => id.startsWith("reference-fields-") && outcomes.get(id) === "done");
    const comparison = lifecycle.gateId.replace("reference-field-review-", "reference-fields-");
    expect(row.checkpoints.map(({ nodeId }) => nodeId), label(row)).toEqual(compared);
    for (const { nodeId, writtenAt } of row.checkpoints) {
      const path = taskSpanPath(envelope.traceId, nodeId, 1, 1);
      expect(writtenAt, `${label(row)} ${nodeId}`).toBe(row.events.find(event => event.t === "span.ended" && event.spanPath === path)?.ts);
    }
    expect(row.checkpoints.filter(({ output }) => CompareReferenceFields.output.parse(output.value).review === true)).toHaveLength(1);
    expect(row.checkpoints.at(-1)).toMatchObject({ runId: envelope.runId, nodeId: comparison, output: { value: { review: true } } });
    expect(outcomes.get(comparison), label(row)).toBe("done");
  }
});

it("waits in Person Lookup only after the search that finds the Employee ID", () => {
  const waiting = midday.runs.find(row => row.workflow.id === "person-lookup" && row.state === "waiting");
  if (waiting === undefined) throw new Error("waiting Person Lookup sample missing");
  expect(waiting.run.lifecycle).toMatchObject({ state: "parked-gate", gateId: "reference-field-review-search-identity" });
  const outcomes = nodeOutcomes(waiting);
  expect(outcomes.get("search-identity")).toBe("done");
  expect(outcomes.get("reference-field-review-start")).toBe("skipped condition-false");
});

it("plans no root run for a workflow the dashboard cannot open", () => {
  expect(midday.runs.map(row => row.workflow.id)).not.toContain("crm-doc-download");
});

it.each(instants)("keeps every sample's times in order at %s", at => {
  const now = Date.parse(at);
  const plan = planAt(at);
  for (const row of plan.runs) {
    const { envelope, lifecycle, updatedAt } = row.run;
    const queued = Date.parse(envelope.enqueuedAt);
    const times = row.events.map(event => Date.parse(event.ts));
    expect(Math.min(...times), label(row)).toBeGreaterThanOrEqual(queued);
    expect(Math.max(...times), label(row)).toBeLessThanOrEqual(now);
    expect(Date.parse(updatedAt), label(row)).toBeGreaterThanOrEqual(Math.max(...times));
    expect(Date.parse(updatedAt), label(row)).toBeLessThanOrEqual(now);
    if (lifecycle.state === "terminal") expect(Math.max(...times), label(row)).toBeGreaterThan(queued);
  }
  for (const { payload } of plan.sessions) {
    const held = plan.runs.find(row => row.run.envelope.runId === payload.runId)?.run.lifecycle;
    if (held?.state === "running") expect(Date.parse(payload.startedAt)).toBeLessThanOrEqual(Date.parse(held.claimedAt));
  }
  for (const notice of plan.notifications) {
    const [link] = notice.links;
    if (link?.kind !== "run") continue;
    expect(notice.createdAt).toBe(plan.runs.find(row => row.run.envelope.runId === link.runId)?.run.updatedAt);
  }
});

it("asks for Duo in the system the claimed action opens and leaves its other browsers signed in", () => {
  const waiting = midday.sessions.filter(({ payload }) => payload.browsers.some(browser => browser.duo));
  const asked = waiting.map(({ payload }) => {
    const row = midday.runs.find(({ run }) => run.envelope.runId === payload.runId);
    if (row?.run.lifecycle.state !== "running") throw new Error(`${payload.workflow} asks for Duo without a claimed run`);
    expect(payload.browsers.filter(browser => browser.duo).map(browser => browser.health)).toEqual(["starting"]);
    expect(payload.browsers.filter(browser => !browser.duo).every(browser => browser.health === "authenticated")).toBe(true);
    return [payload.workflow, row.run.lifecycle.currentNodeId, payload.browsers.find(browser => browser.duo)?.system];
  });
  expect(asked.sort()).toEqual([
    ["oath-signature", "crm-witness", "crm"],
    ["onbase-lookup", "lookup", "onbase"],
    ["onboarding", "crm-source", "crm"],
    ["person-lookup", "searching", "ucpath"],
    ["separations", "resolve-action", "kuali"],
    ["ucpath-check", "search-person", "ucpath"],
    ["ucpath-transaction-lookup", "search-transactions", "ucpath"],
    ["work-study", "paypath-position", "ucpath"],
  ]);
});
