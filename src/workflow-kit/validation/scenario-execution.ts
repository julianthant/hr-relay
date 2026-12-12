import { z } from "zod";
import { ScenarioIdSchema } from "../../rules/identity/ids.js";
import type { ScenarioId } from "../../rules/identity/ids.js";
import {
  DASHBOARD_SCENARIO_FILE_PATTERN, DECLARED_SCENARIO_MANIFEST, GRAPH_SCENARIO_FILE_PATTERN,
  INTEGRATION_SCENARIO_FILES, INTEGRATION_WALK_FILE_PATTERN,
} from "./scenario-manifest.js";

export {
  DASHBOARD_SCENARIO_FILE_PATTERN, DECLARED_SCENARIO_MANIFEST, ExecutableScenarioSpecSchema,
  GRAPH_SCENARIO_FILE_PATTERN, INTEGRATION_WALK_FILE_PATTERN,
} from "./scenario-manifest.js";

export const EXECUTABLE_SCENARIO_IDS: readonly ScenarioId[] = Object.freeze(
  DECLARED_SCENARIO_MANIFEST.map(({ scenarioId }) => scenarioId),
);

export function auditExecutableScenarioParity(
  referencedInput: readonly string[],
  observedInput: readonly string[] = EXECUTABLE_SCENARIO_IDS,
): readonly string[] {
  const violations: string[] = [];
  const referenced = referencedInput.map((id) => ScenarioIdSchema.parse(id));
  const observed = observedInput.map((id) => ScenarioIdSchema.parse(id));
  const registered = new Set(EXECUTABLE_SCENARIO_IDS);
  const referencedSet = new Set(referenced);
  const observedSet = new Set(observed);
  if (referencedSet.size !== referenced.length) violations.push("scenario references contain a duplicate id");
  if (observedSet.size !== observed.length) violations.push("observed scenario executions contain a duplicate id");
  for (const id of referencedSet) {
    if (!registered.has(id)) violations.push(`referenced scenario ${id} is not registered as executable`);
  }
  for (const id of registered) {
    if (!referencedSet.has(id)) violations.push(`executable scenario ${id} is orphaned from descriptors/contracts`);
    if (!observedSet.has(id)) violations.push(`registered scenario ${id} was not executed`);
  }
  for (const id of observedSet) {
    if (!registered.has(id)) violations.push(`observed execution ${id} has no scenario manifest row`);
  }
  return violations;
}

const ScenarioCorpusFileSchema = z.strictObject({
  file: z.string().min(1),
  itTitles: z.array(z.string()).readonly(),
});
export type ScenarioCorpusFile = z.infer<typeof ScenarioCorpusFileSchema>;

export function claimedScenarioId(title: string): string | undefined {
  const head = title.split(" — ")[0] ?? "";
  return ScenarioIdSchema.safeParse(head).success ? head : undefined;
}

function auditGraphClaims(file: string, claimed: readonly string[], registry: ScenarioRegistry, violations: string[]): void {
  const { registeredFile, graphClaimed, rowsByFile } = registry;
  if (claimed.length === 0) {
    violations.push(
      `${file} is named a graph scenario but declares no scenario id; every test in it is prose`,
    );
  }
  for (const id of claimed) {
    const declaredIn = registeredFile.get(id);
    if (declaredIn === undefined) {
      if (!graphClaimed.has(id)) {
        violations.push(
          `${file} declares scenario ${id}, which is in no manifest row and claims no graph path`,
        );
      }
      continue;
    }
    if (declaredIn !== file) {
      violations.push(`${file} declares scenario ${id}, whose manifest row names ${declaredIn}`);
    }
  }
  for (const id of rowsByFile.get(file) ?? []) {
    if (!claimed.includes(id)) violations.push(`${file} carries a manifest row for ${id} but declares no such test`);
  }
}

interface ScenarioRegistry {
  registeredFile: ReadonlyMap<string, string>;
  graphClaimed: ReadonlySet<string>;
  rowsByFile: ReadonlyMap<string, string[]>;
}

function auditScenarioFile({ file, itTitles }: ScenarioCorpusFile, registry: ScenarioRegistry, violations: string[]): void {
  const isGraphScenario = GRAPH_SCENARIO_FILE_PATTERN.test(file) || INTEGRATION_SCENARIO_FILES.some(registered => registered === file);
  const isWalk = INTEGRATION_WALK_FILE_PATTERN.test(file);
  const isDashboardScenario = DASHBOARD_SCENARIO_FILE_PATTERN.test(file);
  if (!isGraphScenario && !isWalk && !isDashboardScenario) {
    violations.push(
      `${file} is neither a graph scenario (<name>.scenario.test.ts), a dashboard scenario `
      + "(dashboard/<feature>/<name>.scenario.test.ts) nor an integration walk (<name>.walk.test.ts); "
      + "the corpus has exactly three kinds",
    );
    return;
  }
  if (itTitles.length === 0) violations.push(`${file} declares no test`);

  const claimed = itTitles
    .map((title) => claimedScenarioId(title))
    .filter((id): id is string => id !== undefined);

  if (isWalk || isDashboardScenario) {
    const kind = isWalk ? "an integration walk" : "a dashboard scenario";
    if (registry.rowsByFile.has(file)) {
      violations.push(`${file} is ${kind} and may not carry a manifest row`);
    }
    for (const id of claimed) {
      violations.push(
        `${file} is ${kind} and may not claim scenario ${id}; a graph path is claimed `
        + "by the scenario file that walks it",
      );
    }
    return;
  }
  auditGraphClaims(file, claimed, registry, violations);
}

export function auditScenarioCorpusLayout(
  filesInput: readonly unknown[],
  graphClaimedIdsInput: readonly string[],
): readonly string[] {
  const files = filesInput.map((file) => ScenarioCorpusFileSchema.parse(file));
  const graphClaimed = new Set(graphClaimedIdsInput.map((id) => String(ScenarioIdSchema.parse(id))));
  const violations: string[] = [];

  const paths = files.map(({ file }) => file);
  for (const [index, path] of paths.entries()) {
    if (paths.indexOf(path) !== index) violations.push(`${path} is listed twice in the corpus`);
  }

  const rowsByFile = new Map<string, string[]>();
  for (const row of DECLARED_SCENARIO_MANIFEST) {
    rowsByFile.set(row.file, [...(rowsByFile.get(row.file) ?? []), String(row.scenarioId)]);
  }
  const registeredFile = new Map(
    DECLARED_SCENARIO_MANIFEST.map((row) => [String(row.scenarioId), row.file] as const),
  );
  for (const file of rowsByFile.keys()) {
    if (!paths.includes(file)) {
      violations.push(`manifest rows name ${file}, which is not in the scenario corpus`);
    }
  }

  const registry = { registeredFile, graphClaimed, rowsByFile };
  for (const file of files) auditScenarioFile(file, registry, violations);

  return violations;
}
