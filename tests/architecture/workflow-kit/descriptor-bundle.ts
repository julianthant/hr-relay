import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collectSourceClosure } from "../../../scripts/build/workflow-source.js";
import { REPO_ROOT } from "../support/helpers/guard-files.js";

const BUNDLE_SAFE_ROOTS = ["src/models/", "src/rules/", "src/workflow-kit/", "src/workflows/"];

export function bundleViolations(entry: string, root = REPO_ROOT): readonly string[] {
  const violations: string[] = [];
  for (const source of collectSourceClosure(root, join(root, entry))) {
    const isEntry = source.path === entry;
    const inBundleRoot = BUNDLE_SAFE_ROOTS.some((root) => source.path.startsWith(root));
    if (!isEntry && !inBundleRoot) {
      violations.push(`${entry}: reaches ${source.path}, which is outside the bundle-safe roots`);
    }
    violations.push(...source.violations);
    for (const { specifier, typeOnly } of source.references) {
      if (typeOnly || specifier.startsWith(".") || specifier === "zod") continue;
      violations.push(`${source.path}: value-imports "${specifier}" outside zod`);
    }
  }
  return violations;
}

export function withBundleBreach(kind: "backend" | "system", check: (root: string) => void) {
  const root = mkdtempSync(join(tmpdir(), `hrauto-${kind}-bundle-`));
  try {
    mkdirSync(join(root, "src/workflows/probe"), { recursive: true });
    if (kind === "backend") {
      mkdirSync(join(root, "src/backend/runtime"), { recursive: true });
      writeFileSync(join(root, "src/backend/runtime/engine.ts"), "export const engine = true;\n");
      writeFileSync(join(root, "src/workflows/probe/workflow.ts"), 'import { engine } from "../../backend/runtime/engine.js"; export const value = engine;\n');
    } else {
      mkdirSync(join(root, "src/backend/systems/crm/tasks"), { recursive: true });
      writeFileSync(join(root, "src/backend/systems/crm/tasks/read.ts"), "export const read = true;\n");
      writeFileSync(join(root, "src/workflows/probe/workflow.ts"), 'import { read } from "../../backend/systems/crm/tasks/read.js"; export const value = read;\n');
    }
    check(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

export function stepBundleViolations(helperSource: string): string {
  const root = mkdtempSync(join(tmpdir(), "relay-step-bundle-"));
  const folder = "src/workflows/probe/steps/read";
  try {
    mkdirSync(join(root, folder), { recursive: true });
    mkdirSync(join(root, "src/backend/systems/crm"), { recursive: true });
    writeFileSync(join(root, "src/backend/systems/crm/driver.ts"), "export const read = true;");
    writeFileSync(join(root, folder, "step.ts"), 'import "./read-input.js";');
    writeFileSync(join(root, folder, "read-input.ts"), helperSource);
    const paths = collectSourceClosure(root, join(root, folder, "step.ts")).map(source => source.path);
    assert.deepEqual(paths, [...paths].sort());
    return bundleViolations(folder + "/step.ts", root).join("\n");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
