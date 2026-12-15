import { randomUUID } from "node:crypto";
import { createWorkerDirectiveTestWorld } from "../../../../support/helpers/backend/worker-directive-world.js";
import { personLookupQueuedRun } from "../../../../support/helpers/phase1f-executor-harness.js";
import { runWorkerLoop } from "../../../../../src/backend/runtime/workers/worker-loop.js";
import { createWorkerChildChannel } from "../../../../../src/backend/runtime/workers/worker-child-channel.js";
import assert from "node:assert/strict";
import { afterEach, describe, it, vi } from "vitest";
import { createDashboardPoolTestWorld } from "../../../../support/helpers/backend/dashboard-pool-world.js";
import { argValue } from "../../../../support/helpers/backend/fake-worker-port.js";
import { requireStoppedPool, WORKER_EXIT_OBSERVATION_TIMEOUT_MS, WORKER_GRACEFUL_STOP_TIMEOUT_MS, WORKER_SIGTERM_TIMEOUT_MS } from "../../../../../src/backend/runtime/workers/worker-pool.js";
import { createBrowserRoots, workerProfileDirectory } from "../../../../../src/backend/storage/browser-roots.js";

const { WORKFLOW, WORKER_1, openControlHarness, envelope, settleMicrotasks, view, memberTarget, planWorkers, dashboardLaunch, launchCommands, cleanup } = createDashboardPoolTestWorld();

describe("the composed worker pool through the kernel", () => {
  afterEach(cleanup);

  it("wakes the finished worker on dashboard shutdown before its idle repoll", async () => {
    const dashboard = await openControlHarness({ exitOnStop: false });
    await planWorkers(dashboard, 1);
    await settleMicrotasks();
    const [port] = dashboard.children;
    assert.ok(port);
    const world = createWorkerDirectiveTestWorld();
    try {
      const h = await world.loopHarness({ exitWhenIdle: false });
      assert.equal(port.workerId, h.deps.workerId);
      h.authority.database.authority.runs.enqueue(personLookupQueuedRun());
      const empty = Promise.withResolvers<void>();
      const unexpected = (): never => { throw new Error("unexpected worker control"); };
      let stopped = false;
      const child = createWorkerChildChannel({ clock: h.deps.clock, send: unexpected, onStop: () => { stopped = true; },
        handlers: { refreshBrowser: unexpected, reopenBrowser: unexpected, checkParkedWrite: unexpected,
          closeForRemoval: unexpected, pause: unexpected, resume: unexpected } });
      const looping = runWorkerLoop({ ...h.deps, idleRepollMs: 30_000, watchForWork: child.watchForWork,
        claimTurn: { begin: child.beginRun, end: child.endRun }, controlPoll: () => stopped ? "stop" : "run",
        claimNext: async (request, sessions) => {
          const result = await h.deps.claimNext(request, sessions);
          if (result.state === "refused" && result.refusal.reason === "none-eligible") empty.resolve();
          return result;
        } });
      try {
        await Promise.race([empty.promise, looping]);
        await settleMicrotasks();
        const lifecycle = h.authority.database.authority.runs.listByWorkflow(WORKFLOW)[0]?.lifecycle;
        assert.ok(lifecycle?.state === "terminal" && lifecycle.outcome === "done");
        const [idle] = h.scheduler.pending();
        assert.ok(idle);
        assert.equal(idle.deadlineMonotonicMs - h.deps.clock.monotonicMs(), 30_000);
        const stopping = dashboard.workers.pool.stopAll("shutdown");
        await settleMicrotasks();
        const message = port.sent.at(-1);
        assert.deepEqual(message, { kind: "worker-stop", reason: "shutdown", mode: "after-run" });
        child.receive(message);
        assert.ok(stopped);
        assert.ok(idle.cancelled(), "terminal run, empty claim, 30000 ms repoll armed, dashboard shutdown received but idle wait still pending");
        assert.equal((await looping).stopped, "stop-directive");
        assert.equal(view(dashboard).state, "stopping");
        port.exit(0, null);
        requireStoppedPool(await stopping);
      } finally {
        h.stop.abort();
        await looping;
      }
    } finally {
      port.exit(0, null);
      await world.cleanup();
    }
  });

  it("delivers an active control reply before waking the worker for shutdown", async () => {
    const h = await openControlHarness();
    const control = Promise.withResolvers<null>();
    const events: string[] = [];
    const unexpected = (): never => { throw new Error("unexpected worker control"); };
    const child = createWorkerChildChannel({ clock: h.clock, send: message => { events.push(message.kind); },
      onStop: reason => { events.push(reason); },
      handlers: { refreshBrowser: () => control.promise, reopenBrowser: unexpected, checkParkedWrite: unexpected,
        closeForRemoval: unexpected, pause: unexpected, resume: unexpected } });
    child.watchForWork().addEventListener("abort", () => { events.push("wake"); });
    child.receive({ kind: "worker-request", requestId: randomUUID(), sequence: 1, sentAt: h.clock.now().toISOString(),
      deadlineMs: 10_000, request: { type: "refresh-browser", browserSessionId: randomUUID() } });
    child.receive({ kind: "worker-stop", reason: "shutdown", mode: "after-run" });
    assert.deepEqual(events, ["shutdown"]);
    control.resolve(null);
    await settleMicrotasks();
    assert.deepEqual(events, ["shutdown", "worker-reply", "wake"]);
  });

  it("plans one worker and spawns the worker CLI bound to this person, sign-in and slot", async () => {
    const h = await openControlHarness();
    const [member] = await planWorkers(h, 1);
    assert.ok(member);
    await settleMicrotasks();
    assert.equal(h.spawnRequests.length, 1);
    const [request] = h.spawnRequests;
    assert.ok(request);
    assert.equal(request.command, "/usr/bin/fake-worker-node");
    assert.deepEqual(request.args.slice(0, 6), ["--import", "tsx", "src/cli.ts", "worker", WORKFLOW, "--pool-index"]);
    assert.equal(argValue(request.args, "--worker-id"), WORKER_1);
    assert.equal(argValue(request.args, "--ordinal"), "1");
    assert.equal(argValue(request.args, "--session-generation"), "1");
    assert.equal(view(h).state, "running");
  });

  it("settles a crashed worker's claimed run as failed by the crash and the next Start spawns a fresh process", async () => {
    const h = await openControlHarness(), commands = launchCommands(h);
    assert.equal((await commands.submit(dashboardLaunch(h).request)).state, "applied");
    await settleMicrotasks();
    assert.equal(h.children.length, 1);
    const claimed = h.database.authority.runs.claimNext({ workflow: WORKFLOW, workerId: WORKER_1, now: h.clock.now().toISOString() });
    assert.equal(claimed.state, "claimed");
    assert.ok(claimed.state === "claimed");
    h.children[0]?.exit(1, null);
    await settleMicrotasks();
    assert.deepEqual(h.settled, [WORKER_1]);
    assert.equal(view(h).state, "exited");
    assert.equal(view(h).exit?.outcome, "crashed");
    const settled = h.database.authority.runs.get(claimed.run.envelope.runId)?.lifecycle;
    assert.ok(settled?.state === "terminal" && settled.outcome === "failed", JSON.stringify(settled));

    assert.equal((await commands.submit(dashboardLaunch(h, "10203373").request)).state, "applied");
    await settleMicrotasks();
    assert.equal(h.children.length, 2, "a start after a crash spawns a replacement and is never refused");
    assert.equal(view(h).state, "running");
    assert.equal(h.faults.length, 0);
  });

  it("keeps two people's pools apart: the same worker id spawns per person and a crash settles only its own person's run", async () => {
    const a = await openControlHarness(), b = await openControlHarness();
    for (const h of [a, b]) {
      assert.equal((await launchCommands(h).submit(dashboardLaunch(h).request)).state, "applied");
      await settleMicrotasks();
    }
    const [aSpawn] = a.spawnRequests, [bSpawn] = b.spawnRequests;
    assert.ok(aSpawn !== undefined && bSpawn !== undefined);
    assert.equal(argValue(aSpawn.args, "--worker-id"), WORKER_1);
    assert.equal(argValue(bSpawn.args, "--worker-id"), WORKER_1);
    assert.equal(argValue(aSpawn.args, "--profile-id"), a.admission.profileBinding.profileId);
    assert.equal(argValue(bSpawn.args, "--profile-id"), b.admission.profileBinding.profileId);
    assert.notEqual(a.profileRoot, b.profileRoot);
    const claims = [a, b].map(h => h.database.authority.runs.claimNext({ workflow: WORKFLOW, workerId: WORKER_1, now: h.clock.now().toISOString() }));
    assert.ok(claims.every(claim => claim.state === "claimed"));
    const [aClaim, bClaim] = claims;
    assert.ok(aClaim?.state === "claimed" && bClaim?.state === "claimed");
    a.children[0]?.exit(1, null);
    await settleMicrotasks();
    assert.deepEqual(a.settled, [WORKER_1]);
    assert.deepEqual(b.settled, []);
    const aRun = a.database.authority.runs.get(aClaim.run.envelope.runId)?.lifecycle;
    assert.ok(aRun?.state === "terminal" && aRun.outcome === "failed");
    assert.deepEqual(b.database.authority.runs.get(bClaim.run.envelope.runId), bClaim.run);
    assert.equal(view(b).state, "running");
    assert.deepEqual([...a.faults, ...b.faults], []);
  });

  it("shares one cold worker between two concurrent starts at a limit of one", async () => {
    const h = await openControlHarness({}, undefined, { maxWorkers: 1 }), commands = launchCommands(h);
    const results = await Promise.all([commands.submit(dashboardLaunch(h).request), commands.submit(dashboardLaunch(h, "10203373").request)]);
    await settleMicrotasks();
    assert.deepEqual(results.map(result => result.state), ["applied", "applied"]);
    assert.equal(h.children.length, 1);
    assert.equal(h.database.authority.runs.listByWorkflow(WORKFLOW).length, 2);
  });

  it("starts two workers for one cold batch at a limit of two", async () => {
    const h = await openControlHarness({}, undefined, { maxWorkers: 2 }), commands = launchCommands(h);
    const batch = await commands.submit(dashboardLaunch(h, "10873690", { items: 3 }).request);
    assert.ok(batch.state === "applied");
    await settleMicrotasks();
    assert.equal(h.children.length, 2);
    const claims = h.children.map(child => h.database.authority.runs.claimNext({
      workflow: WORKFLOW, workerId: child.workerId, now: h.clock.now().toISOString(),
    }));
    const claimedIds = claims.map(claim => {
      assert.ok(claim.state === "claimed");
      return claim.run.envelope.runId;
    });
    assert.equal(new Set(claimedIds).size, 2);
    assert.ok(claimedIds.every(runId => batch.affectedTargets.some(target => target.family === "run" && target.runId === runId)));
    assert.equal(h.database.authority.runs.listByWorkflow(WORKFLOW).filter(run => run.lifecycle.state === "queued").length, 1);
    assert.deepEqual(h.detachedStartupFailures, []);
  });

  it("keeps other workflows queued at the runtime limit and starts them after an idle exit settles", async () => {
    const h = await openControlHarness({ exitOnStop: false }, undefined, { maxWorkers: 1 }), commands = launchCommands(h);
    try {
      const first = await commands.submit(dashboardLaunch(h).request);
      assert.ok(first.state === "applied");
      await settleMicrotasks();
      const child = h.children[0]; assert.ok(child);

      const other = "work-study";
      const second = await commands.submit(dashboardLaunch(h, undefined, { workflowId: other }).request);
      assert.ok(second.state === "applied");
      await settleMicrotasks();
      assert.equal(h.children.length, 1);
      assert.deepEqual(h.detachedStartupFailures, []);
      const [slot] = h.database.authority.workerSlots.active(other); assert.ok(slot);
      const explicit = await h.kernel.executeWorkerPool({ ...envelope(h), type: "spawn-worker",
        target: { workflowId: other, expectedVersion: h.database.authority.workerPools.get(other)?.version },
        payload: { workerId: slot.workerId } });
      assert.ok(explicit.state === "rejected" && explicit.message === "worker-concurrency-limit-reached");
      assert.equal(h.children.length, 1);

      const queued = first.affectedTargets.find(target => target.family === "run");
      assert.ok(queued?.family === "run");
      const run = h.database.authority.runs.get(queued.runId);
      assert.ok(run?.lifecycle.state === "queued");
      assert.equal((await commands.submit({ commandId: envelope(h).commandId, requestedAt: h.clock.now().toISOString(),
        requestedBy: "local-operator", source: "dashboard", family: "run", type: "cancel",
        target: { runId: queued.runId, expectedVersion: run.version } })).state, "applied");
      h.clock.advanceMonotonic(300_000);
      const deadline = h.scheduler.pending().find(timer => timer.deadlineMonotonicMs === 300_000); assert.ok(deadline);
      deadline.fire();
      assert.equal(view(h).state, "stopping");
      assert.equal(h.children.length, 1);

      child.exit(0, null);
      await settleMicrotasks();
      assert.deepEqual(h.settled, [WORKER_1]);
      assert.deepEqual(h.children.map(entry => entry.workerId), [WORKER_1, slot.workerId]);
      const claim = h.database.authority.runs.claimNext({ workflow: other, workerId: slot.workerId, now: h.clock.now().toISOString() });
      assert.ok(claim.state === "claimed" && second.affectedTargets.some(target => target.family === "run" && target.runId === claim.run.envelope.runId));
      assert.deepEqual(h.faults, []);
    } finally {
      const stopping = h.workers.pool.stopAll("shutdown");
      for (const child of h.children) child.exit(0, null);
      await stopping;
    }
  });

  it("cold-starts only when needed and waits for idle stop settlement before claiming a new run", async () => {
    const h = await openControlHarness({ exitOnStop: false }), commands = launchCommands(h);
    h.database.withAuthorityTransaction(({ workerPools, workerSlots }) => {
      assert.equal(workerPools.plan({ workflow: WORKFLOW, expectedVersion: 0, desiredWorkers: 1, requestedBy: "local-operator",
        now: h.clock.now().toISOString() }).state, "applied");
      workerSlots.allocate({ workflow: WORKFLOW, poolIndex: 1, now: h.clock.now().toISOString() });
    });
    assert.equal(h.children.length, 0);
    try {
      const initial = await commands.submit(dashboardLaunch(h).request);
      assert.ok(initial.state === "applied");
      await settleMicrotasks();
      const first = h.children[0]; assert.ok(first);
      const target = initial.affectedTargets.find(target => target.family === "run");
      assert.ok(target?.family === "run");
      const run = h.database.authority.runs.get(target.runId);
      assert.ok(run?.lifecycle.state === "queued");
      assert.equal((await commands.submit({ commandId: envelope(h).commandId, requestedAt: h.clock.now().toISOString(), requestedBy: "local-operator", source: "dashboard",
        family: "run", type: "cancel", target: { runId: target.runId, expectedVersion: run.version } })).state, "applied");
      h.clock.advanceMonotonic(300_000);
      const deadline = h.scheduler.pending().find(timer => timer.deadlineMonotonicMs === 300_000);
      assert.ok(deadline);
      deadline.fire();
      assert.equal(view(h).state, "stopping");

      const second = await commands.submit(dashboardLaunch(h, "10203373").request);
      assert.ok(second.state === "applied");
      await settleMicrotasks();
      assert.equal(h.children.length, 1);
      assert.deepEqual(h.settled, []);
      first.exit(0, null);
      await settleMicrotasks();
      assert.equal(h.children.length, 2);
      assert.deepEqual(h.settled, [WORKER_1]);
      assert.equal(view(h).state, "running");
      const next = h.database.authority.runs.claimNext({ workflow: WORKFLOW, workerId: WORKER_1, now: h.clock.now().toISOString() });
      assert.ok(next.state === "claimed" && second.affectedTargets.some(target => target.family === "run" && target.runId === next.run.envelope.runId));
      assert.deepEqual(h.faults, []);
    } finally {
      for (const child of h.children) child.exit(0, null);
    }
  });

  it("adds capacity on admission while all workers are busy, up to the configured limit", async () => {
    const h = await openControlHarness({}, undefined, { maxWorkers: 2 }), commands = launchCommands(h);
    for (const [index, eid] of ["10873698", "10203373", "10873690"].entries()) {
      assert.equal((await commands.submit(dashboardLaunch(h, eid).request)).state, "applied");
      await settleMicrotasks();
      assert.equal(h.children.length, Math.min(index + 1, 2));
      const child = h.children[index];
      if (child !== undefined) {
        const claim = h.database.authority.runs.claimNext({ workflow: WORKFLOW, workerId: child.workerId, now: h.clock.now().toISOString() });
        assert.equal(claim.state, "claimed");
      }
    }
    assert.equal(h.database.authority.workerSlots.active(WORKFLOW).length, 2);
    assert.equal(h.database.authority.runs.listByWorkflow(WORKFLOW).filter(run => run.lifecycle.state === "queued").length, 1);
    assert.deepEqual(h.detachedStartupFailures, []);
  });

  it("pauses and resumes a running member durably and refuses a card from an older version", async () => {
    const h = await openControlHarness();
    await planWorkers(h, 1); await settleMicrotasks();
    const stale = memberTarget(h);
    assert.equal((await h.kernel.executeWorkerPool({ ...envelope(h), type: "pause-worker", target: stale })).state, "applied");
    assert.equal(h.database.authority.workerSlots.get(WORKER_1)?.paused, true);
    assert.equal(view(h).directive, "pause");
    assert.ok(h.children[0]?.sent.some(message => message.kind === "worker-pause"));
    assert.equal((await h.kernel.executeWorkerPool({ ...envelope(h), type: "resume-worker", target: memberTarget(h) })).state, "applied");
    assert.equal(h.database.authority.workerSlots.get(WORKER_1)?.paused, false);
    assert.equal(view(h).directive, "run");
    const refused = await h.kernel.executeWorkerPool({ ...envelope(h), type: "stop-worker", target: { ...stale, lifetimeId: "00000000-0000-4000-8000-000000000000" } });
    assert.equal(refused.state, "conflict");
    assert.equal(view(h).state, "running");
  });

  it("starts a worker when Resume releases a held run after its idle process exited", async () => {
    const h = await openControlHarness();
    assert.equal((await launchCommands(h).submit(dashboardLaunch(h).request)).state, "applied");
    await settleMicrotasks();
    const first = h.children[0]; assert.ok(first);
    const claimed = h.database.authority.runs.claimNext({ workflow: WORKFLOW, workerId: WORKER_1, now: h.clock.now().toISOString() });
    assert.ok(claimed.state === "claimed");
    const runId = claimed.run.envelope.runId;
    first.emit({ kind: "worker-activity", activity: { state: "busy", runId } });
    assert.equal((await h.kernel.executeWorkerPool({ ...envelope(h), type: "pause-worker", target: memberTarget(h) })).state, "applied");
    const held = h.lifecycle.acknowledgePause({ commandId: envelope(h).commandId, runId,
      claim: { workerId: WORKER_1, claimGeneration: claimed.run.claimGeneration } });
    assert.equal(held.state, "applied");
    first.emit({ kind: "worker-activity", activity: { state: "paused" } });
    h.clock.advanceMonotonic(300_000);
    const deadline = h.scheduler.pending().find(timer => timer.deadlineMonotonicMs === 300_000);
    assert.ok(deadline);
    deadline.fire();
    await settleMicrotasks();
    assert.equal(view(h).state, "exited");
    assert.equal(h.children.length, 1);

    assert.equal((await h.kernel.executeWorkerPool({ ...envelope(h), type: "resume-worker", target: memberTarget(h) })).state, "applied");
    assert.equal(h.children.length, 2);
    const resumed = h.database.authority.runs.claimNext({ workflow: WORKFLOW, workerId: WORKER_1, now: h.clock.now().toISOString() });
    assert.ok(resumed.state === "claimed" && resumed.run.envelope.runId === runId);
  });

  it("resets a member by stopping it over IPC into a fresh process, and Retry restarts only an exited member", async () => {
    const h = await openControlHarness();
    await planWorkers(h, 1); await settleMicrotasks();
    const first = view(h);
    assert.equal((await h.kernel.executeWorkerPool({ ...envelope(h), type: "stop-worker", target: memberTarget(h) })).state, "applied");
    await settleMicrotasks();
    assert.deepEqual(h.children[0]?.sent.map(message => message.kind), ["worker-stop"]);
    assert.deepEqual(h.children[0]?.kills, []);
    assert.equal(h.children.length, 2);
    assert.notEqual(view(h).lifetimeId, first.lifetimeId);
    assert.equal(view(h).state, "running");
    const running = await h.kernel.executeWorkerPool({ ...envelope(h), type: "retry-worker", target: memberTarget(h) });
    assert.equal(running.state, "rejected");
    h.children[1]?.exit(1, null); await settleMicrotasks();
    assert.equal(view(h).exit?.outcome, "crashed");
    assert.equal((await h.kernel.executeWorkerPool({ ...envelope(h), type: "retry-worker", target: memberTarget(h) })).state, "applied");
    assert.equal(h.children.length, 3);
    assert.equal(view(h).state, "running");
  });

  it("sends a browser refresh as an IPC request and refuses it for an exited member", async () => {
    const h = await openControlHarness();
    await planWorkers(h, 1); await settleMicrotasks();
    const browserSessionId = "bbbbbbbb-0001-4000-8000-000100000000";
    const browserTarget = () => { const { workflowId: _workflow, ...target } = memberTarget(h); return { ...target, browserSessionId }; };
    const target = browserTarget();
    assert.equal((await h.kernel.executeWorkerPool({ ...envelope(h), type: "refresh-browser", target })).state, "applied");
    const request = h.children[0]?.sent.find(message => message.kind === "worker-request");
    assert.ok(request?.kind === "worker-request");
    assert.deepEqual(request.request, { type: "refresh-browser", browserSessionId });
    h.children[0]?.exit(1, null); await settleMicrotasks();
    const refused = await h.kernel.executeWorkerPool({ ...envelope(h), type: "refresh-browser", target: browserTarget() });
    assert.ok(refused.state === "rejected");
    assert.equal(refused.code, "invalid-state");
    assert.equal(refused.message, "WORKER_EXITED");
  });

  it("closes and retires only the selected idle members when removals overlap", async () => {
    const h = await openControlHarness({ reply: () => ({ state: "done", result: { closed: true } }) });
    const [first, second, survivor] = await planWorkers(h, 3);
    const commands = launchCommands(h);
    const requests = [first, second].map(member => ({
      ...envelope(h), type: "remove-worker", target: memberTarget(h, member.workerId),
    }));
    const results = await Promise.all(requests.map(request => commands.submit(request)));
    assert.deepEqual(results.map(result => result.state), ["applied", "applied"], JSON.stringify(results));
    assert.equal(h.database.authority.workerPools.get(WORKFLOW)?.desiredWorkers, 1);
    assert.deepEqual(h.database.authority.workerSlots.active(WORKFLOW).map(slot => slot.workerId), [survivor.workerId]);
    assert.deepEqual(h.children.map(child => child.sent.map(message => message.kind === "worker-request" ? message.request.type : message.kind)),
      [["close-for-removal", "worker-stop"], ["close-for-removal", "worker-stop"], []]);
    assert.equal(view(h, survivor.workerId).state, "running");
  });

  it("retains an idle member and its browser root when child closure custody is unproved", async () => {
    const h = await openControlHarness({ reply: () => ({ state: "done", result: { closed: true } }) });
    const [member] = await planWorkers(h, 1);
    const roots = createBrowserRoots(h.admission);
    const launch = roots.beginLaunch({ profileId: h.admission.profileBinding.profileId, profileRoot: h.profileRoot,
      profileDirectory: workerProfileDirectory({ profileRoot: h.profileRoot, slotOrdinal: member.ordinal, system: "ucpath" }),
      credentialFingerprint: null, owner: { kind: "worker", database: h.database, workerId: member.workerId } });
    launch.closing(); launch.closed();
    const inventory = roots.inventory();
    const request = { ...envelope(h), type: "remove-worker", target: memberTarget(h) };
    const result = await launchCommands(h).submit(request);
    assert.deepEqual(result, { state: "rejected", commandId: request.commandId, code: "invalid-state", message: "WORKER_REMOVAL_CHILD_CLOSE_UNPROVED" });
    assert.deepEqual(h.database.authority.commandAudits.findByCommand(request.commandId)?.result, result);
    assert.equal(h.database.authority.workerSlots.get(member.workerId)?.retiredAt, null);
    assert.equal(h.database.authority.workerPools.get(WORKFLOW)?.desiredWorkers, 1);
    assert.deepEqual(roots.inventory(), inventory);
  });

  it("settles a browser refresh in flight when its worker exits as an audited WORKER_EXITED rejection", async () => {
    const h = await openControlHarness({ answers: false });
    await planWorkers(h, 1); await settleMicrotasks();
    const { workflowId: _workflow, ...target } = memberTarget(h);
    const command = { ...envelope(h), type: "refresh-browser" as const, target: { ...target, browserSessionId: "bbbbbbbb-0001-4000-8000-000100000000" } };
    const pending = h.kernel.executeWorkerPool(command);
    await settleMicrotasks();
    assert.ok(h.children[0]?.sent.some(message => message.kind === "worker-request"));
    h.children[0]?.exit(1, null); await settleMicrotasks();
    const result = await pending;
    assert.ok(result.state === "rejected");
    assert.equal(result.code, "invalid-state");
    assert.equal(result.message, "WORKER_EXITED");
    const audit = h.database.authority.commandAudits.findByCommand(command.commandId);
    assert.ok(audit?.result.state === "rejected");
    assert.equal(audit.result.message, "WORKER_EXITED");
  });

  it("refuses at the original observation deadline when both the stop callback and OS exit are missing", async () => {
    const h = await openControlHarness({ exitOnStop: false });
    await planWorkers(h, 1);
    await settleMicrotasks();
    const [child] = h.children;
    vi.spyOn(child, "send").mockImplementation(() => {});
    vi.spyOn(child, "kill").mockReturnValue(true);
    let finished = false;
    const stopping = h.workers.pool.stopAll("shutdown").then(views => { finished = true; return views; });
    const fireDueEntries = () => {
      for (const entry of h.scheduler.pending()) if (entry.deadlineMonotonicMs <= h.clock.monotonicMs()) entry.fire();
    };
    try {
      for (const delay of [WORKER_GRACEFUL_STOP_TIMEOUT_MS, ...(process.platform === "win32" ? [] : [WORKER_SIGTERM_TIMEOUT_MS]), WORKER_EXIT_OBSERVATION_TIMEOUT_MS]) {
        h.clock.advanceMonotonic(delay);
        fireDueEntries();
        await settleMicrotasks();
      }
      assert.equal(view(h).held, "exit-unobserved");
      assert.equal(finished, true, "the missing callback cannot start a second observation window");
      assert.throws(() => requireStoppedPool(h.workers.pool.snapshot()), { code: "WORKER_EXIT_UNOBSERVED" });
    } finally {
      for (const entry of h.scheduler.pending()) entry.fire();
      await stopping;
      child.exit(0, null);
      await settleMicrotasks();
    }
  });

  it("reports a failed operator stop observer to that operation and leaves the next shutdown clean", async () => {
    const failure = new Error("synthetic stop-channel observer failure");
    const h = await openControlHarness({}, undefined, { onStopChannelClosed() { throw failure; } });
    await planWorkers(h, 1);
    await settleMicrotasks();
    const [child] = h.children;
    vi.spyOn(child, "send").mockImplementationOnce((_message, callback) => {
      callback(Object.assign(new Error("closed pipe"), { code: "EPIPE" }));
      setImmediate(() => child.exit(0, null));
    });
    const operatorResult = await h.workers.pool.stop(memberTarget(h), "operator").catch((error: unknown) => error);
    requireStoppedPool(await h.workers.pool.stopAll("shutdown"));
    assert.deepEqual(h.workers.pool.takeShutdownStopFailures(), []);
    assert.ok(operatorResult instanceof AggregateError);
    const reports: readonly unknown[] = operatorResult.errors;
    const [report] = reports;
    assert.ok(report instanceof AggregateError && report.cause === failure);
    assert.deepEqual(h.settled, [WORKER_1]);
  });

  it("shutdown stops every member, including one that ignores stop, and a crashed member never blocks it", async () => {
    const h = await openControlHarness({ exitOnStop: false });
    await planWorkers(h, 2); await settleMicrotasks();
    assert.equal(h.children.length, 2);
    h.children[1]?.exit(1, null); await settleMicrotasks();
    const stopping = h.workers.pool.stopAll("shutdown");
    await settleMicrotasks();
    h.clock.advanceMonotonic(120_000);
    for (const entry of h.scheduler.pending()) entry.fire();
    await settleMicrotasks();
    h.clock.advanceMonotonic(30_000);
    for (const entry of h.scheduler.pending()) entry.fire();
    const views = await stopping;
    assert.deepEqual(views.map(entry => entry.state), ["exited", "exited"]);
    assert.deepEqual(h.children[0]?.kills, ["SIGTERM", "SIGKILL"]);
    assert.ok(views.every(entry => entry.held === undefined));
  });
});
