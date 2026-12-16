import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, it, vi } from "vitest";
import { createOperatorProjection, createOperatorRunDetail } from "../../../../src/backend/app/composition/dashboard/operator.js";
import { readRunAttemptHistoryBody } from "../../../../src/backend/runs/queries/run-detail/read-lane.js";
import { createTransactionHistory } from "../../../../src/backend/storage/sqlite/transaction-history.js";
import { verifyShellCommandEffect } from "../../../../src/dashboard/app/commands/command-dispatch.js";
import { CommandExecutor } from "../../../../src/dashboard/app/commands/command-executor.js";
import { READBACK_WAITS_MS, RETRIED_READ_DEADLINE_MS } from "../../../../src/dashboard/app/commands/command-readback.js";
import { createDashboardClient } from "../../../../src/dashboard/client/index.js";
import { ItemAttemptHistoryRequestSchema } from "../../../../src/models/dashboard/item-attempt-history.js";
import { searchPartitionDay } from "../../../../src/models/dashboard/search-calendar.js";
import { CommandRequestSchema, CommandResultSchema } from "../../../../src/rules/commands/commands.js";
import { FingerprintSchema } from "../../../../src/rules/identity/ids.js";
import { createEmergencyContactRetryWorld } from "../../../support/helpers/backend/emergency-contact-retry-world.js";

const world = createEmergencyContactRetryWorld();
afterEach(() => { vi.useRealTimers(); return world.cleanup(); });
afterAll(world.releaseTemplates);

async function reopenedBatch() {
  const f = await world.fixture({ failures: 0, filingFailures: 1 });
  const [member] = f.children(); assert.ok(member);
  const filings = f.database.authority.runs.listChildren(member.envelope.runId);
  const failed = filings.find(run => !filings.some(next => next.envelope.retryOf === run.envelope.runId)); assert.ok(failed);
  assert.equal(f.canonical.kernel.execute(f.runCommand("retry", f.current(failed.envelope.runId))).state, "applied");
  return f;
}

const lostDayRead = (status: number, code: string, retryable: boolean) => Response.json({ state: "error", code, message: code, retryable }, { status });
const OVERTAKEN = () => lostDayRead(500, "PROJECTION_DEGRADED", true);
type DayScript = (read: number, tab: string | null, signal: AbortSignal | null | undefined) => Response | Promise<Response> | undefined;

function servedClient(f: Awaited<ReturnType<typeof reopenedBatch>>, script: DayScript = () => undefined) {
  const { database, clock, resolve } = f, reader = f.canonical.lifecycle, descriptors = { resolve };
  const stateRoot = f.harness.authority.stateRoot;
  const projection = createOperatorProjection({ database, stateRoot, clock, reader, appVersion: "0.1.0",
    descriptorSetHash: FingerprintSchema.parse("a".repeat(64)), ledger: createTransactionHistory(database.authority), descriptors });
  projection.rebuildFromAuthority();
  const detail = createOperatorRunDetail({ database, stateRoot, projection, runReader: reader, canonical: { database, reader, descriptors } });
  const reads: string[] = [], posts: string[] = [];
  const client = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async (input, init) => {
    const url = new URL(String(input)); reads.push(url.pathname);
    if (url.pathname === "/api/v1/commands" && typeof init?.body === "string") {
      posts.push(init.body);
      const result = f.canonical.kernel.execute(CommandRequestSchema.parse(JSON.parse(init.body)));
      projection.refreshRun(f.current().envelope.runId);
      return Response.json(result);
    }
    if (url.pathname === "/api/v1/dashboard") return await script(reads.filter(path => path === "/api/v1/dashboard").length, new Headers(init?.headers).get("x-relay-tab"), init?.signal)
      ?? Response.json(projection.buildDashboardDayWire(url.searchParams.get("day") ?? ""));
    const history = /^\/api\/v1\/runs\/([^/]+)\/attempt-history$/u.exec(url.pathname)?.[1];
    if (history !== undefined) return new Response(await readRunAttemptHistoryBody(detail, history, ItemAttemptHistoryRequestSchema.parse({ cursor: url.searchParams.get("cursor") ?? undefined })), { headers: { "content-type": "application/json" } });
    return Response.json({ code: "UNSERVED", message: url.pathname }, { status: 500 });
  } });
  const dayReads = () => reads.filter(path => path === "/api/v1/dashboard").length;
  return { client, projection, reads, posts, dayReads };
}

function cancelOf(f: Awaited<ReturnType<typeof reopenedBatch>>) {
  const root = f.current();
  return { request: CommandRequestSchema.parse({ ...f.runCommand("retry", root), commandId: randomUUID(), type: "cancel" }), day: searchPartitionDay(new Date(root.envelope.enqueuedAt)) };
}

function executeCancel(served: ReturnType<typeof servedClient>, request: ReturnType<typeof cancelOf>["request"], day: string) {
  const scope = { actorId: request.requestedBy, client: served.client, authority: {}, dayRequest: { day } };
  return new CommandExecutor(() => scope).execute(request, { scope, readback: (child, reply) => verifyShellCommandEffect(served.client, day, child, reply) });
}

it.each([
  { lost: "served", script: undefined, dayReads: 1 },
  { lost: "overtaken", script: (read: number) => read === 1 ? OVERTAKEN() : undefined, dayReads: 2 },
])("confirms an applied Cancel of a reopened Emergency Contact batch when its first day read is $lost", async ({ script, dayReads }) => {
  const f = await reopenedBatch();
  const served = servedClient(f, script), { request, day } = cancelOf(f);
  const reply = CommandResultSchema.parse(f.canonical.kernel.execute(request));
  assert.equal(reply.state, "applied");
  served.projection.refreshRun(f.current().envelope.runId);
  const verified = await verifyShellCommandEffect(served.client, day, request, reply);
  assert.equal(verified.state, "matched", JSON.stringify({ reads: served.reads }));
  assert.equal(served.dayReads(), dayReads);
});

it("settles a Cancel uncertain with one POST and aborts the read when its day read is lost and the read after it never answers", async () => {
  const f = await reopenedBatch();
  let unanswered: AbortSignal | null | undefined;
  const served = servedClient(f, (read, _tab, signal) => {
    if (read === 1) return OVERTAKEN();
    unanswered = signal;
    return new Promise<Response>(() => undefined);
  }), { request, day } = cancelOf(f);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const outcome = executeCancel(served, request, day);
  await vi.advanceTimersByTimeAsync((READBACK_WAITS_MS[1] ?? 0) + RETRIED_READ_DEADLINE_MS);
  assert.equal(unanswered?.aborted, true);
  assert.equal((await outcome).kind, "uncertain");
  assert.equal(served.posts.length, 1);
  assert.equal(served.dayReads(), 2);
});

it("leaves a same-tab foreground day read held through a Cancel readback retry to finish", async () => {
  const f = await reopenedBatch();
  let release: (() => void) | undefined, arrived: (() => void) | undefined;
  const firstLost = new Promise<void>(resolve => { arrived = resolve; });
  const tabs: (string | null)[] = [];
  const served = servedClient(f, (read, tab) => {
    tabs.push(tab);
    if (read === 1) { arrived?.(); return OVERTAKEN(); }
    if (tab === null) return undefined;
    return new Promise<Response>(resolve => { release = () => resolve(Response.json(served.projection.buildDashboardDayWire(day))); });
  }), { request, day } = cancelOf(f);
  const outcome = executeCancel(served, request, day);
  await firstLost;
  const foreground = served.client.dashboardDay(day);
  assert.equal((await outcome).kind, "confirmed");
  release?.();
  assert.equal((await foreground).day, day);
  assert.equal(served.posts.length, 1);
  assert.deepEqual(tabs.map(tab => tab !== null), [false, true, false]);
});
