import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, posix, relative } from "node:path";
import type { WorkflowLayoutModule } from "../../support/fixtures/workflow-layout-fixtures.js";
import { isStepHelperPath, workflowSourceFolder, workflowSourcePath } from "../../../src/workflow-kit/validation/source-layout.js";
import { declaredWorkflowId, moduleReferences, normalizeSourcePath } from "../../../scripts/build/workflow-source.js";
import { gitVisibleFiles, REPO_ROOT, walkFiles } from "../support/helpers/guard-files.js";

const WORKFLOWS_ROOT = "src/workflows";
const TOP_LEVEL_FILES = new Set(["registry.ts", "child-registry.ts", "AGENTS.md"]);

type SourceDeclaration = { readonly value: string } | { readonly unreadable: string };

interface WorkflowLayoutTree {
  readonly helpers: ReadonlySet<string>;
  readonly importViolations: readonly string[];
  readonly directories: readonly string[];
  readonly files: readonly string[];
  readonly declaredIds: ReadonlyMap<string, SourceDeclaration>;
}

function readDeclaration(read: () => string): SourceDeclaration {
  try {
    return { value: read() };
  } catch (error) {
    return { unreadable: error instanceof Error ? error.message : String(error) };
  }
}

export function collectWorkflowLayoutTree(root: string): WorkflowLayoutTree {
  const directories: string[] = [];
  const files: string[] = [];
  const declaredIds = new Map<string, SourceDeclaration>();

  function walk(relative: string): void {
    for (const name of readdirSync(join(root, relative)).sort()) {
      const child = `${relative}/${name}`;
      if (statSync(join(root, child)).isDirectory()) {
        directories.push(child);
        walk(child);
        continue;
      }
      files.push(child);
      if (name === "workflow.ts" || name === "step.ts") {
        declaredIds.set(child, readDeclaration(() => declaredWorkflowId(join(root, child))));
      }
    }
  }

  if (existsSync(join(root, WORKFLOWS_ROOT))) walk(WORKFLOWS_ROOT);
  return { directories, files, declaredIds, ...stepImports(root, new Set(files.filter(isStepHelperPath))) };
}

export function importPath(path: string, specifier: string): string | undefined {
  const target = specifier.replace(/[?#].*$/u, "");
  if (target.startsWith(".")) return posix.join(posix.dirname(path), target);
  if (target.startsWith("@/")) return posix.join("src/dashboard", target.slice(2));
  if (target.startsWith("/src/")) return posix.normalize(target.slice(1));
  return undefined;
}

function importedHelper(path: string, specifier: string, candidates: ReadonlySet<string>) {
  const base = importPath(path, specifier);
  if (base === undefined) return undefined;
  const target = base.replace(/\.[jt]s$/u, "") + ".ts";
  const helper = candidates.has(target) ? target : base + "/index.ts";
  return candidates.has(helper) ? helper : undefined;
}

const extensions = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".mtsx", ".ctsx", ".mjsx", ".cjsx"];

function stepImports(root: string, candidates: ReadonlySet<string>) {
  const importViolations: string[] = [];
  const folders = new Set([...candidates].map(path => posix.dirname(path)));
  const names = ["workflows/", ...new Set([...candidates].map(path => posix.basename(path, ".ts")))];
  const paths = root === REPO_ROOT ? gitVisibleFiles(["."]) : walkFiles(root, { extensions }).map(path => relative(root, path));
  const imports = new Map<string, string[]>();
  for (const raw of paths) {
    const path = normalizeSourcePath(raw);
    if (!extensions.includes(posix.extname(path))) continue;
    const workflow = path.startsWith(WORKFLOWS_ROOT + "/");
    const content = readFileSync(join(root, path), "utf8");
    if (!workflow && !content.includes("\\") && !names.some(name => content.includes(name))) continue;
    const local: string[] = [];
    const { references, violations } = moduleReferences(path, content, names);
    importViolations.push(...violations);
    for (const { specifier } of references) {
      const helper = importedHelper(path, specifier, candidates);
      if (helper === undefined) continue;
      if (posix.dirname(helper) === posix.dirname(path)) local.push(helper);
      else importViolations.push(`${path} imports private step helper ${helper} from outside its step folder`);
    }
    if (local.length) imports.set(path, local);
  }
  return { helpers: reachableHelpers(folders, imports), importViolations };
}

function reachableHelpers(folders: ReadonlySet<string>, imports: ReadonlyMap<string, string[]>) {
  const helpers = new Set<string>();
  const pending = [...folders].map(folder => folder + "/step.ts");
  for (const path of pending) {
    for (const helper of imports.get(path) ?? []) {
      if (helpers.has(helper)) continue;
      helpers.add(helper);
      pending.push(helper);
    }
  }
  return helpers;
}

function depth(path: string): number {
  return path.split("/").length - WORKFLOWS_ROOT.split("/").length;
}

export function childrenOf(paths: readonly string[], parent: string): readonly string[] {
  return paths.filter((path) => posix.dirname(path) === parent).map((path) => path.slice(parent.length + 1));
}

function auditEntries(
  modules: readonly WorkflowLayoutModule[],
  tree: WorkflowLayoutTree,
  directories: ReadonlySet<string>,
  violations: string[],
): Map<string, string> {
  const files = new Set(tree.files);

  const addressed = new Map<string, string>();
  for (const module of modules) {
    const folder = workflowSourceFolder(module.id, module.role);
    addressed.set(folder, module.id);
    if (!directories.has(folder)) {
      violations.push(
        `workflow ${module.id} (role ${module.role.kind}) is addressed to ${folder}/, which does not exist`,
      );
      continue;
    }

    const entryPath = workflowSourcePath(module.id, module.role);
    if (!files.has(entryPath)) violations.push(`workflow ${module.id} must author ${entryPath}, which is missing`);
    const entryName = module.role.kind === "chunk-harness" ? "step.ts" : "workflow.ts";
    for (const name of childrenOf(tree.files, folder)) {
      if (name === entryName || tree.helpers.has(folder + "/" + name)) continue;
      if (module.role.kind !== "chunk-harness" && name === "task-registry.ts") continue;
      if (module.role.kind !== "chunk-harness" && name === "index.ts") continue;
      violations.push(
        `workflow ${module.id} authors ${folder}/${name} beside ${entryPath}; a workflow folder holds exactly its `
        + `one ${entryName}`,
      );
    }
    const declared = tree.declaredIds.get(entryPath);
    if (declared === undefined) continue;
    if ("unreadable" in declared) {
      violations.push(`${entryPath}: ${declared.unreadable}`);
    } else if (declared.value !== module.id) {
      violations.push(
        `${entryPath} declares workflow id ${declared.value}, but the module `
        + `addressed there is ${module.id}; a folder holds the workflow its role names (§1.2.2)`,
      );
    }
  }

  return addressed;
}

function auditRoot(tree: WorkflowLayoutTree, addressed: ReadonlyMap<string, string>, violations: string[]): void {
  for (const directory of tree.directories) {
    if (depth(directory) === 1 && addressed.get(directory) === undefined) {
      violations.push(
        `${directory}/ sits at the top level of ${WORKFLOWS_ROOT}/ but no registered workflow is addressed there; `
        + "a top-level folder is a rail entry (§1.2.2 rule 1)",
      );
    }
    if (depth(directory) === 4) {
      violations.push(
        `${directory}/ is nested below a step folder; the ${WORKFLOWS_ROOT}/ tree is exactly three levels deep — `
        + "a workflow folder, steps/, and its step folders (§1.2.2)",
      );
    }
  }
  for (const file of tree.files) {
    if (depth(file) !== 1 || TOP_LEVEL_FILES.has(file.slice(WORKFLOWS_ROOT.length + 1))) continue;
    violations.push(
      `${file} sits directly under ${WORKFLOWS_ROOT}/; only ${[...TOP_LEVEL_FILES].join(", ")} and registered `
      + "workflow folders may (§1.2.2 rule 1)",
    );
  }

}

function auditSteps(
  module: WorkflowLayoutModule,
  layout: { tree: WorkflowLayoutTree; directories: ReadonlySet<string> },
  addressed: ReadonlyMap<string, string>,
  violations: string[],
): void {
  const folder = workflowSourceFolder(module.id, module.role);
  const { tree, directories } = layout;
  if (!directories.has(folder)) return;
  const stepsFolder = `${folder}/steps`;
  const subFolders = childrenOf(tree.directories, stepsFolder);
  for (const stray of childrenOf(tree.directories, folder).filter((name) => name !== "steps" && name !== "tasks")) {
    violations.push(`${folder}/${stray}/ is outside the steps/ folder`);
  }
  if (!module.timelineDeclared) {
    if (subFolders.length > 0) {
      violations.push(
        `workflow ${module.id} declares no timeline (the per-node default) but ${folder}/ holds step `
        + `folder(s) ${subFolders.join(", ")}; a step folder is a DECLARED category (§1.2.2 rule 2)`,
      );
    }
    return;
  }
  const declaredKeys = new Set(module.timelineKeys);
  for (const name of subFolders) {
    if (!declaredKeys.has(name)) {
      violations.push(
        `${stepsFolder}/${name}/ is a step folder ${module.id} does not declare as a timeline group — `
        + `it declares: ${module.timelineKeys.join(", ")}`,
      );
      continue;
    }

    const harness = addressed.get(`${stepsFolder}/${name}`);
    if (harness === undefined) {
      violations.push(
        `${stepsFolder}/${name}/ holds no retained chunk-harness; a step folder exists only to hold the harness `
        + "that proves the step",
      );
    }
  }
}

export function auditWorkflowLayout(
  modules: readonly WorkflowLayoutModule[],
  tree: WorkflowLayoutTree,
): readonly string[] {
  const violations = [...tree.importViolations];
  const directories = new Set(tree.directories);
  const addressed = auditEntries(modules, tree, directories, violations);
  auditRoot(tree, addressed, violations);
  for (const module of modules) {
    if (module.role.kind === "chunk-harness") continue;
    auditSteps(module, { tree, directories }, addressed, violations);
  }

  return violations;
}

export const PATH_RULE_CONSUMERS = [
  "tests/architecture/workflow-kit/descriptor-coverage.test.ts",
] as const;

export function auditPathRuleSingleSource(sources: ReadonlyMap<string, string>): readonly string[] {
  const violations: string[] = [];
  for (const [path, source] of sources) {
    if (!/from "(?:\.\.\/)+src\/workflow-kit\/validation\/source-layout\.js"/.test(source)) {
      violations.push(
        `${path} must derive a descriptor's path from src/workflow-kit/validation/source-layout.ts (§1.2.2 arm d)`,
      );
    }
    if (/`[^`]*src\/workflows\/\$\{/.test(source)) {
      violations.push(
        `${path} builds a ${WORKFLOWS_ROOT}/ path by interpolation; the path-from-role rule lives in `
        + "src/workflow-kit/validation/source-layout.ts and nowhere else (§1.2.2 arm d)",
      );
    }
  }
  return violations;
}
