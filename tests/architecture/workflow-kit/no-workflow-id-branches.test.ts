import { readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

import { STEP_PROOF_MODULES } from "../../../src/backend/app/registries/step-proof-modules.js";
import { CHILD_ONLY_WORKFLOW_MODULES, WORKFLOW_MODULES } from "../../../src/backend/app/registries/workflow-registry.js";
import { gitVisibleFilesIn, REPO_ROOT } from "../support/helpers/guard-files.js";

const GENERIC_ROOTS = [
  "src/dashboard/", "src/backend/app/", "src/backend/transports/", "src/backend/runtime/", "src/backend/logs/",
  "src/backend/runs/commands/", "src/backend/runs/projections/", "src/backend/runs/queries/",
  "src/backend/runs/exports/", "src/backend/runs/trust/", "src/backend/runs/start/",
  "src/backend/runs/notifications/", "src/backend/runs/explain/",
] as const;
const GENERIC_RUN_FILES = new Set([
  "src/backend/runs/lifecycle/support.ts",
]);

export interface WorkflowIdSite {
  readonly path: string;
  readonly workflowIds: readonly string[];
  readonly reason: string;
}

const OCR_SERVICE = "OCR is the one workflow with its own record service; these files serve its records and queue.";

const DRY_RUN_TARGETS = "the one registration from a workflow id to its dry-run manifest and canonical-input resolver; ingress shapes differ per workflow.";

const ALLOWED_SITES: readonly WorkflowIdSite[] = [
  { path: "src/backend/app/dry-run/manifests.ts", workflowIds: ["person-lookup", "separations", "separations-kuali-finalization"], reason: DRY_RUN_TARGETS },
  { path: "src/backend/app/registries/test-target-schema.ts", workflowIds: ["person-lookup", "separations", "separations-kuali-finalization"],
    reason: "the public test-target registry names the supported workflows without dispatching production behavior." },
  { path: "src/backend/runs/projections/run-queue-projection/projection-activity.ts", workflowIds: ["separations"],
    reason: "fixture Activity uses the same Separations-only canonical identity corpus as indexed Activity." },
  { path: "src/backend/runs/queries/activity-summaries.ts", workflowIds: ["separations"],
    reason: "the Activity distinct-person fold reads a done Separations run's terminal identity; other workflows count as foreign." },
  { path: "src/backend/app/composition/dashboard/operator-projection.ts", workflowIds: ["ocr"], reason: OCR_SERVICE },
  { path: "src/backend/app/composition/runtime-composition.ts", workflowIds: ["ocr"], reason: OCR_SERVICE },
  { path: "src/backend/app/composition/worker/run-resources.ts", workflowIds: ["ocr", "ocr-page"], reason: OCR_SERVICE },
  { path: "src/backend/runs/commands/gate-command.ts", workflowIds: ["ocr"], reason: OCR_SERVICE },
  { path: "src/backend/runs/queries/run-detail.ts", workflowIds: ["ocr"], reason: OCR_SERVICE },
  { path: "src/backend/runs/queries/ocr-record-members.ts", workflowIds: ["ocr", "person-lookup", "i9-lookup"],
    reason: `${OCR_SERVICE} Record members name the lookup child families OCR starts.` },
  { path: "src/backend/runs/queries/daily-records-subject.ts",
    workflowIds: ["person-lookup", "i9-check", "onbase", "onbase-import-document", "separations",
      "emergency-contact-member", "work-study", "onboarding"],
    reason: "Daily Records selects retained person, job and document facts from each workflow's stored input or result." },
  { path: "src/backend/runs/queries/daily-records-population.ts",
    workflowIds: ["emergency-contact", "emergency-contact-member", "i9-check-start", "i9-check", "onbase"],
    reason: "Daily Records groups batch owners with their member workflows and edges." },
  { path: "src/backend/runs/queries/daily-records-ocr.ts",
    workflowIds: ["emergency-contact-member", "emergency-contact"],
    reason: "Daily Records projects Emergency Contact OCR records and hides members already represented by a child run." },
  { path: "src/backend/runs/queries/daily-records-evidence.ts",
    workflowIds: ["onbase", "onbase-import-document"],
    reason: "Daily Records classifies OnBase upload receipts separately from other write evidence." },
];

function inScope(path: string): boolean {
  if (!/\.tsx?$/u.test(path) || /\.(?:test|scenario|walk)\./u.test(path)) return false;
  return GENERIC_ROOTS.some((root) => path.startsWith(root)) || GENERIC_RUN_FILES.has(path);
}

function covers(site: WorkflowIdSite, path: string): boolean {
  return site.path.endsWith("/") ? path.startsWith(site.path) : path === site.path;
}

export function workflowIdBranchIssues(
  sources: ReadonlyMap<string, string>,
  ids: readonly string[],
  sites: readonly WorkflowIdSite[],
): readonly string[] {
  const issues: string[] = [];
  const used = new Set<string>();
  for (const [path, text] of sources) {
    if (!inScope(path) || !ids.some((id) => text.includes(`"${id}"`) || text.includes(`'${id}'`) || text.includes(`\`${id}\``))) continue;
    const source = ts.createSourceFile(path, text, ts.ScriptTarget.ESNext, true, path.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
    const visit = (node: ts.Node): void => {
      if (ts.isStringLiteralLike(node) && ids.includes(node.text)) {
        const index = sites.findIndex((site) => covers(site, path) && site.workflowIds.includes(node.text));
        if (index >= 0) used.add(`${index}\u001f${node.text}`);
        else {
          const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
          issues.push(`${path}:${line} names workflow "${node.text}" in generic code; serve the fact from the workflow's own definition`);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  sites.forEach((site, index) => {
    if (site.reason.trim() === "") issues.push(`${site.path}: allowed workflow-id site needs a reason`);
    for (const id of site.workflowIds) {
      if (!used.has(`${index}\u001f${id}`)) issues.push(`${site.path} / "${id}": stale allowed workflow-id site; remove it`);
    }
  });
  return issues;
}

const ids = [...WORKFLOW_MODULES, ...CHILD_ONLY_WORKFLOW_MODULES, ...STEP_PROOF_MODULES].map((module) => String(module.descriptor.id));
const sources = new Map(
  gitVisibleFilesIn(REPO_ROOT, ["src"]).filter(inScope).map((path) => [path, readFileSync(join(REPO_ROOT, path), "utf8")]),
);

describe("generic code branches on no workflow id", () => {
  it("the repository passes and the scan is not empty", () => {
    expect(ids.length).toBeGreaterThan(3);
    expect(sources.size).toBeGreaterThan(100);
    expect(workflowIdBranchIssues(sources, ids, ALLOWED_SITES)).toEqual([]);
  });

  it("refuses a new branch in generic code", () => {
    const changed = new Map(sources);
    changed.set("src/dashboard/client/new-branch.ts", `export const isLookup = (id: string) => id === "${ids[0]}";\n`);
    expect(workflowIdBranchIssues(changed, ids, ALLOWED_SITES)).toEqual([
      expect.stringContaining(`src/dashboard/client/new-branch.ts:1 names workflow "${ids[0]}"`),
    ]);
  });

  it("refuses an allowed file naming a workflow its entry does not list", () => {
    const site = ALLOWED_SITES.find((entry) => !entry.path.endsWith("/"))!;
    const other = ids.find((id) => !site.workflowIds.includes(id))!;
    const changed = new Map(sources);
    changed.set(site.path, `${sources.get(site.path)}\nexport const injected = "${other}";\n`);
    expect(workflowIdBranchIssues(changed, ids, ALLOWED_SITES)).toEqual([expect.stringContaining(`names workflow "${other}"`)]);
  });

  it("refuses a stale entry and an entry with no reason", () => {
    const stale: WorkflowIdSite = { path: "src/services/", workflowIds: ["not-a-workflow"], reason: "" };
    expect(workflowIdBranchIssues(sources, [...ids, "not-a-workflow"], [...ALLOWED_SITES, stale])).toEqual([
      "src/services/: allowed workflow-id site needs a reason",
      'src/services/ / "not-a-workflow": stale allowed workflow-id site; remove it',
    ]);
  });

  it("ignores tests and code outside the generic roots", () => {
    const changed = new Map(sources);
    changed.set("src/dashboard/client/branch.test.ts", `export const id = "${ids[0]}";\n`);
    changed.set(`src/workflows/${ids[0]}/extra.ts`, `export const id = "${ids[0]}";\n`);
    expect(workflowIdBranchIssues(changed, ids, ALLOWED_SITES)).toEqual([]);
  });
});
