import assert from "node:assert/strict";
import { copyFileSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { it, vi } from "vitest";
import * as accounts from "../../../../../src/backend/accounts/chatgpt-account-service.js";
import { composeDashboardRuntime } from "../../../../../src/backend/app/composition/dashboard/compose.js";
import { composeProfileRuntime } from "../../../../../src/backend/app/composition/profile-runtime.js";
import { rebuildRuntimeIsolation } from "../../../../../src/backend/app/config/runtime-isolation.js";
import { CHATGPT_OCR_MODEL } from "../../../../../src/backend/processing/providers/chatgpt-ocr-adapter.js";
import * as logs from "../../../../../src/backend/storage/events/log-writer.js";
import { openDashboardLogReader } from "../../../../../src/backend/storage/sqlite/profile-local-databases.js";
import type { DashboardApp } from "../../../../../src/backend/transports/http/routes/api-types.js";
import { StorageHealthConcernSchema } from "../../../../../src/rules/notifications/notification-triggers.js";
import { createBoundProfileFixture, openBoundDatabaseFixture } from "../../../../support/helpers/admission-fixture.js";
import { chatGptFixture, completedOcrStream } from "../../../../support/helpers/chatgpt-account-fixtures.js";
import { systemClock } from "../../../../../src/rules/time/clock.js";
import { notificationFirstPasses } from "../../../../support/helpers/dashboard/notification-first-passes.js";
import { faultAuthoritySnapshot, assertHttpFaultOnly, exactHttpFaultLoopDelay } from "../../../../support/helpers/backend/http-route-harness.js";

function traceHealthWorker(lifetime: Awaited<ReturnType<typeof createBoundProfileFixture>>["lifetime"], mark: (phase: string) => void) {
  const share = lifetime.share.bind(lifetime);
  return vi.spyOn(lifetime, "share").mockImplementation(child => {
    if (!child.spawnargs.some(arg => arg.endsWith("witness-write-worker.ts"))) return share(child);
    mark("fork");
    child.on("message", (message: unknown) => {
      if (typeof message === "object" && message !== null && "kind" in message && message.kind === "ready") mark("ready");
    });
    child.once("close", () => mark("close"));
    const transfer = share(child);
    child.send = new Proxy(child.send.bind(child), {
      apply(send, receiver: typeof child, args: Parameters<typeof child.send>) {
        if (Array.isArray(args[0])) mark("send");
        return send.apply(receiver, args);
      },
    });
    return transfer;
  });
}

it("traces the OCR health write after readiness without counting admission as a write", async () => {
  const f = await openBoundDatabaseFixture("ocr-health-trace", systemClock, {
    profileFixture: () => createBoundProfileFixture({ sharedMachine: true }),
  });
  try {
    const phases: string[] = [];
    using _trace = traceHealthWorker(f.profile.lifetime, phase => phases.push(phase));
    const at = systemClock.now().toISOString();
    await f.database.dashboard.writeNotificationHealth([
      { concern: "disk-space", active: false, occurrence: 0, observedAt: at, createdAt: at, samples: [] },
    ]);
    assert.deepEqual(phases, ["fork", "ready", "send", "close"]);
  } finally { await f.close(); }
});

it("the actual selected dashboard Test OCR uses its account, fixed page and shared reader without a workflow execution", async () => {
  const profile = await createBoundProfileFixture({ sharedMachine: true }), transport = await chatGptFixture(profile.admission);
  const start = performance.now();
  using _trace = traceHealthWorker(profile.lifetime, phase => console.info("OCR health worker", phase, Math.round(performance.now() - start), "ms"));
  for (const file of ["package.json", "package-lock.json"]) copyFileSync(file, join(profile.workspace, file));
  const createAccount = accounts.createChatGptAccountService;
  let account: accounts.ChatGptAccountService | undefined, app: DashboardApp | undefined;
  const factory = vi.spyOn(accounts, "createChatGptAccountService").mockImplementation(options => {
    account = createAccount({ ...options, fetch: transport.transport }); return account;
  });
  const runtime = composeProfileRuntime({ admission: profile.machine, clock: transport.clock, hostFacts: { primaryDisplay: null } });
  const active = runtime.storage.session.signIn({ email: "fixture@ucsd.edu", password: "disposable-fixture-password", at: transport.clock.now().toISOString() });
  assert.equal(active.state, "active");
  if (active.state !== "active") throw new Error("synthetic selected context required");
  let dashboard: Awaited<ReturnType<typeof composeDashboardRuntime>> | undefined;
  const writerFactory = vi.spyOn(logs, "startLogWriter");
  try {
    let healthOutcome: string | undefined;
    const nextPass = notificationFirstPasses();
    void nextPass().then(outcome => { healthOutcome = outcome; });
    dashboard = await composeDashboardRuntime({ lifetimeLock: profile.lifetime, admission: profile.machine, profile: { runtime, token: active.token },
      repoRoot: profile.workspace, clock: transport.clock, isolation: rebuildRuntimeIsolation, backendPortOverride: 0, frontendPortOverride: 0, env: {},
      loopDelay: exactHttpFaultLoopDelay,
      httpServerStarter: async input => { app = input.app; return { port: 12345, close: async () => undefined }; } });
    assert.ok(app); assert.ok(account);
    const writer = writerFactory.mock.results[0];
    assert.ok(writer?.type === "return", "composed log writer started");
    const headers = { host: "127.0.0.1", origin: "http://127.0.0.1", "content-type": "application/json" };
    const actualApp = app;
    const invoke = (body = "{}", signal?: AbortSignal) => actualApp.request("http://127.0.0.1/api/v1/settings/chatgpt-account/test-ocr", { method: "POST", headers, body, signal });
    const missing = await invoke(); assert.equal((await missing.json() as { state: string }).state, "refused");
    assert.equal(transport.calls.filter(call => call.url.endsWith("/responses")).length, 0);
    const debugRecords = () => {
      const reader = openDashboardLogReader(profile.stateRoot, profile.admission.profileBinding, 500);
      try { return reader.page({ after: 0, limit: 500 }); } finally { reader.close(); }
    };
    const unsignedFaults = await vi.waitFor(async () => {
      await writer.value.flush();
      const records = debugRecords()
        .filter(record => record.payload.kind === "debug" && record.payload.event.area === "chatgpt-inference");
      assert.equal(records.length, 1);
      return records;
    });
    const attempt = await account.signIn({ usePlan: true }); await transport.callback(attempt); await attempt.completion;
    transport.setResponse(init => {
      assert.equal(typeof init.body, "string");
      if (typeof init.body !== "string") throw new Error("synthetic OCR request must be JSON");
      const body = JSON.parse(init.body) as { model: string; store: boolean; stream: boolean; input: { content: { type: string; text?: string; filename?: string }[] }[] };
      assert.equal(body.model, CHATGPT_OCR_MODEL); assert.equal(body.store, false); assert.equal(body.stream, true);
      const content = body.input[0]?.content; assert.ok(content);
      assert.equal(content[1]?.type, "input_file"); assert.equal(content[1]?.filename, "page.pdf");
      const instruction = content[0]?.text; assert.ok(instruction);
      const marker = "Use exactly this invocation metadata: ", index = instruction.indexOf(marker); assert.ok(index >= 0);
      const metadata: unknown = JSON.parse(instruction.slice(index + marker.length));
      assert.ok(typeof metadata === "object" && metadata !== null);
      return new Response(completedOcrStream(JSON.stringify({ ...metadata, pageKind: "oath", record: { answers: {
        printedName: { state: "read", raw: "Example, Avery", confidence: 1 }, employeeId: { state: "read", raw: "10800000", confidence: 1 },
        signatureDate: { state: "read", raw: "07/21/2026", confidence: 1 }, employeeSigned: { state: "read", raw: "yes", confidence: 1 }, officerSigned: { state: "read", raw: "yes", confidence: 1 },
      } } }), CHATGPT_OCR_MODEL), { headers: { "content-type": "text/event-stream" } });
    });
    await account.readAuthority();
    const profileBytes = () => {
      const files = new Map<string, { device: number; inode: number; mode: number; bytes?: Buffer }>();
      const visit = (relative: string): void => {
        const path = join(profile.stateRoot, relative), stat = lstatSync(path);
        assert.equal(stat.isSymbolicLink(), false);
        files.set(relative, { device: stat.dev, inode: stat.ino, mode: stat.mode,
          ...(stat.isDirectory() ? {} : { bytes: readFileSync(path) }) });
        if (stat.isDirectory()) for (const name of readdirSync(path).sort()) visit(join(relative, name));
      };
      visit(""); return files;
    };
    const context = runtime.storage.selectedContext(active.token);
    await vi.waitFor(() => {
      assert.equal(healthOutcome, "completed", "initial notification pass must settle before the OCR snapshot");
      assert.ok(StorageHealthConcernSchema.options.every(concern => concern === "outbox-stalled"
        || context.database.authority.notificationHealth.get(concern) !== undefined));
    }, { timeout: 30_000, interval: 50 });
    const metadata = context.database.getMeta(), generation = metadata.authorityGeneration;
    const faultOwner = { database: context.database, stateRoot: profile.stateRoot, debug: debugRecords };
    using mirror = new DatabaseSync(join(profile.stateRoot, "dashboard.db"), { readOnly: true });
    using timeline = new DatabaseSync(join(profile.stateRoot, "timeline.db"), { readOnly: true });
    await writer.value.flush();
    const mirrorSchema = mirror.prepare("SELECT * FROM sqlite_schema ORDER BY type, name");
    const mirrorOwner = mirror.prepare("SELECT * FROM log_owner");
    const beforeMirrorSchema = mirrorSchema.all(), beforeMirrorOwner = mirrorOwner.all();
    const timelineRows = timeline.prepare("SELECT * FROM timeline_events ORDER BY cursor");
    const beforeTimeline = timelineRows.all();
    const beforeFault = faultAuthoritySnapshot(faultOwner), debugBefore = debugRecords().length;
    const before = profileBytes();
    type DebugIdentity = readonly [area: string, code: string];
    const expectedDebug: DebugIdentity[] = [];
    const unchanged = async (...added: DebugIdentity[]) => {
      expectedDebug.push(...added);
      await writer.value.flush();
      const after = profileBytes(); assert.deepEqual([...after.keys()], [...before.keys()]);
      for (const [path, value] of after) {
        const prior = before.get(path); assert.ok(prior, path);
        assert.equal(value.device, prior.device, `profile device changed: ${path}`);
        assert.equal(value.inode, prior.inode, `profile inode changed: ${path}`);
        assert.equal(value.mode, prior.mode, `profile mode changed: ${path}`);
        assert.equal(value.bytes === undefined, prior.bytes === undefined, `profile file type changed: ${path}`);
        if (value.bytes !== undefined) {
          assert.ok(prior.bytes);
          if (!["state.db", "state.db-wal", "state.db-shm", "dashboard.db-wal", "dashboard.db-shm", "timeline.db-shm"].includes(path)) {
            assert.equal(value.bytes.equals(prior.bytes), true, `profile bytes changed: ${path}`);
          }
        }
      }
      assertHttpFaultOnly(faultOwner, beforeFault, expectedDebug.length);
      const newDebug = debugRecords().slice(debugBefore);
      assert.deepEqual(newDebug.map(({ payload }) => payload.kind === "debug" ? [payload.event.area, payload.event.code] : payload.kind),
        expectedDebug, "Test OCR appends only the expected diagnostics");
      assert.deepEqual(timelineRows.all(), beforeTimeline, "Test OCR adds no timeline events");
      assert.deepEqual(mirrorSchema.all(), beforeMirrorSchema, "dashboard.db schema stays unchanged");
      assert.deepEqual(mirrorOwner.all(), beforeMirrorOwner, "dashboard.db owner stays unchanged");
      assert.deepEqual(context.database.getMeta(), metadata);
    };
    assert.equal((await (await invoke('{"page":"foreign"}')).json() as { state: string }).state, "refused");
    assert.equal(transport.calls.filter(call => call.url.endsWith("/responses")).length, 0);
    await unchanged(["request", "CHATGPT_OCR_INVALID"]);
    const response = await invoke(); assert.deepEqual(await response.json(), { state: "completed", model: CHATGPT_OCR_MODEL });
    assert.equal(transport.calls.filter(call => call.url.endsWith("/responses")).length, 1); await unchanged();
    transport.setResponse(() => Response.json({ error: { code: "subscription_sharing_unsupported_capability" } }, { status: 400 }));
    const failed = await invoke(); assert.equal((await failed.json() as { code: string }).code, "CHATGPT_REQUEST_REJECTED");
    await unchanged(["chatgpt-inference", "CHATGPT_REQUEST_REJECTED"], ["request", "CHATGPT_REQUEST_REJECTED"]);
    const inferenceFaults = debugRecords().filter(record => record.payload.kind === "debug" && record.payload.event.area === "chatgpt-inference");
    assert.equal(inferenceFaults.length, 2);
    assert.deepEqual(inferenceFaults[0], unsignedFaults[0]);
    assert.ok(inferenceFaults[0].cursor < inferenceFaults[1].cursor);
    assert.notEqual(inferenceFaults[0].eventId, inferenceFaults[1].eventId);
    const unsigned = inferenceFaults[0].payload; assert.equal(unsigned.kind, "debug");
    if (unsigned.kind !== "debug") throw new Error("unsigned inference diagnostic required");
    assert.equal(unsigned.event.code, "CHATGPT_ACCOUNT_EXPIRED");
    assert.equal(unsigned.event.reason, "auth-account");
    assert.equal(unsigned.event.status, undefined);
    assert.equal(unsigned.event.method, undefined); assert.equal(unsigned.event.route, undefined);
    assert.deepEqual(unsigned.event.chatGptInference, { operation: "ocr", path: "auth-account", contentType: "missing", providerCode: "none" });
    const payload = inferenceFaults[1].payload; assert.equal(payload.kind, "debug");
    if (payload.kind !== "debug") throw new Error("inference diagnostic required");
    assert.notEqual(unsigned.event.correlationId, payload.event.correlationId);
    assert.equal(payload.event.code, "CHATGPT_REQUEST_REJECTED");
    assert.equal(payload.event.reason, "http-error");
    assert.equal(payload.event.method, "POST"); assert.equal(payload.event.route, "/v1/responses");
    assert.equal(payload.event.status, 400);
    assert.deepEqual(payload.event.chatGptInference, { operation: "ocr", path: "http-error", contentType: "application/json", hasBody: true,
      providerCode: "subscription_sharing_unsupported_capability",
      transport: { source: "injected", status: 400, contentType: "application/json", hasBody: true, redirected: false, target: "missing" } });
    const cancellation = new AbortController();
    transport.setResponse(() => { cancellation.abort(); return new Response(completedOcrStream("synthetic"), { headers: { "content-type": "text/event-stream" } }); });
    const cancelled = await invoke("{}", cancellation.signal); assert.equal((await cancelled.json() as { code: string }).code, "CHATGPT_OCR_CANCELLED");
    await unchanged(["chatgpt-inference", "CHATGPT_OCR_CANCELLED"], ["request", "CHATGPT_OCR_CANCELLED"]);
    assert.equal(context.database.getMeta().authorityGeneration, generation);
    assert.equal(factory.mock.calls[0]?.[0].admission, context.admission);
    assert.equal(factory.mock.calls[0]?.[0].stateRoot, profile.stateRoot);
  } finally { if (dashboard !== undefined) await dashboard.stop(); else await runtime.logout.close(); writerFactory.mockRestore(); factory.mockRestore(); await transport.cleanup(); await profile.close(); }
});
