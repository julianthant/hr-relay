import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const roots: string[] = [];
const nothingOmitted = { pastCap: [], excluded: [] };

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("affected integration job summary", () => {
  it.each([
    {
      draft: false, pastCap: ["tests/cap-a.integration.test.ts", "tests/cap-b.integration.test.ts"],
      excluded: ["tests/native.integration.test.ts"],
      summary: [
        "## Affected tests not run", "", "### Past the cap", "",
        "    tests/cap-a.integration.test.ts", "    tests/cap-b.integration.test.ts", "",
        "### Excluded (native or serial)", "", "    tests/native.integration.test.ts", "",
      ].join("\n"),
    },
    { draft: false, ...nothingOmitted, summary: "## Every affected test ran\n" },
    { draft: true, ...nothingOmitted, summary: null },
  ])("writes the summary for draft=$draft and omitted cap files $pastCap", ({ draft, pastCap, excluded, summary }) => {
    const workflow = readFileSync(new URL("../../../.github/workflows/checks.yml", import.meta.url), "utf8");
    const script = workflow.match(/id: affected\n[\s\S]*?\| node -e '([^']+)'/u)?.[1];
    if (!script) throw new Error("Missing affected integration plan adapter");
    const root = mkdtempSync(join(tmpdir(), "affected-summary-"));
    roots.push(root);
    const output = join(root, "output");
    const jobSummary = join(root, "summary");
    const scheduled = { core: false, shardCount: 1, shards: [["tests/scheduled.integration.test.ts"]] };
    execFileSync(process.execPath, ["-e", script], {
      input: JSON.stringify({ ...scheduled, pastCap, excluded }),
      env: { ...process.env, DRAFT: String(draft), GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: jobSummary },
    });

    expect(readFileSync(output, "utf8")).toBe(`plan=${JSON.stringify(scheduled)}\n`);
    expect(existsSync(jobSummary) ? readFileSync(jobSummary, "utf8") : null).toBe(summary);
  });
});
