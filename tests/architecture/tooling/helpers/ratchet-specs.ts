import { existsSync } from "node:fs";
import { relative, resolve } from "node:path";
import { walkFiles } from "../../support/helpers/guard-files.js";
import { normalize } from "./ratchet-source.js";

export const REQUIRED_REBUILD_RATCHET_NAMES = [
  "fail-loud-catch-default",
  "nullish-literal-data-fallback",
  "wait-for-timeout-allowlist",
  "inline-selectors-workflows",
  "evaluate-named-fn",
  "import-cycles",
  "control-layering",
  "code-conventions",
  "frontend-tailwind-compliance",
] as const;

export type RebuildRatchetName = typeof REQUIRED_REBUILD_RATCHET_NAMES[number];

interface RebuildRatchetFixture {
  readonly files: Readonly<Record<string, string>>;
  readonly expected: RegExp;
}

interface RebuildRatchetSpec {
  readonly roots: readonly string[];
  readonly select?: (repoRelativePath: string) => boolean;
  readonly fixture: RebuildRatchetFixture;
}

export interface RebuildRatchetAudit {
  readonly state: "planned-absent" | "active";
  readonly files: readonly string[];
  readonly violations: readonly string[];
}

const SPECS: Readonly<Record<RebuildRatchetName, RebuildRatchetSpec>> = {
  "fail-loud-catch-default": {
    roots: ["src"],
    fixture: {
      files: { "src/core/bad.ts": "export function bad() { try { throw new Error(); } catch { return []; } }\n" },
      expected: /bare default/,
    },
  },
  "nullish-literal-data-fallback": {
    roots: ["src"],
    select: (path) => !path.startsWith("src/dashboard/"),
    fixture: {
      files: { "src/core/bad.ts": "export const bad = (data: { state?: string }) => data.state ?? \"queued\";\n" },
      expected: /nullish literal/,
    },
  },
  "wait-for-timeout-allowlist": {
    roots: ["src/backend/systems", "src/backend/processing", "src/workflows"],
    fixture: {
      files: {
        "src/stores/ucpath/tasks/bad.ts": "export const bad = async (page: any) => page.waitForTimeout(25);\n",
        "src/backend/systems/ucpath/tasks/bad.ts": "export const bad = async (page: any) => page.waitForTimeout(25);\n",
      },
      expected: /waitForTimeout/,
    },
  },
  "inline-selectors-workflows": {
    roots: ["src/backend/systems", "src/backend/processing", "src/workflows"],
    select: (path) => path.includes("/tasks/"),
    fixture: {
      files: {
        "src/stores/ucpath/tasks/bad.ts": "export const bad = (page: any) => page.locator(\"#employee\");\n",
        "src/backend/systems/ucpath/tasks/bad.ts": "export const bad = (page: any) => page.locator(\"#employee\");\n",
      },
      expected: /raw page\/locator/,
    },
  },
  "evaluate-named-fn": {
    roots: ["src/backend/systems", "src/backend/processing", "src/workflows"],
    fixture: {
      files: {
        "src/stores/ucpath/driver/bad.ts": "export const bad = (page: any) => page.evaluate(function named() { return true; });\n",
        "src/backend/systems/ucpath/driver/bad.ts": "export const bad = (page: any) => page.evaluate(function named() { return true; });\n",
      },
      expected: /named evaluated function/,
    },
  },
  "import-cycles": {
    roots: ["src"],
    fixture: {
      files: {
        "src/domain/a.ts": "import { b } from \"./b.js\"; export const a = b;\n",
        "src/domain/b.ts": "import { a } from \"./a.js\"; export const b = a;\n",
      },
      expected: /import cycle/,
    },
  },
  "control-layering": {
    roots: ["src"],
    fixture: {
      files: {
        "src/models/bad.ts": "import { task } from \"../workflow-kit/task.js\"; export const bad = task;\n",
        "src/workflow-kit/task.ts": "export const task = true;\n",
      },
      expected: /layer inversion/,
    },
  },
  "code-conventions": {
    roots: ["src"],
    fixture: {
      files: {
        "src/core/Bad_name.ts": "const value = true; export default value;\n",
        "src/core/nul-carrier.ts": "export const separator = \"\u0000\";\n",
      },
      expected: /(?=[\s\S]*(?:default export|filename))(?=[\s\S]*raw control byte)/,
    },
  },
  "frontend-tailwind-compliance": {
    roots: ["src/dashboard"],
    fixture: {

      files: {
        "src/dashboard/Bad.tsx": [
          "export function Bad() {",
          "  return (",
          "    <div className=\"bg-red-500 z-[9999]\">",
          "      <span className=\"animate-spin\" />",
          "      <img src=\"x.png\" />",
          "    </div>",
          "  );",
          "}",
          "",
        ].join("\n"),
        "src/dashboard/surfaces/shell/app-logo.ts": "export const plate = \"#245d9e\", glyph = \"#ffffff\", stray = \"#123456\";\n",
      },
      expected: /(?=[\s\S]*palette color)(?=[\s\S]*raw hex color)(?=[\s\S]*arbitrary z-index)(?=[\s\S]*reduced-motion)(?=[\s\S]*image without alt)/,
    },
  },
};

export function resolveFiles(name: RebuildRatchetName, repoRoot: string): RebuildRatchetAudit {
  const spec = SPECS[name];
  const roots = spec.roots.map((root) => resolve(repoRoot, root)).filter(existsSync);
  if (roots.length === 0) return { state: "planned-absent", files: [], violations: [] };
  const files = roots.flatMap((root) => walkFiles(root)).filter((file) => {
    const path = normalize(relative(repoRoot, file));
    return spec.select?.(path) ?? true;
  });
  if (files.length === 0) return { state: "planned-absent", files: [], violations: [] };
  return { state: "active", files, violations: [] };
}

export function rebuildRatchetFixture(name: RebuildRatchetName): RebuildRatchetFixture {
  return SPECS[name].fixture;
}
