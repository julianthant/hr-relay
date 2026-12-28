import { notificationTitle } from "../../src/models/dashboard/notification-wire.js";
import { PACIFIC_TIME_ZONE, searchPartitionDay } from "../../src/models/dashboard/search-calendar.js";
import { NotificationRecordSchema, NotificationTriggerSchema } from "../../src/models/notifications/notifications.js";
import { RunRecordSchema, type RunRecord } from "../../src/models/run/record.js";
import { RunSessionRecordSchema } from "../../src/models/run/session.js";
import { deriveSchemaHash } from "../../src/models/validation/schema-bound-value.js";
import { canonicalInputSamples } from "../../src/models/workflow/canonical-input.js";
import { I9_CHECK_START_EXAMPLE } from "../../src/models/workflows/i9-check/start.js";
import { OathUploadCanonicalInput } from "../../src/models/workflows/oath-upload/input.js";
import { OCR_INPUT_EXAMPLE } from "../../src/models/workflows/ocr/input.js";
import { OathSignatureCanonicalInput } from "../../src/models/workflows/oath-signature/input.js";
import { ONBOARDING_INPUT_EXAMPLE } from "../../src/models/workflows/onboarding/input.js";
import { WorkStudyCanonicalInput } from "../../src/models/workflows/work-study/input.js";
import { onbaseLookupWorkflow } from "../../src/workflows/onbase-lookup/workflow.js";
import { ucpathCheckWorkflow } from "../../src/workflows/ucpath-check/workflow.js";
import { ucpathTransactionLookupWorkflow } from "../../src/workflows/ucpath-transaction-lookup/workflow.js";
import { deriveItemId, deriveStableUuid } from "../../src/rules/identity/identifiers.js";
import { BrowserSystemIdSchema, LOCAL_OPERATOR_ACTOR_ID } from "../../src/rules/identity/ids.js";
import { sha256Hex } from "../../src/rules/validation/sha256.js";
import { workflowPlanning, workflowProjections, type AnyWorkflowDescriptor } from "../../src/workflow-kit/workflow.js";
import { CopySampleSessionSchema, SAMPLE_WORKER_ORDINAL_FLOOR, sampleWorkerId, type CopySampleSession } from "../../src/backend/app/composition/dashboard/copy-samples.js";
import configuredWorkflowSources from "../../config/dashboard-workflow-sources.json" with { type: "json" };
import { servesWorkflowRuns, WorkflowSourcePolicySchema } from "../../src/models/config/dashboard-workflow-sources.js";
import { liveStates, seedDigest, seedNamespace, seedRun, seedStates, type SeedSlot } from "./seed-run.js";
import { browserSystem, dryRunReachesBrowser, seedWaitGate } from "./seed-walk.js";

type SeedState = typeof seedStates[number];
type LiveState = typeof liveStates[number];
function reaches(workflow: AnyWorkflowDescriptor, state: SeedState | LiveState): boolean {
  if (state === "waiting") return seedWaitGate(workflow.id) !== undefined;
  return state !== "needs-duo" || dryRunReachesBrowser(workflow);
}
const dayMs = 86_400_000;
const workflowSources = WorkflowSourcePolicySchema.parse(configuredWorkflowSources);

export function pacificDayStart(now: Date): number {
  const day = searchPartitionDay(now);
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: PACIFIC_TIME_ZONE, hourCycle: "h23", hour: "numeric", minute: "numeric", second: "numeric" }).formatToParts(now);
  const part = (type: "hour" | "minute" | "second") => Number(parts.find(entry => entry.type === type)?.value);
  const start = now.getTime() - now.getUTCMilliseconds() - ((part("hour") * 60 + part("minute")) * 60 + part("second")) * 1000;
  if (searchPartitionDay(new Date(start)) !== day) return start + 3_600_000;
  return searchPartitionDay(new Date(start - 1)) === day ? start - 3_600_000 : start;
}

function dateAtOffset(today: number, daysAgo: number): string {
  return new Date(today - daysAgo * dayMs).toISOString().slice(0, 10);
}

function representedState({ lifecycle, pause }: Pick<RunRecord, "lifecycle" | "pause">): SeedState | undefined {
  if (lifecycle.state === "parked-write" || lifecycle.state === "terminal" && lifecycle.outcome === "interrupted") return "needs-review";
  if (pause?.state === "paused") return "paused";
  if (lifecycle.state === "parked-gate") return "waiting";
  if (lifecycle.state !== "terminal") return undefined;
  if (lifecycle.outcome === "done") return "succeeded";
  if (lifecycle.outcome === "failed" || lifecycle.outcome === "cancelled") return lifecycle.outcome;
  return undefined;
}

function seedCoverage(now: Date, existing: readonly RunRecord[], descriptors: readonly AnyWorkflowDescriptor[]) {
  const today = Date.parse(`${searchPartitionDay(now)}T00:00:00Z`);
  const days = Array.from({ length: 90 }, (_, daysAgo) => dateAtOffset(today, daysAgo));
  const weekByDay = new Map(days.map((day, offset) => [day, Math.floor(offset / 7)]));
  const presentDays = new Set<string>();
  const presentWeeks = new Map<string, Set<number>>();
  const recentStates = new Map<string, Set<SeedState>>();
  for (const descriptor of descriptors) {
    presentWeeks.set(descriptor.id, new Set());
    recentStates.set(descriptor.id, new Set());
  }
  for (const run of existing) {
    const day = searchPartitionDay(new Date(run.envelope.enqueuedAt));
    const week = weekByDay.get(day);
    if (week === undefined) continue;
    presentDays.add(day);
    presentWeeks.get(run.envelope.workflow)?.add(week);
    const state = representedState(run);
    if (week === 0 && state !== undefined) recentStates.get(run.envelope.workflow)?.add(state);
  }
  return { days, presentDays, presentWeeks, recentStates };
}

function planSeedRuns(now: Date, existing: readonly RunRecord[], descriptors: readonly AnyWorkflowDescriptor[]): readonly SeedSlot[] {
  const { days, presentDays, presentWeeks, recentStates } = seedCoverage(now, existing, descriptors);
  const slots: SeedSlot[] = [];
  presentDays.add(days[0]);
  const add = (workflow: SeedSlot["workflow"], state: SeedState, day: string) => {
    slots.push({ workflow, state, day });
    presentDays.add(day);
  };
  const settled = ["succeeded", "succeeded", "failed", "cancelled", "needs-review"] as const;
  for (const [index, descriptor] of descriptors.entries()) {
    for (const [stateIndex, state] of seedStates.entries()) {
      if (reaches(descriptor, state) && !recentStates.get(descriptor.id)?.has(state)) add(descriptor, state, days[1 + (index + stateIndex) % 6]);
    }
    for (let offset = 7; offset < days.length; offset += 7) {
      if (presentWeeks.get(descriptor.id)?.has(offset / 7)) continue;
      const span = Math.min(7, days.length - offset);
      add(descriptor, settled[(index + offset) % settled.length], days[offset + index % span]);
    }
  }
  for (const [offset, day] of days.entries()) {
    if (presentDays.has(day)) continue;
    add(descriptors[offset % descriptors.length], settled[offset % settled.length], day);
  }
  for (const [index, state] of seedStates.entries()) {
    const able = descriptors.filter(descriptor => reaches(descriptor, state));
    if (able.length > 0 && !slots.some(slot => slot.state === state)) add(able[index % able.length], state, days[1 + index]);
  }
  return slots;
}

const heldBy = (state: LiveState) => state === "running" || state === "needs-duo" ? "busy" as const : state === "cancelling" ? "stopping" as const : undefined;
const spareWorkers = ["idle", "waiting", "starting", "stopped"] as const;

type QueueCapabilities = (workflowId: string) => Readonly<{ groupedBatchLayout?: boolean }> | undefined;

function planLiveRuns(now: Date, descriptors: readonly AnyWorkflowDescriptor[], capabilities: QueueCapabilities, profileId: string) {
  const day = searchPartitionDay(now);
  let ordinal = SAMPLE_WORKER_ORDINAL_FLOOR;
  const slots: SeedSlot[] = [];
  const batches: { sessionId: string; workflow: AnyWorkflowDescriptor }[] = [];
  const sessions: { session: Omit<CopySampleSession, "browsers" | "runId">; state: LiveState | typeof spareWorkers[number]; workflow: AnyWorkflowDescriptor }[] = [];
  for (const workflow of descriptors) {
    for (const [order, state] of liveStates.entries()) {
      if (!reaches(workflow, state)) continue;
      const held = heldBy(state);
      if (held === undefined) { slots.push({ workflow, state, day, live: { order } }); continue; }
      const session = { workflow: workflow.id, ordinal: ++ordinal, state: held, startedAt: now.toISOString() };
      slots.push({ workflow, state, day, live: { order, workerId: sampleWorkerId(session) } });
      sessions.push({ session, state, workflow });
    }
    if (capabilities(workflow.id)?.groupedBatchLayout === true) {
      const sessionId = deriveStableUuid(seedNamespace, `batch/${profileId}/${workflow.id}/${day}`);
      for (const state of ["succeeded", "cancelled"] as const) slots.push({ workflow, state, day, live: { order: liveStates.length, sessionId } });
      batches.push({ sessionId, workflow });
    }
  }
  const browsered = descriptors.filter(workflow => workflowProjections(workflow).systems.length > 0);
  for (const [index, state] of spareWorkers.entries()) {
    const workflow = browsered[index % browsered.length];
    sessions.push({ session: { workflow: workflow.id, ordinal: ++ordinal, state, startedAt: now.toISOString() }, state, workflow });
  }
  return { slots, sessions, batches };
}

function sampleSession({ session, state, workflow }: ReturnType<typeof planLiveRuns>["sessions"][number], run: RunRecord | undefined): CopySampleSession {
  const systems = BrowserSystemIdSchema.array().parse(workflowProjections(workflow).systems);
  const active = state !== "needs-duo" ? systems[0]
    : run?.lifecycle.state === "running" ? browserSystem(workflow, run.lifecycle.currentNodeId) : undefined;
  if (state === "needs-duo" && active === undefined) throw new Error(`seed-copy-duo-system-missing: ${workflow.id}`);
  const browsers = systems.map(system => ({ system, duo: state === "needs-duo" && system === active,
    health: system !== active || state === "idle" || state === "stopped" ? "authenticated" as const
      : state === "needs-duo" || state === "starting" || state === "waiting" ? "starting" as const : "unknown" as const }));
  return CopySampleSessionSchema.parse({ ...session, ...(run === undefined ? {} : { runId: run.envelope.runId, startedAt: run.envelope.enqueuedAt }), browsers });
}

const seedInputs = new Map<string, unknown>([
  ["person-lookup", { name: "Example, Person" }],
  ["separations", { documentNumber: "4510", timekeeperName: "Synthetic Timekeeper", timekeeperInitials: "ST" }],
  ["onboarding", ONBOARDING_INPUT_EXAMPLE],
  ["work-study", canonicalInputSamples(WorkStudyCanonicalInput)[0]],
  ["i9-check-start", I9_CHECK_START_EXAMPLE],
  ["oath-upload", canonicalInputSamples(OathUploadCanonicalInput)[0]],
  ["emergency-contact", {
    document: OCR_INPUT_EXAMPLE.document, readingId: OCR_INPUT_EXAMPLE.readingId, reading: OCR_INPUT_EXAMPLE.reading,
    roster: null, onbaseFiling: "skip",
  }],
  ["oath-signature", canonicalInputSamples(OathSignatureCanonicalInput)[0]],
  [ucpathCheckWorkflow.id, canonicalInputSamples(ucpathCheckWorkflow.canonicalInput)[0]],
  [ucpathTransactionLookupWorkflow.id, canonicalInputSamples(ucpathTransactionLookupWorkflow.canonicalInput)[0]],
  [onbaseLookupWorkflow.id, canonicalInputSamples(onbaseLookupWorkflow.canonicalInput)[0]],
]);

function seedInput(workflow: AnyWorkflowDescriptor, raw = seedInputs.get(workflow.id)): RunRecord["input"] {
  if (raw === undefined) throw new Error(`seed-copy-input-missing: ${workflow.id}`);
  const protectedBindings = workflow.protectedInputs?.map(declaration => ({
    ...declaration, kind: "protected-store" as const,
    valueId: deriveStableUuid(seedNamespace, `${workflow.id}/${declaration.name}`),
  })) ?? [];
  return RunRecordSchema.shape.input.parse({
    raw,
    parsed: { schemaHash: deriveSchemaHash(workflow.canonicalInput, "output"), protectedBindings,
      value: workflow.canonicalInput.parse(workflow.input.parse(raw)) },
    ingressSchemaHash: deriveSchemaHash(workflow.input, "input"),
  });
}

function seedNotifications(runs: readonly ReturnType<typeof seedRun>[], profileId: string, now: Date) {
  const latest = new Date(Math.min(now.getTime(), Date.parse(`${searchPartitionDay(now)}T20:00:00.000Z`))).toISOString();
  const example = (state: SeedState) => {
    const found = runs.find(row => row.state === state);
    if (found === undefined) throw new Error(`seed-copy-notification-missing-example: ${state}`);
    return { links: [{ kind: "run", runId: found.run.envelope.runId }], at: found.run.updatedAt };
  };
  const waits = runs.some(row => row.state === "waiting");
  const sources = {
    failed: example("failed"),
    "gate-waiting": waits ? example("waiting") : undefined,
    "write-parked": example("needs-review"),
    repeating: example("failed"),
    storage: { links: [{ kind: "storage", diagnosticFingerprint: seedDigest }], at: latest },
    "verified-done": example("succeeded"),
    "operator-confirmed": example("succeeded"),
    "backfill-gap": { links: [], at: latest },
    command: { links: [{ kind: "command-result", commandId: deriveStableUuid(seedNamespace, `command/${profileId}`) }], at: latest },
  };
  return NotificationTriggerSchema.options.flatMap(trigger => {
    const source = sources[trigger];
    if (source === undefined) return [];
    const { links, at } = source;
    const key = `notification/${profileId}/${trigger}`;
    const count = trigger === "repeating" ? 3 : 1;
    return NotificationRecordSchema.parse({
      notificationId: deriveStableUuid(seedNamespace, key), actorId: LOCAL_OPERATOR_ACTOR_ID, dedupeFingerprint: sha256Hex(key),
      trigger, channel: trigger === "verified-done" || trigger === "operator-confirmed" ? "inbox" : "ping", status: "unread", snooze: { state: "not-snoozed" },
      title: `Synthetic ${notificationTitle(trigger)}`, summary: `Synthetic example for ${notificationTitle(trigger).toLowerCase()}.`, links,
      count, lastSeenAt: at, version: count, createdAt: at, updatedAt: at,
    });
  });
}

type SeedOptions = Parameters<typeof seedRun>[1];
type RunInputFor = (slot: SeedSlot) => unknown;

function boundInputs(slots: readonly SeedSlot[], inputFor: RunInputFor | undefined) {
  const shared = new Map<AnyWorkflowDescriptor, RunRecord["input"]>();
  return slots.map((slot): Readonly<{ slot: SeedSlot; bound: Pick<SeedOptions, "input" | "itemId"> }> => {
    const { workflow } = slot;
    const sample = inputFor?.(slot);
    if (sample !== undefined) {
      const input = seedInput(workflow, sample);
      return { slot, bound: { input, itemId: deriveItemId(workflow.id, workflowPlanning(workflow).matchKey(input.parsed.value)) } };
    }
    const input = shared.get(workflow) ?? seedInput(workflow);
    shared.set(workflow, input);
    return { slot, bound: { input } };
  });
}

function seedRuns(slots: readonly SeedSlot[], options: Omit<SeedOptions, "input" | "itemId" | "attempt">, inputFor: RunInputFor | undefined) {
  const planned = boundInputs(slots, inputFor).map(({ slot, bound }) => ({ slot, bound, row: seedRun(slot, { ...options, ...bound }) }));
  const latest = new Map<string, number>(), attempts = new Map<string, number>();
  const inOrder = planned.map(({ row }) => row.run.envelope).sort((left, right) => left.enqueuedAt.localeCompare(right.enqueuedAt));
  for (const { runId, itemId } of inOrder) {
    const attempt = (latest.get(itemId) ?? 0) + 1;
    latest.set(itemId, attempt);
    attempts.set(runId, attempt);
  }
  return planned.map(({ slot, bound, row }) => {
    const attempt = attempts.get(row.run.envelope.runId);
    return attempt === 1 ? row : seedRun(slot, { ...options, ...bound, attempt });
  });
}

type SeedModule = Readonly<{ descriptor: AnyWorkflowDescriptor }>;

export function planCopySeed(input: Readonly<{ now: Date; existing: readonly RunRecord[]; modules: readonly SeedModule[];
  capabilities: QueueCapabilities; profileId: string; buildId: string; inputFor?: RunInputFor }>) {
  const { now, profileId } = input;
  const descriptors = input.modules.map(({ descriptor }) => descriptor).filter(descriptor => servesWorkflowRuns(workflowSources[descriptor.id]));
  const live = planLiveRuns(now, descriptors, input.capabilities, profileId);
  const todayStart = pacificDayStart(now);
  const runs = seedRuns([...planSeedRuns(now, input.existing, descriptors), ...live.slots], { profileId, now, buildId: input.buildId, todayStart }, input.inputFor);
  const notifications = seedNotifications(runs, profileId, now);
  const batches = live.batches.map(({ sessionId, workflow }) => {
    const startedAt = runs.find(row => row.run.sessionId === sessionId)?.run.envelope.enqueuedAt;
    if (startedAt === undefined) throw new Error("seed-copy-batch-empty");
    return RunSessionRecordSchema.parse({ sessionId, workflow: workflow.id, startedAt, createdAt: startedAt, groupInQueue: true, version: 1,
      origin: { kind: "start-plan", startPlanId: deriveStableUuid(seedNamespace, `plan/${sessionId}`), actorId: LOCAL_OPERATOR_ACTOR_ID } });
  });
  const byState = Object.fromEntries(seedStates.map(state => [state, 0]));
  const todayByState = Object.fromEntries(liveStates.map(state => [state, 0]));
  const byNotificationKind = Object.fromEntries(NotificationTriggerSchema.options.map(kind => [kind, 0]));
  const sessionsByState: Record<string, number> = {};
  for (const row of runs) {
    if ("live" in row) todayByState[row.state] += 1;
    else byState[row.state] += 1;
  }
  for (const { trigger } of notifications) byNotificationKind[trigger] += 1;
  const sessions = live.sessions.map(planned => {
    const workerId = sampleWorkerId(planned.session);
    const run = runs.find(row => row.run.lifecycle.state === "running" && row.run.lifecycle.workerId === workerId);
    sessionsByState[planned.state] = (sessionsByState[planned.state] ?? 0) + 1;
    return { workerId, payload: sampleSession(planned, run?.run) };
  });
  return { runs, notifications, batches, sessions, counts: { byState, todayByState, sessionsByState, byNotificationKind } };
}
