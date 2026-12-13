import { runtimeProfile } from "../config/runtime-isolation.js";
import { type WorkerSessionManager } from "../../runtime/workers/worker-sessions.js";
import { createIpcRouter } from "../../runtime/workers/worker-ipc-router.js";
import { createWorkerChildChannel, type WorkerChildChannel } from "../../runtime/workers/worker-child-channel.js";
import { WORKER_LOG_PREFIX, WORKER_MESSAGE_PREFIX, WorkerLogEnableSchema, type WorkerActivity } from "../../runtime/workers/worker-messages.js";
import { importBootDiagnostics } from "./worker-boot-log-import.js";
import { z } from "zod";
import { BrowserSystemIdSchema, type RunId } from "../../../rules/identity/ids.js";
import { createWorkerChildControls } from "../../runtime/workers/worker-browser-control.js";
import { checkParkedWrite, requireParkedWriteCheckTarget } from "../../runtime/writes/write-recovery.js";
import { WorkerControlRefusal } from "../../../models/run/worker-control.js";
import { createWorkerOcrModeReader } from "./worker/ocr-access.js";

import type { WorkerRuntime } from "./worker-services.js";
import type { WorkerLoopDependencies } from "../../runtime/workers/worker-loop.js";

export function workerActivityOf(input: Readonly<{
  browsing: readonly ("acquiring" | "authenticating" | "closing")[];
  claimedRun: RunId | undefined;
  paused: boolean;
  standing: WorkerActivity["refusal"];
}>): WorkerActivity {
  const { browsing, claimedRun, standing } = input;
  const base: WorkerActivity = browsing.length !== 0 ? { state: "waiting", waiting: browsing.at(-1), ...(claimedRun === undefined ? {} : { runId: claimedRun }) }
    : claimedRun !== undefined ? { state: "busy", runId: claimedRun } : { state: input.paused ? "paused" : "idle" };
  return standing === undefined || base.state !== "idle" ? base : { ...base, refusal: standing };
}

function workerActivity({ database, workerId }: WorkerRuntime) {
  const paused = (): boolean => database.authority.workerSlots.get(workerId)?.paused === true;
  const control = { stopRequested: false };

  let current: WorkerActivity = { state: paused() ? "paused" : "idle" };
  const browserActivities = new Map<symbol, "acquiring" | "authenticating" | "closing">();
  let claimedRun: RunId | undefined;
  let standing: WorkerActivity["refusal"];
  const activityNow = (): WorkerActivity => workerActivityOf({ browsing: [...browserActivities.values()], claimedRun, paused: paused(), standing });
  let channel: WorkerChildChannel | undefined;
  const publish = (next: WorkerActivity): void => {
    if (next.state === current.state && next.runId === current.runId && next.waiting === current.waiting
      && next.refusal?.code === current.refusal?.code && next.refusal?.summary === current.refusal?.summary
      && next.refusal?.retryAt === current.refusal?.retryAt) return;
    current = next;
    channel?.activity(next);
  };
  return {
    control, publish, paused, browserActivities,
    current: () => current,
    refresh: () => publish(activityNow()),
    attach: (opened: WorkerChildChannel) => { channel = opened; },
    claim: (runId: RunId | undefined) => { claimedRun = runId; },
    setStanding: (refusal: WorkerActivity["refusal"]) => { standing = refusal; },
  };
}

type Activity = ReturnType<typeof workerActivity>;

function childControls(runtime: WorkerRuntime, activity: Activity, sessions: () => WorkerSessionManager) {
  const { database, stopController, execution, assertCurrent, ownedResources, clock, scheduler, resolved, log } = runtime;
  const { resolveDescriptor } = execution;
  const { publish } = activity;
  return createWorkerChildControls({
    sessions,
    signal: stopController.signal,
    checkParkedWrite: async (sessions, request) => {
      const owner = database.getMeta();
      if (request.requestedBy !== "local-operator" || request.source !== "run-detail"
        || owner.installationId !== request.target.installationId || owner.profileId !== request.target.profileId) throw new WorkerControlRefusal("parked-check-profile-changed");
      const target = resolveDescriptor(request.target.workflowId);
      const { run } = requireParkedWriteCheckTarget(database.authority, request.target, target);
      const stores = await execution.prepareStores(run.envelope.workflow);
      return await checkParkedWrite({ repositories: database.authority, descriptor: target,
        target: request.target, commandId: request.commandId, requestedBy: request.requestedBy, signal: stopController.signal, sessions,
        configureRun: run => { assertCurrent(); sessions.configureExecution(run.envelope.workflow, stores);
          const resources = ownedResources.forRun(run); sessions.configureRunResources(resources); return resources; },
        probe: { stores, clock, scheduler, taskDeadlineMs: resolved.config.timeouts.taskMs, log } });
    },
    pause: () => { publish({ state: "paused" }); return { directive: "pause" }; },
    resume: () => { publish({ state: "idle" }); return { directive: "run" }; },
  });
}

function connectParent(runtime: WorkerRuntime, activity: Activity, sessions: () => WorkerSessionManager) {
  const { launch, failure, browserHost, workerNominatim, clock, stateRoot, stopController, logChannel, custody } = runtime;
  const send = process.send?.bind(process);
  if (launch !== undefined) {
    if (send === undefined || !process.connected || process.disconnect === undefined) throw new Error("runtime-parent-channel-required");
    const fail = (error: unknown): void => {
      failure.channel ??= error;
      logChannel?.fail(error);
      browserHost?.disconnect(error);
      stopController.abort(error);
    };
    const router = createIpcRouter({ on: (event, listener) => process.on(event, listener), off: (event, listener) => process.off(event, listener),
      disconnect: process.disconnect.bind(process) }, fail);
    custody.router = router;
    browserHost?.bind(router, message => { send(message, undefined, undefined, error => { if (error !== null) fail(error); }); },
      { browserLost: () => stopController.abort(new Error("Shared Chromium disconnected")), fault: fail });
    workerNominatim?.attach(router);
    if (runtimeProfile !== "production") custody.readMode = createWorkerOcrModeReader(router, (message, done) => { send(message, undefined, undefined, done); });
    const opened = createWorkerChildChannel({ send: message => { send(message, undefined, undefined, error => { if (error !== null) fail(error); }); }, clock,
      handlers: childControls(runtime, activity, sessions),
      onStop: () => { activity.control.stopRequested = true; } });
    activity.attach(opened);
    router.register(WORKER_MESSAGE_PREFIX, message => {
      try {
        if (message.kind === "worker-log-enabled") {
          WorkerLogEnableSchema.parse(message);
          logChannel?.attach(logMessage => {
            try { send(logMessage, undefined, undefined, error => { if (error !== null) fail(error); }); }
            catch (error) { fail(error); }
          });
          importBootDiagnostics(stateRoot, logChannel, fail);
        } else if (message.kind.startsWith(WORKER_LOG_PREFIX)) {
          logChannel?.receive(message);
        } else opened.receive(message);
      } catch (error) { fail(error); }
    });
    return opened;
  }
  return undefined;
}

export function workerChannel(runtime: WorkerRuntime) {
  const { workerId, selected, launch, execution: { systems }, custody } = runtime;
  const activity = workerActivity(runtime);
  const { control, paused, browserActivities, refresh } = activity;
  let boundSessions: WorkerSessionManager | undefined;
  const channel = connectParent(runtime, activity, () => {
    if (boundSessions === undefined) throw new WorkerControlRefusal("worker-sessions-unavailable");
    return boundSessions;
  });
  const callbacks: Pick<WorkerLoopDependencies, "controlPoll" | "claimTurn" | "watchForWork" | "bindSessions" | "browserActivity" | "browserObservation" | "onStanding" | "onClosureUnproved"> = {
    controlPoll: () => control.stopRequested ? "stop" : paused() ? "pause" : "run",
    claimTurn: { begin: () => channel?.beginRun() ?? true, end: () => {
      activity.claim(undefined);
      channel?.endRun();
      refresh();
    } },
    watchForWork: channel?.watchForWork,
    bindSessions: sessions => {
      boundSessions = sessions;
      custody.announcedWorkerReady = channel !== undefined;
      channel?.ready({ workerId, pid: process.pid, profileId: selected.profileId, sessionGeneration: launch?.sessionGeneration ?? 0,
        browserSystems: z.array(BrowserSystemIdSchema).parse([...systems]), activity: activity.current() });
    },
    browserActivity: activity => {
      const key = Symbol(activity);
      browserActivities.set(key, activity);
      refresh();
      return () => {
        browserActivities.delete(key);
        refresh();
      };
    },
    browserObservation: observation => { channel?.browser(observation); },
    onStanding: refusal => {
      activity.setStanding(refusal);
      refresh();
    },
    onClosureUnproved: error => { custody.closureFailure = error; },
  };
  return { callbacks, channel, control, claimed(runId: RunId) {
    activity.claim(runId);
    refresh();
  } };
}
