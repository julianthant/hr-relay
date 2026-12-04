import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const script = fileURLToPath(new URL("../../../scripts/test/ci-run.sh", import.meta.url));

describe("CI shell runner", () => {
  it.each([0, 7])("preserves shard output, paths and Vitest exit status %s", exitCode => {
    const root = mkdtempSync(join(tmpdir(), "relay-ci-shell-"));
    try {
      const bin = join(root, "bin");
      const temp = join(root, "temp");
      mkdirSync(bin);
      mkdirSync(temp);
      const timings = { testResults: [{ name: "/repo/tests/native proof.integration.test.ts", startTime: 0, endTime: 210 }] };
      const raw = { success: exitCode === 0, testResults: [{ ...timings.testResults[0],
        assertionResults: [{ fullName: "native proof", failureMessages: exitCode ? ["proof failed"] : [] }],
      }] };
      writeFileSync(join(bin, "npx"), `#!/usr/bin/env bash
if [ "$1" = tsx ]; then printf 'tests/native proof.integration.test.ts\\0'; fi
`);
      writeFileSync(join(bin, "npm"), `#!/usr/bin/env bash
printf '%s\\n' "$@" > "$CI_ARGS"
for arg in "$@"; do
  case "$arg" in
    --outputFile.json=*) printf '%s' "$CI_REPORT" > "\${arg#*=}" ;;
  esac
done
echo 'Vitest output'
exit "$CI_EXIT"
`);
      for (const command of ["npx", "npm"]) chmodSync(join(bin, command), 0o755);
      const reports = new Set<string>();
      for (const platform of ["macOS", "Windows"]) {
        for (const group of ["native", "serial", "storage"]) {
          const args = join(root, "args");
          const result = spawnSync("bash", [script, "integration", group, "1/5", "--maxWorkers=1"], {
            env: { ...process.env, PATH: `${bin}:${dirname(process.execPath)}:/usr/bin:/bin`, RUNNER_TEMP: temp.replaceAll("/", "\\"),
              RUNNER_OS: platform, CI_ARGS: args, CI_EXIT: String(exitCode), CI_REPORT: JSON.stringify(raw) }, encoding: "utf8",
          });
          expect(result.error).toBeUndefined();
          expect(result.status).toBe(exitCode);
          expect(result.stdout).toBe("Vitest output\n");
          const passed = readFileSync(args, "utf8").trim().split("\n");
          expect(passed).toContain("tests/native proof.integration.test.ts");
          expect(passed).toContain("--maxWorkers=1");
          expect(passed).toContain("--reporter=verbose");
          expect(passed).toContain("--reporter=json");
          const report = `${temp}/durations/${platform}-integration-${group}-1.json`;
          expect(passed).toContain(`--outputFile.json=${report}`);
          expect(JSON.parse(readFileSync(report, "utf8"))).toEqual(exitCode === 0 ? timings : raw);
          reports.add(report);
        }
      }
      expect(reports.size).toBe(6);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
