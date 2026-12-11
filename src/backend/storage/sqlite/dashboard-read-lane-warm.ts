import type { AuthorityDatabase } from "./authority-database.js";
import { definitions, type LaneReadDefinition, type LaneWarmContext } from "./dashboard-read-protocol.js";
import type { admitReadLane, ReadLaneName } from "./read-lane-admission.js";

type LaneRead = LaneReadDefinition<unknown, unknown>;

export function proved<T>(lane: ReturnType<typeof admitReadLane>, definition: LaneRead, read: () => T): T {
  if (definition.sourceProof === "per-read") return lane.withProvedSource(read);
  lane.assertSource();
  return read();
}

export interface LanePrebuild {
  readonly lane: ReturnType<typeof admitReadLane>;
  readonly history: AuthorityDatabase;
  readonly warmContext: () => LaneWarmContext;
}

export function prebuildAll({ lane, history, warmContext }: LanePrebuild, selected: readonly LaneRead[]): void {
  for (const definition of selected) {
    const prebuild = definition.prebuild;
    if (prebuild === undefined) continue;
    try {
      history.withAuthorityReadSnapshot(() => proved(lane, definition, () => { prebuild(warmContext()); }));
    } catch { continue; }
  }
}

export type LaneWarmModules = Readonly<Partial<Record<ReadLaneName, readonly string[]>> & {
  prerequisites?: ReadonlyMap<string, string>;
}>;

export function warmModulesFor(lane: ReadLaneName, warm: LaneWarmModules, modules: ReadonlyMap<string, unknown>): readonly string[] {
  const selected = warm[lane] ?? [];
  const unknown = selected.find(module => !modules.has(module));
  if (unknown !== undefined) throw new Error(`read-lane-warm-module-unknown ${unknown}`);
  return selected;
}

export interface LaneWarmer {
  readonly lane: ReadLaneName;
  readonly prebuilds: LaneRead[];
  readonly warmable: readonly string[];
  readonly unloaded: Map<string, () => Promise<unknown>>;
  enterRead(): boolean;
  waitForGate(): void;
  leaveRead(): void;
  prebuild(selected: readonly LaneRead[]): void;
  loading(active: boolean): void;
  fail(): void;
}

export function warmNext(warmer: LaneWarmer): void {
  const prebuildable = warmer.prebuilds.shift();
  if (prebuildable !== undefined) {
    if (!warmer.enterRead()) {
      warmer.prebuilds.unshift(prebuildable);
      warmer.waitForGate();
      return;
    }
    warmer.prebuild([prebuildable]);
    warmer.leaveRead();
    return;
  }
  const module = warmer.warmable.find(candidate => warmer.unloaded.has(candidate));
  const load = module === undefined ? undefined : warmer.unloaded.get(module);
  if (module === undefined || load === undefined) return;
  const known = new Set(definitions.keys());
  warmer.loading(true);
  void load().then(() => {
    warmer.unloaded.delete(module);
    warmer.prebuilds.push(...[...definitions.values()].filter(definition => !known.has(definition.id)
      && definition.lane === warmer.lane && definition.prebuild !== undefined));
    warmer.loading(false);
  }, () => { warmer.fail(); });
}
