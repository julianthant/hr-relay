import type { ContractSchemaLeaf } from "./contract-boundary.js";
import type { z } from "zod";

type Definition = z.core.$ZodTypes["_zod"]["def"];
type ReadDefinition = (schema: z.core.$ZodType) => Definition;

type Vocabulary = "declared" | "complete";
type Walk = { read: ReadDefinition; collections: boolean; vocabulary: Vocabulary };

const LEAF_KIND_BY_ZOD_TYPE: { readonly [tag: string]: ContractSchemaLeaf["kind"] } = {
  string: "string", number: "number", boolean: "boolean", bigint: "bigint", date: "date",
  enum: "enum", literal: "literal", null: "null", undefined: "value", void: "value",
  nan: "number", symbol: "value", file: "value", template_literal: "string",
  custom: "value", never: "value", any: "value", unknown: "value",
};

const ONE_LEAF_CONTAINER_ZOD_TYPES = new Set(["array", "tuple", "set", "map", "record"]);

const ALWAYS = "always" as const;
const SOMETIMES = "sometimes" as const;

function weaker(
  left: "always" | "sometimes",
  right: "always" | "sometimes",
): "always" | "sometimes" {
  return left === ALWAYS && right === ALWAYS ? ALWAYS : SOMETIMES;
}

function mergeLeaf(left: ContractSchemaLeaf, right: ContractSchemaLeaf, vocabulary: Vocabulary = "declared"): ContractSchemaLeaf {
  const options = (vocabulary === "complete" ? left.options === undefined || right.options === undefined
    : left.options === undefined && right.options === undefined)
    ? undefined
    : [...new Set([...(left.options ?? []), ...(right.options ?? [])])].sort();
  return Object.freeze({
    path: left.path,
    kind: left.kind === right.kind ? left.kind : "value",
    presence: weaker(left.presence, right.presence),
    ...(options === undefined ? {} : { options }),
  });
}

function indexLeaves(leaves: readonly ContractSchemaLeaf[], vocabulary: Vocabulary = "declared"): ReadonlyMap<string, ContractSchemaLeaf> {
  const index = new Map<string, ContractSchemaLeaf>();
  for (const leaf of leaves) {
    const existing = index.get(leaf.path);
    index.set(leaf.path, existing === undefined ? leaf : mergeLeaf(existing, leaf, vocabulary));
  }
  return index;
}

function mergeArms(allArms: readonly ReadonlyMap<string, ContractSchemaLeaf>[], vocabulary: Vocabulary) {
  const named = allArms.filter((arm) => [...arm.keys()].some((path) => path.length > 0));
  const arms = named.length === 0 ? allArms : named;
  const everyArmNames = named.length === allArms.length;
  const merged = new Map<string, ContractSchemaLeaf>();
  for (const arm of arms) {
    for (const [path, leaf] of arm) {
      const inEveryArm = everyArmNames && arms.every((other) => other.has(path));
      const scoped: ContractSchemaLeaf = Object.freeze({
        ...leaf,
        presence: inEveryArm ? leaf.presence : SOMETIMES,
      });
      const existing = merged.get(path);
      merged.set(path, existing === undefined ? scoped : mergeLeaf(existing, scoped, vocabulary));
    }
  }
  return [...merged.values()];
}

function relativeLeaves(
  schema: z.core.$ZodType,
  presence: ContractSchemaLeaf["presence"],
  ancestors: readonly object[],
  walk: Walk,
): readonly ContractSchemaLeaf[] {
  if (ancestors.includes(schema)) return [Object.freeze({ path: "", kind: "value" as const, presence })];
  const { read, vocabulary, collections } = walk;
  const definition = read(schema);
  const { type } = definition;
  const nested = [...ancestors, schema];
  if (type === "object") {
    return Object.entries(definition.shape).flatMap(([key, child]) =>
      relativeLeaves(child, presence, nested, walk).map((leaf) => Object.freeze({
        ...leaf,
        path: leaf.path.length === 0 ? key : `${key}.${leaf.path}`,
      })));
  }
  if (type === "union") {
    const arms = definition.options.map(option => indexLeaves(relativeLeaves(option, presence, nested, walk), vocabulary));
    return mergeArms(arms, vocabulary);
  }
  if (type === "intersection") {
    return [...indexLeaves([
      ...relativeLeaves(definition.left, presence, nested, walk),
      ...relativeLeaves(definition.right, presence, nested, walk),
    ], vocabulary).values()];
  }
  if (type === "lazy") return relativeLeaves(definition.getter(), presence, nested, walk);
  if (type === "array" && collections) return relativeLeaves(definition.element, presence, nested, walk);
  return wrappedLeaves(definition, presence, ancestors, walk);
}

function wrappedLeaves(definition: Definition, presence: ContractSchemaLeaf["presence"], ancestors: readonly object[], walk: Walk): readonly ContractSchemaLeaf[] {
  const { type } = definition;
  const { collections } = walk;
  if (type === "pipe") return relativeLeaves(definition.out, presence, ancestors, walk);
  if (type === "nonoptional" || type === "readonly") return relativeLeaves(definition.innerType, presence, ancestors, walk);
  if ("innerType" in definition && ["optional", "nullable", "default", "prefault", "catch"].includes(type)) {
    const leaves = relativeLeaves(definition.innerType, SOMETIMES, ancestors, walk);
    return type === "nullable" && collections ? leaves.map(withNullOption) : leaves;
  }
  return scalarLeaves(definition, presence, collections);
}

function withNullOption(leaf: ContractSchemaLeaf): ContractSchemaLeaf {
  if (leaf.path !== "" || leaf.options === undefined) return leaf;
  return Object.freeze({ ...leaf, options: [...new Set([...leaf.options, "null"])].sort() });
}

function scalarLeaves(definition: Definition, presence: ContractSchemaLeaf["presence"], collections: boolean) {
  const { type } = definition;
  if (ONE_LEAF_CONTAINER_ZOD_TYPES.has(type)) {
    return [Object.freeze({ path: "", kind: "list" as const, presence })];
  }
  const kind = LEAF_KIND_BY_ZOD_TYPE[type];
  if (kind === undefined) {
    throw new Error(
      `a contract field is z.${type}, which the field census does not recognise; `
      + "declare it in src/domain/validation/contract-boundary.ts rather than letting a whole "
      + "subtree count as one field",
    );
  }
  const options = collections && type === "boolean" ? ["false", "true"]
    : collections && type === "null" ? ["null"] : vocabularyOf(definition);
  return [Object.freeze({
    path: "",
    kind,
    presence,
    ...(options === undefined ? {} : { options }),
  })];
}

function vocabularyOf(definition: Definition): readonly string[] | undefined {
  if (definition.type === "enum" && definition.entries !== undefined) {
    return [...new Set(Object.values(definition.entries).map(String))].sort();
  }
  if (definition.type === "literal" && definition.values !== undefined) {
    return [...new Set(definition.values.map(String))].sort();
  }
  return undefined;
}

export function boundaryLeaves(schema: z.core.$ZodType, vocabulary: Vocabulary, read: ReadDefinition): readonly ContractSchemaLeaf[] {
  const leaves = relativeLeaves(schema, ALWAYS, [], { collections: false, vocabulary, read });
  const unnamed = leaves.find((leaf) => leaf.path.length === 0);
  if (unnamed !== undefined) {
    throw new Error(
      "a contract boundary schema must be an object or a union of objects; this one has a "
      + "value at its root, so its fields have no names",
    );
  }
  const merged = [...indexLeaves(leaves, vocabulary).values()];
  const containers = new Set(merged.flatMap(({ path }) => {
    const segments = path.split(".");
    return segments.slice(0, -1).map((_part, index) => segments.slice(0, index + 1).join("."));
  }));
  return merged
    .filter((leaf) => !(leaf.kind === "null" && containers.has(leaf.path)))
    .sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
}

export function leavesForModes(schema: z.core.$ZodType, modeField: string, modes: readonly string[], read: ReadDefinition): readonly ContractSchemaLeaf[] {
  if (modes.length === 0) throw new Error("a control census requires at least one mode");
  const offered = new Set<string>();
  function select(current: z.core.$ZodType): readonly (readonly ContractSchemaLeaf[])[] {
    const definition = read(current);
    if (definition.type === "union") return definition.options.flatMap(select);
    const leaves = boundaryLeaves(current, "complete", read);
    const modeOptions = leaves.find(leaf => leaf.path === modeField)?.options;
    if (modeOptions === undefined) throw new Error(`a control census requires a closed mode field ${modeField}`);
    modeOptions.forEach(value => offered.add(value));
    return modes.some(value => modeOptions.includes(value)) ? [leaves] : [];
  }
  const arms = select(schema);
  for (const mode of modes) if (!offered.has(mode)) throw new Error(`a control census names unknown ${modeField} mode ${mode}`);
  const paths = new Set(arms.flatMap(arm => arm.map(leaf => leaf.path)));
  const merged = [...paths].sort().map(path => {
    const leaves = arms.flatMap(arm => arm.filter(leaf => leaf.path === path));
    const merged = leaves.reduce((left, right) => mergeLeaf(left, right, "complete"));
    return Object.freeze({ ...merged, presence: leaves.length === arms.length ? merged.presence : SOMETIMES });
  });
  return Object.freeze(merged);
}

export function collectionLeaves(schema: z.core.$ZodType, read: ReadDefinition): readonly ContractSchemaLeaf[] {
  const leaves = relativeLeaves(schema, ALWAYS, [], { collections: true, vocabulary: "complete", read });
  return Object.freeze([...indexLeaves(leaves).values()]);
}
