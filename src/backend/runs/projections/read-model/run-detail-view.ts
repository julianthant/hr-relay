import type { RunView, RunViewInput } from "../../../storage/sqlite/read-model/run-views.js";
import { isTerminalRunState } from "../../../../models/run/record.js";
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
      listCheckpoints: (workflow, item, run) => run === id && workflow === entity.run.envelope.workflow && item === entity.run.envelope.itemId
        ? entity.checkpoints : deps.authority.listCheckpoints(workflow, item, run),
      getWriteIntent: key => entity.intents.find(intent => intent.writeIntentId === key) ?? deps.authority.getWriteIntent(key),
    },
  };
}

const WARMUP_EVENTS = 50;

function runWarmup({ timeline, canonical }: RunDetailQueryDeps): NonNullable<RunView["warm"]> {
  return {
    suits({ run, parent, edges }) {
      if (!isTerminalRunState(run.lifecycle) || parent !== undefined || edges.length > 0) return false;
      const workflow = canonical?.descriptors.resolve(run.envelope.workflow);
      return workflow !== undefined && workflow.capabilities?.review !== true;
    },
    log(runId) {
      const events = timeline.page({ after: 0, runId, limit: WARMUP_EVENTS + 1 }).length;
      if (events === 0) return "empty";
      return events <= WARMUP_EVENTS ? "short" : "long";
    },
  };
}

export function runDetailView(resources: RunDetailLaneResources, project: typeof buildRunDetail): RunView {
  let facts: ReturnType<typeof ProcessFactsSchema.parse> = { operatorName: "", workers: [] };
  return {
    warm: runWarmup(resources.deps),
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
