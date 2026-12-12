import { TimelineCategoryKeySchema, WorkflowStepSchema } from "../models/workflow/presentation.js";
import type { StepManualDeclaration } from "../models/workflow/step-omission.js";
import { CompareReferenceFields } from "../models/processing/workbooks/reference-fields.js";
import {
  GROUP_OWNER,
  type WorkflowTimelineGroup,
  type AnyWorkflowEntry,
  type ParallelEntry,
  type RuntimeEntry,
  type WorkflowTimelineTuple,
} from "./workflow-entries.js";

function entryName(entry: AnyWorkflowEntry): string {
  return `workflow entry "${entry.id}"`;
}

function isParallel(entry: AnyWorkflowEntry): entry is ParallelEntry<string, unknown> {
  return entry.kind === "parallel";
}

export function flattenEntries(steps: readonly WorkflowTimelineTuple[]): readonly AnyWorkflowEntry[] {
  return steps.flatMap(([, members]) => members.flatMap((entry) =>
    isParallel(entry) ? [entry, ...entry.branches.flatMap((branch) => branch.leaves)] : [entry]));
}

function* leaves(entry: AnyWorkflowEntry) {
  if (!isParallel(entry)) return;
  for (const branch of entry.branches) yield* branch.leaves;
}

function registerSteps(id: string, steps: readonly WorkflowTimelineTuple[]) {
  const groupKeys = new Set<string>();
  const groupLabels = new Set<string>();
  const entryObjects = new Set<AnyWorkflowEntry>();
  const entryIds = new Set<string>();
  const leafParents = new Map<AnyWorkflowEntry, string>();
  for (const [group, members] of steps) {
    const parsed = WorkflowStepSchema.parse({ key: group.key, label: group.label });
    TimelineCategoryKeySchema.parse(parsed.key);
    if (groupKeys.has(parsed.key)) throw new Error(`workflow ${id} repeats timeline group key "${parsed.key}"`);
    if (groupLabels.has(parsed.label)) throw new Error(`workflow ${id} repeats timeline group label "${parsed.label}"`);
    groupKeys.add(parsed.key);
    groupLabels.add(parsed.label);
    if (members.length === 0) throw new Error(`workflow ${id} timeline group "${parsed.key}" has no entries`);
    const groupOwner = group[GROUP_OWNER] ?? group;
    const admit = (entry: AnyWorkflowEntry): void => {
      if (entry.step !== undefined && entry.step !== groupOwner) {
        const sameKeyDifferentObject = entry.step.key === parsed.key
          ? `; same key but distinct step objects: "${parsed.label}" and "${entry.step.label}"`
          : "";
        throw new Error(
          `timeline group "${parsed.key}" claims ${entryName(entry)}, which belongs to step "${entry.step.key}"${sameKeyDifferentObject}`,
        );
      }
      if (entryObjects.has(entry)) {
        const parent = leafParents.get(entry);
        throw new Error(parent === undefined
          ? `${entryName(entry)} appears in more than one timeline tuple`
          : `${entryName(entry)} is a leaf of parallel entry "${parent}" and may not also appear in a timeline tuple`);
      }
      if (entryIds.has(entry.id)) throw new Error(`workflow ${id} declares entry id "${entry.id}" more than once`);
      entryObjects.add(entry);
      entryIds.add(entry.id);
    };
    for (const entry of members) {
      for (const leaf of leaves(entry)) leafParents.set(leaf, entry.id);
    }
    for (const entry of members) {
      admit(entry);
      for (const leaf of leaves(entry)) admit(leaf);
    }
  }
  return entryObjects;
}

export function validateSteps(
  id: string,
  steps: readonly WorkflowTimelineTuple[],
  resultReferences: readonly AnyWorkflowEntry[],
): void {
  if (steps.length === 0) throw new Error(`workflow ${id} requires at least one timeline group`);
  const entries = flattenEntries(steps);
  if (entries.length === 0) throw new Error(`workflow ${id} requires at least one entry`);

  const entryObjects = registerSteps(id, steps);
  const assertResolved = (owner: string, references: readonly AnyWorkflowEntry[]): void => {
    const seen = new Set<AnyWorkflowEntry>();
    for (const reference of references) {
      if (seen.has(reference)) throw new Error(`${owner} repeats reference "${reference.id}"`);
      seen.add(reference);
      if (!entryObjects.has(reference)) {
        throw new Error(`${owner} references unresolved entry "${reference.id}"`);
      }
    }
  };
  for (const entry of entries) assertResolved(entryName(entry), entry.references);
  assertResolved(`workflow ${id} result`, resultReferences);
  validateOmissions(id, steps);

  const visiting = new Set<AnyWorkflowEntry>();
  const visited = new Set<AnyWorkflowEntry>();
  const visit = (entry: AnyWorkflowEntry, path: readonly string[]): void => {
    if (visited.has(entry)) return;
    if (visiting.has(entry)) {
      throw new Error(`workflow ${id} dependency cycle: ${[...path, entry.id].join(" -> ")}`);
    }
    visiting.add(entry);
    for (const reference of entry.references) visit(reference, [...path, entry.id]);
    visiting.delete(entry);
    visited.add(entry);
  };
  for (const entry of entries) visit(entry, []);
}

function validateReaders(id: string, group: WorkflowTimelineGroup, manual: StepManualDeclaration, memberGroup: ReadonlyMap<AnyWorkflowEntry, WorkflowTimelineGroup>): void {
  const skipped = new Set(manual.skips ?? []);
  for (const [reader, readerGroup] of memberGroup) {
    if (readerGroup === group || readerGroup.manual !== undefined) continue;
    for (const reference of reader.references) {
      if (memberGroup.get(reference) !== group || !skipped.has(reference.id) || Object.hasOwn(manual.produces, reference.id)) continue;
      if (reader.kind === "task" && reader.contracts.includes(CompareReferenceFields)) continue;
      if (manual.orderOnlyReaders?.includes(reader.id) === true) continue;
      throw new Error(
        `workflow ${id} step "${group.key}" is omittable, but ${entryName(reader)} in step "${readerGroup.key}" reads its `
        + `${reference.kind} entry "${reference.id}", which omitting the step leaves unread; rebuild "${reference.id}" `
        + "from the step's omission form, move the reader into the step, or declare the check as its own entry "
        + "outside the omitted step",
      );
    }
  }
}

function validateOmissions(id: string, steps: readonly WorkflowTimelineTuple[]): void {
  const memberGroup = new Map<AnyWorkflowEntry, WorkflowTimelineGroup>();
  for (const [group, members] of steps) {
    for (const entry of members) {
      memberGroup.set(entry, group);
      for (const leaf of leaves(entry)) memberGroup.set(leaf, group);
    }
  }
  for (const [group, members] of steps) {
    const manual = group.manual;
    if (manual === undefined) continue;
    const memberById = new Map<string, AnyWorkflowEntry>();
    for (const entry of members) {
      memberById.set(entry.id, entry);
      for (const leaf of leaves(entry)) memberById.set(leaf.id, leaf);
    }
    for (const producedId of Object.keys(manual.produces)) {
      const produced = memberById.get(producedId);
      if (produced === undefined) {
        throw new Error(
          `workflow ${id} step "${group.key}" omission produces "${producedId}", which is not an entry of that step`,
        );
      }
      if (produced.kind !== "task") {
        throw new Error(
          `workflow ${id} step "${group.key}" omission produces "${producedId}", which is a ${produced.kind} entry; `
          + "only task entries are ever rebuilt from operator facts",
        );
      }
    }
    validateReaders(id, group, manual, memberGroup);
  }
}

export function entryNodeIds(entry: AnyWorkflowEntry): readonly string[] {
  return isParallel(entry)
    ? [entry.id, ...entry.branches.flatMap((branch) => branch.leaves.map((leaf) => leaf.id))]
    : [entry.id];
}

export function topologicalEntries(steps: readonly WorkflowTimelineTuple[], parallelOf: ReadonlyMap<AnyWorkflowEntry, ParallelEntry<string, unknown>>): readonly RuntimeEntry[] {
  const entries = flattenEntries(steps) as unknown as readonly RuntimeEntry[];
  const ordered: RuntimeEntry[] = [];
  const remaining = new Set(entries);
  while (remaining.size > 0) {
    const ready = entries.find((entry) =>
      remaining.has(entry)
      && [...entry.references, ...(parallelOf.get(entry)?.references ?? [])].every((reference) => !remaining.has(reference as RuntimeEntry)));
    if (ready === undefined) {
      throw new Error(`workflow dependency cycle among: ${[...remaining].map(({ id }) => id).join(", ")}`);
    }
    remaining.delete(ready);
    ordered.push(ready);
  }
  return Object.freeze(ordered);
}

export function parallelMembership(steps: readonly WorkflowTimelineTuple[]) {
  const membership = new Map<AnyWorkflowEntry, ParallelEntry<string, unknown>>();
  for (const entry of flattenEntries(steps)) {
    if (!isParallel(entry)) continue;
    for (const branch of entry.branches) for (const leaf of branch.leaves) membership.set(leaf, entry);
  }
  return membership;
}
