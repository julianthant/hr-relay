type Condition = Readonly<Record<string, readonly string[]>>;

export type When = readonly Condition[];
export type Choices = ReadonlyMap<string, readonly string[]>;
export const DRY_RUN = "dry-run";
export const DRY: When = [{ [DRY_RUN]: ["true"] }];
export const LIVE: When = [{ [DRY_RUN]: ["false"] }];

export function simplify(when: When, choices: Choices): When | undefined {
  const reduced = when.map(condition => Object.fromEntries(Object.entries(condition).flatMap(([key, values]) => {
    const all = choices.get(key);
    if (all !== undefined && all.every(value => values.includes(value))) return [];
    return [[key, all === undefined ? [...new Set(values)] : all.filter(value => values.includes(value))] as const];
  })));
  if (reduced.some(condition => Object.keys(condition).length === 0)) return undefined;
  const merged = mergeAlternatives(reduced);
  if (merged.length < reduced.length) return simplify(merged, choices);
  const covers = (wide: Condition, narrow: Condition) => Object.entries(wide).every(([key, values]) => narrow[key]?.every(value => values.includes(value)) === true);
  return reduced.filter((condition, index) => !reduced.some((other, at) => at !== index && covers(other, condition) && (at < index || !covers(condition, other))));
}

function mergeAlternatives(when: When): When {
  for (const [index, left] of when.entries()) for (const [at, right] of when.entries()) {
    if (at <= index) continue;
    const keys = Object.keys(left);
    if (keys.length !== Object.keys(right).length || !keys.every(key => right[key] !== undefined)) continue;
    const differing = keys.filter(key => JSON.stringify(left[key]) !== JSON.stringify(right[key]));
    if (differing.length > 1) continue;
    const merged = Object.fromEntries(keys.map(key => [key, [...new Set([...left[key] ?? [], ...right[key] ?? []])]]));
    return mergeAlternatives([...when.filter((_, position) => position !== index && position !== at), merged]);
  }
  return when;
}

function join(left: Condition, right: Condition): Condition | undefined {
  const joined: Record<string, readonly string[]> = { ...left };
  for (const [key, values] of Object.entries(right)) {
    const kept = joined[key]?.filter(value => values.includes(value)) ?? values;
    if (kept.length === 0) return undefined;
    joined[key] = kept;
  }
  return joined;
}

export function both(choices: Choices, ...gates: readonly (When | undefined)[]): When | undefined {
  let joined: readonly Condition[] | undefined;
  for (const gate of gates) {
    if (gate === undefined) continue;
    joined = (joined ?? [{}]).flatMap((left): Condition[] => gate.flatMap((right): Condition[] => { const next = join(left, right); return next === undefined ? [] : [next]; }));
    if (joined.length === 0) throw new Error(`explorer gates ${JSON.stringify(gates)} admit no run`);
  }
  return joined === undefined ? undefined : simplify(joined, choices);
}

export function either(choices: Choices, gates: readonly (When | undefined)[]): When | undefined {
  if (gates.length === 0 || gates.some(gate => gate === undefined)) return undefined;
  return simplify(gates.flatMap(gate => gate ?? []), choices);
}

export const gated = (when: When | undefined) => when === undefined ? {} : { when: when.map(condition => Object.fromEntries(Object.entries(condition).map(([key, values]) => [key, [...values]]))) };
