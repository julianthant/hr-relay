import { runKey } from "./model-invalidation.js";
import type { ModelEntities } from "./model-entities.js";
import type { ModelRequest, ViewKey } from "./model-protocol.js";
import type { Replica } from "./model-replica.js";
import { renderRun, type RunView } from "./run-views.js";

export const WARMUP_QUIET_MS = 100;
const WARMUP_LONG_LOGS = 3;
const WARMUP_STAGE_RUNS = 25;
const WARMUP_SEARCH_RUNS = 200;

export type WarmupStage = "next" | "later" | "done";
type Warm = NonNullable<RunView["warm"]>;

function busy({ offset, dirty, repin, rebuildStartedAt }: Replica) {
  return offset !== undefined || rebuildStartedAt !== undefined || dirty.size > 0 || repin.size > 0;
}

export function createRunWarmup(replica: Replica, read: (render: () => unknown) => unknown): () => WarmupStage {
  let longLogs = 0, inspected = 0;
  let source: ModelEntities | undefined;
  let rows: ReturnType<ModelEntities["runs"]["entries"]> | undefined;
  let remaining: ViewKey[] | undefined;
  const choose = (warm: Warm, entities: ModelEntities): WarmupStage => {
    if (longLogs === WARMUP_LONG_LOGS || inspected === WARMUP_SEARCH_RUNS) return "done";
    rows ??= entities.runs.entries();
    for (let count = 0; count < WARMUP_STAGE_RUNS; count++) {
      const row = rows.next();
      if (row.done === true) return "done";
      inspected++;
      const [id, entity] = row.value;
      if (warm.suits(entity)) {
        const log = warm.log(id);
        if (log === "long") longLogs++;
        if (log === "short") remaining = [`run-detail:${id}`, `run-panel:${id}`];
        return "next";
      }
      if (inspected === WARMUP_SEARCH_RUNS) return "done";
    }
    return "next";
  };
  const advance = (warm: Warm, entities: ModelEntities): WarmupStage => {
    if (remaining === undefined) return choose(warm, entities);
    const key = remaining.shift();
    const id = key === undefined ? undefined : runKey(key);
    if (key === undefined || id === undefined) return "done";
    read(() => renderRun({ ...replica, reads: new Map() }, entities, key, id));
    return remaining.length > 0 ? "next" : "done";
  };
  return () => {
    const { runView, entities, reads, degraded } = replica;
    const warm = runView?.warm;
    if (warm === undefined || degraded || reads.size > 0) return "done";
    if (entities === undefined || busy(replica)) return "later";
    source ??= entities;
    if (source !== entities) return "done";
    replica.activity?.("run view warmup");
    try { return runView?.withSnapshot === undefined ? advance(warm, entities) : runView.withSnapshot(() => advance(warm, entities)); }
    catch {
      replica.activity?.("run view warmup stopped");
      return "done";
    }
  };
}

export function scheduleWarmup({ stage, after }: { readonly stage: () => WarmupStage; readonly after: (ms: number, run: () => void) => () => void }) {
  let state: "starting" | "ready" | "done" = "starting";
  let cancel: (() => void) | undefined;
  const pause = () => {
    cancel?.();
    cancel = undefined;
  };
  const stop = () => {
    state = "done";
    pause();
  };
  const arm = (ms: number) => {
    cancel = after(ms, () => {
      cancel = undefined;
      const next = stage();
      if (next === "done") stop();
      else arm(next === "next" ? 0 : WARMUP_QUIET_MS);
    });
  };
  return {
    pause, stop,
    requested(request: ModelRequest) {
      if (request.kind === "model-open" && runKey(request.key) !== undefined) stop();
      else if (state === "starting" && request.kind === "model-release" && request.key === "notifications") state = "ready";
    },
    idle() { if (state === "ready" && cancel === undefined) arm(WARMUP_QUIET_MS); },
  };
}
