import { registerHooks } from "node:module";
import { BroadcastChannel, isMainThread } from "node:worker_threads";
import { systemClock } from "../../src/rules/time/clock.js";

const channel = `relay-g4-notifications-${String(process.pid)}`;
const symbol = "relay.g4.refresh";

export function instrumentModelLaunch(source: string) {
  const launch = /execArgv:\s*workerExecArgv\(\)/u;
  if (source.split(launch).length !== 2) throw new Error("read-lanes-g4-model-launch-seam-changed");
  return source.replace(launch, `execArgv: [...workerExecArgv(), ...(lane.name === "model" ? ["--import", ${JSON.stringify(import.meta.url)}] : [])]`);
}

export function instrumentNotificationRefresh(source: string) {
  const cached = /if\s*\(index\.sources\s*!==\s*(?:void 0|undefined)\)\s*return index\.sources;/u;
  if (source.split(cached).length !== 2) throw new Error("read-lanes-g4-refresh-seam-changed");
  return source.replace(cached, `globalThis[Symbol.for("${symbol}")].begin();`);
}

export function instrumentModelStep(source: string) {
  const call = /provedModelStep\(\s*(\{[^{}]+send:\s*sendFrame\s*\})\s*\)/u;
  if (source.split(call).length !== 3) throw new Error("read-lanes-g4-publication-seam-changed");
  return source.replace(call, `globalThis[Symbol.for("${symbol}")].step(provedModelStep, $1)`);
}

type ModelStep = typeof import("../../src/backend/storage/sqlite/read-model/model-lane.js").provedModelStep;

function refreshProbe(events: BroadcastChannel) {
  let start: number | undefined;
  return {
    begin() { start = systemClock.nowMs(); },
    step(run: ModelStep, input: Parameters<ModelStep>[0]) {
      let published = false;
      try {
        return run({ ...input, send(frame) {
          input.send(frame);
          if (frame.state === "live" && frame.views.some(view => view.key === "notifications")) published = true;
        } });
      } finally {
        if (start !== undefined) events.postMessage(published ? { start, end: systemClock.nowMs(), cached: false } : "failed");
        start = undefined;
      }
    },
  };
}

export function notificationProbeChannel() {
  return new BroadcastChannel(channel);
}

if (!isMainThread && process.execArgv.includes(import.meta.url)) {
  const events = notificationProbeChannel();
  events.unref();
  events.onmessage = ({ data }) => { if (data === "drain") events.postMessage("drained"); };
  Object.defineProperty(globalThis, Symbol.for(symbol), { value: refreshProbe(events) });
  const lane = new URL("../../src/backend/storage/sqlite/read-model/model-lane.ts", import.meta.url).href;
  const view = new URL("../../src/backend/runs/projections/read-model/notification-view.ts", import.meta.url).href;
  registerHooks({ load(url, context, next) {
    const loaded = next(url, context);
    if (url !== view && url !== lane) return loaded;
    if (typeof loaded.source !== "string") throw new Error("read-lanes-g4-refresh-source-refused");
    return { ...loaded, source: url === lane ? instrumentModelStep(loaded.source) : instrumentNotificationRefresh(loaded.source) };
  } });
}
