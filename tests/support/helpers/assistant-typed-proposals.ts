import { createHash, randomUUID } from "node:crypto";
import type { z } from "zod";
import { createAssistantTypedProposals, type AssistantTypedProposalPorts, type AssistantTypedProposals, type PlannedInputs } from "../../../src/backend/assistant/typed-proposals.js";
import { DESCRIPTORS } from "../../../src/backend/app/registries/workflow-registry.js";
import type { RerunValuesResponse } from "../../../src/models/dashboard/rerun-values.js";
import { EmergencyContactInputSchema } from "../../../src/models/workflows/emergency-contact/input.js";
import type { StartPlanWire } from "../../../src/models/dashboard/start-plan.js";
import { RunRecordSchema, type RunLifecycleSchema, type RunRecord } from "../../../src/models/run/record.js";
import { RunEvidenceReceiptSchema, type RunEvidenceReceipt } from "../../../src/models/trust/evidence.js";
import type { ProposalCheckFailure } from "../../../src/backend/assistant/proposal-guard.js";
import { CommandResultSchema, type CommandRequest } from "../../../src/rules/commands/commands.js";
import { manualClock } from "../../../src/rules/time/clock.js";
import type { assistantM1HistoryFixture } from "./assistant-m1-history-fixture.js";
import { personLookupQueuedRun } from "./phase1f-executor-harness.js";

type SeparationReceiptResult = "verified-done" | "partial" | "done-with-warnings";
const hex = (digit: string) => digit.repeat(64);
const pdfInput = EmergencyContactInputSchema.extend({ onbaseFiling: EmergencyContactInputSchema.shape.onbaseFiling.default("skip") });

function proposalRuns(runs: Map<string, unknown>, receipts: Map<string, RunEvidenceReceipt>) {
  const run = (dryRun?: boolean) => { const runId = randomUUID(); runs.set(runId, personLookupQueuedRun({ runId, itemId: randomUUID(), dryRun })); return RunRecordSchema.parse(runs.get(runId)); };
  const publishSeparationReceipt = (run: RunRecord, receiptResult: SeparationReceiptResult = "verified-done") => {
    const { envelope: { runId, workflow, attempt, traceId, contractFingerprint, configFingerprint }, lifecycle } = run;
    if (lifecycle.state !== "terminal" || lifecycle.outcome !== "done") throw new Error("Expected a done separation run");
    receipts.set(runId, RunEvidenceReceiptSchema.parse({
      composition: 5, receiptId: randomUUID(), runId, traceId, workflowId: workflow, attempt, generatedAt: lifecycle.endedAt,
      descriptorFingerprint: contractFingerprint, configFingerprint, failure: { state: "absent" }, retryOf: { state: "absent" },
      input: [], observations: [], decisions: [], actions: [], verification: [], output: [], reuse: [],
      confidence: receiptResult === "partial" ? "partial" : "verified", result: receiptResult,
      warnings: receiptResult === "done-with-warnings"
        ? [{ id: randomUUID(), code: "ASSISTANT_READ_STALE", summary: "A nonessential detail could not be verified.", loadBearing: false, evidence: [] }] : [],
    }));
  };
  const separation = (documentNumber: string, lifecycle: z.input<typeof RunLifecycleSchema>, dryRun = false,
    receiptResult: SeparationReceiptResult | null = "verified-done") => {
    const row = run(dryRun), input = { documentNumber }, enqueuedAt = "2026-10-12T11:00:00.000Z";
    const terminal = lifecycle.state === "terminal" && lifecycle.outcome === "done" ? lifecycle : undefined;
    const separation = RunRecordSchema.parse({ ...row, envelope: { ...row.envelope, workflow: "separations", enqueuedAt },
      createdAt: enqueuedAt, updatedAt: terminal?.endedAt ?? enqueuedAt, lifecycle,
      ...(terminal === undefined ? {} : { version: 2, claimGeneration: 1, completion: { schemaVersion: 1, kind: "done",
        expectedVersion: 1, authorizedAt: terminal.endedAt, claim: { workerId: "scenario-worker", claimGeneration: 1 }, resultDigest: hex("a") } }),
      input: { ...row.input, raw: input, parsed: { ...row.input.parsed, value: input } } });
    runs.set(row.envelope.runId, separation);
    if (terminal !== undefined && receiptResult !== null) publishSeparationReceipt(separation, receiptResult);
    return separation;
  };
  return { run, separation };
}

function proposalPlans(inputs: Map<string, PlannedInputs>, clock: ReturnType<typeof manualClock>, knobs: { workbookVersion: number;
  configFingerprint: string; previewTitle?: string }, at: string): AssistantTypedProposalPorts["plans"] {
  let plans = 0;
  return { plan(input) {
      const request = input as { workflowId: StartPlanWire["workflowId"]; dryRun: boolean; submissions: unknown[]; browserMode: "headless" | "headed"; captureBrowserScreenshots: boolean;
        rerunSource?: unknown; workbookReferences?: unknown };
      const startPlanId = randomUUID(), capturedAt = clock.now().toISOString();
      inputs.set(startPlanId, { capturedAt, runs: request.submissions.map(rawInput => ({ rawInput, input: { schemaHash: hex("d"),
        value: request.workflowId === "separations" ? rawInput : request.workflowId === "emergency-contact"
          ? pdfInput.parse(rawInput) : { rawInput, readAt: capturedAt } },
        workbookReferences: [{ schemaHash: hex("c"), value: { version: knobs.workbookVersion, selections: request.workbookReferences ?? null } }] })) });
      return { wireVersion: 1, startPlanId, workflowId: request.workflowId, expectedVersion: 1, expiresAt: at, dryRun: request.dryRun, browserMode: request.browserMode,
        captureBrowserScreenshots: request.captureBrowserScreenshots, priority: "interactive", plannedBy: "local-operator", configSnapshotId: randomUUID(), refused: [],
        fingerprints: { descriptorFingerprint: hex("a"), configFingerprint: knobs.configFingerprint, ingressSchemaHash: hex("c"), canonicalInputSchemaHash: hex("d"),
          inputFingerprint: createHash("sha256").update(JSON.stringify([request.submissions, capturedAt, knobs.workbookVersion])).digest("hex") },
        ...(request.rerunSource === undefined ? {} : { rerun: request.rerunSource }),
        planned: request.submissions.map(entry => ({ logicalKey: `k${String(++plans)}`, title: knobs.previewTitle ?? (request.workflowId === "separations" && typeof entry === "object"
          && entry !== null && "documentNumber" in entry ? String(entry.documentNumber) : `Lookup ${String(plans)}`), matchKey: `m${String(plans)}` })) } as unknown as StartPlanWire;
  } };
}

export function typedProposalFixture(storage: Pick<ReturnType<typeof assistantM1HistoryFixture>, "proposals" | "profileId" | "epoch" | "history">, at: string) {
  const inputs = new Map<string, PlannedInputs>(), runs = new Map<string, unknown>(), submitted: { command: CommandRequest; attribution: unknown }[] = [];
  const receipts = new Map<string, RunEvidenceReceipt>();
  const knobs: { configFingerprint: string; workbookVersion: number; submit?: (command: CommandRequest) => unknown; guardReads: number; failure?: ProposalCheckFailure;
    beforePreflight?: () => Promise<void>; previewTitle?: string } =
    { configFingerprint: hex("b"), workbookVersion: 1, guardReads: 0 };
  const clock = manualClock(new Date(at));
  const { run, separation } = proposalRuns(runs, receipts);
  const ports: AssistantTypedProposalPorts = { store: storage.proposals(), chainHistory: storage.history,
    descriptors: { resolve: id => DESCRIPTORS.find(descriptor => descriptor.id === id) }, served: () => true,
    workflowChoices: () => DESCRIPTORS,
    plans: proposalPlans(inputs, clock, knobs, at),
    plannedInputs: startPlanId => inputs.get(startPlanId),
    runs: { read: runId => ({ state: "present" as const, run: RunRecordSchema.parse(runs.get(runId)), disposition: "live" as const }) },
    guard: {
      runs: workflowId => { knobs.guardReads++; return [...runs.values()].map(row => RunRecordSchema.parse(row)).filter(row => row.envelope.workflow === workflowId); },
      receipt: runId => receipts.get(runId),
      async preflight() { await knobs.beforePreflight?.(); return knobs.failure; },
    },
    rerunValues(request) {
      const { runId } = request as { runId: string }, source = RunRecordSchema.parse(runs.get(runId));
      return { state: "available", snapshot: { sourceInput: { state: "available", value: source.input.raw }, steps: [{ key: "lookup" }],
        source: { runId, version: source.version, workflow: source.envelope.workflow } } } as unknown as RerunValuesResponse;
    },
    attachment: () => undefined, ocrSources: () => { throw new Error("unused"); },
    async submit(command, attribution) {
      owner.assertEffect(command.commandId, command);
      submitted.push({ command, attribution });
      const scripted = knobs.submit?.(command);
      if (scripted !== undefined) return CommandResultSchema.parse(scripted);
      const runIds = command.family === "start" ? [run().envelope.runId] : command.family === "run" ? [command.target.runId] : [];
      return Promise.resolve(CommandResultSchema.parse({ state: "applied", commandId: command.commandId, affectedTargets: runIds.map(runId => ({ family: "run", runId })) }));
    },
    browserMode: () => "headless", current: () => ({ profileId: storage.profileId(), epoch: storage.epoch() }), clock, actorId: "local-operator" };
  const owner: AssistantTypedProposals = createAssistantTypedProposals(ports);
  return { owner, ports, submitted, knobs, run, separation, clock };
}
