import type { RunView, RunViewInput } from "../../../storage/sqlite/read-model/run-views.js";
import type { buildRunDetail } from "../../queries/run-detail.js";
import type { RunDetailQueryDeps } from "../../queries/run-detail-types.js";
import { ProcessFactsSchema } from "../../queries/run-detail/process-facts.js";
import { laneReply, buildModelPanel, type RunDetailLaneResources } from "../../queries/run-detail/read-lane.js";

function scopedDeps(deps: RunDetailQueryDeps, { entity, entities, id }: RunViewInput): RunDetailQueryDeps {
  const reader = deps.runReader;
  if (reader === undefined || entity === undefined) return deps;
  const lookup = (key: string) => key === id ? entity : entities.runs.get(key);
  const runReader = {
    list: reader.list.bind(reader),
    withRunTreeSnapshot: reader.withRunTreeSnapshot.bind(reader),
    read(key: string) {
      const row = lookup(key);
      if (row === undefined) return reader.read(key);
      return { state: "present", disposition: "live", run: row.run } as const;
    },
  };
  return {
    ...deps, runReader,
    ...(deps.trust === undefined ? {} : { trust: {
      ...deps.trust,
      getFailure: failureId => entity.failures.find(failure => failure.failureId === failureId),
    } }),
    ...(deps.canonical === undefined ? {} : { canonical: { ...deps.canonical, reader: runReader } }),
    authority: {
      ...deps.authority,
      getRun: key => lookup(key)?.run ?? deps.authority.getRun(key),
      readRunResult: key => {
        const held = lookup(key);
        return held === undefined ? deps.authority.readRunResult?.(key) : held.result;
      },
      readReplayEvent: (eventId, key) => {
        const held = lookup(key);
        return held === undefined ? deps.authority.readReplayEvent?.(eventId, key) : held.replayEvents.get(eventId);
      },
      listCheckpoints: (workflow, item, run) => run === id && workflow === entity.run.envelope.workflow && item === entity.run.envelope.itemId
        ? entity.checkpoints : deps.authority.listCheckpoints(workflow, item, run),
      getWriteIntent: key => entity.intents.find(intent => intent.writeIntentId === key) ?? deps.authority.getWriteIntent(key),
    },
  };
}

export function runDetailView(resources: RunDetailLaneResources, project: typeof buildRunDetail): RunView {
  let facts: ReturnType<typeof ProcessFactsSchema.parse> = { operatorName: "", workers: [] };
  return {
    withSnapshot: read => resources.deps.timeline.withReadSnapshot(read),
    highWaterMark: () => resources.deps.timeline.highWaterMark(),
    updateFacts(value) { facts = ProcessFactsSchema.parse(JSON.parse(value)); },
    render(input) {
      return laneReply(() => {
        const logsPosition = resources.deps.timeline.highWaterMark();
        resources.update(facts, logsPosition);
        const deps = scopedDeps(resources.forRun(input.id, input), input);
        const detail = project(deps, input.id);
        return input.panel ? buildModelPanel(deps, detail, logsPosition) : detail;
      });
    },
  };
}
