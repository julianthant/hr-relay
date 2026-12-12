import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fileRunBug, findOpenIssue, ghSend, pastCapRunBug, readPastCapReports, retryDelaySeconds, type SendResult } from "../../../scripts/test/past-cap-bug.js";

vi.mock("node:child_process", () => ({ spawnSync: vi.fn() }));

const dirs: string[] = [];
afterEach(() => {
  vi.resetAllMocks();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const run = { root: "/work", runId: "77", runUrl: "https://example.test/run/77", sha: "abc123", jobUrls: { "1": "https://example.test/job/1", "2": "https://example.test/job/2" } };
const report = (shard: string, ...results: [string, string, string?][]) => ({
  shard, testResults: results.map(([name, status, message]) => ({ name, status, ...(message ? { message } : {}) })),
});

describe("past-cap run Bug", () => {
  it("lists every red file once with its shard job link under a title shared across runs", () => {
    const { files, bug } = pastCapRunBug({ ...run, reports: [
      report("1", ["/work/tests/b.integration.test.ts", "failed", "boom"], ["/work/tests/ok.integration.test.ts", "passed"]),
      report("2", ["/work/tests/a.integration.test.ts", "failed"], ["/work/tests/b.integration.test.ts", "failed", "again"]),
    ] });
    expect(files).toEqual(["tests/a.integration.test.ts", "tests/b.integration.test.ts"]);
    expect(bug.title).toBe("ci / past-cap-red-files");
    expect(pastCapRunBug({ ...run, runId: "78", reports: [] }).bug.title).toBe(bug.title);
    expect(bug.body).toContain("[77](https://example.test/run/77) on abc123");
    expect(bug.body).toContain("- tests/a.integration.test.ts ([shard 2](https://example.test/job/2))");
    expect(bug.body).toContain("- tests/b.integration.test.ts ([shard 2](https://example.test/job/2))");
    expect(bug.body).toContain("again");
    expect(bug.body).not.toContain("ok.integration");
  });

  it("masks checkout and shard temp directories before truncating published diagnostics", () => {
    const message = "\u001b[31mMissing\u001b[0m /work/src/a.ts in /dev/shm/relay-tmp.Ab1234/cache and /tmp/log " +
      "x".repeat(910) + " /dev/shm/relay-tmp.Zy9876/trace";
    const { bug } = pastCapRunBug({ ...run, reports: [report("1", ["/work/tests/a.integration.test.ts", "failed", message])] });
    expect(bug.body).toContain("tests/a.integration.test.ts ([shard 1](https://example.test/job/1))");
    expect(bug.body).toContain("Missing <root>/src/a.ts in <tmp>/cache and <tmp>/log");
    expect(bug.body).toContain("<tmp>/trace");
    expect(bug.body).not.toMatch(/\/work|\/dev\/shm|relay-tmp|\/tmp\//u);
  });

  it.each(["/dev/shm/relay-tmp.Ab1234", posix.join("/home", "runner", "work", "_temp"), "/tmp"])(
    "masks %s in file URLs and before punctuation without changing relative names", temp => {
      const message = `at load (file://${temp}/module.mjs:1:2)
Directories: ${temp}, ${temp}. See tests/tmp/a.ts and ./tmp/b.ts`;
      const { bug } = pastCapRunBug({ ...run, reports: [report("1", ["/work/tests/tmp/a.integration.test.ts", "failed", message])] });
      expect(bug.body).toContain("tests/tmp/a.integration.test.ts ([shard 1](https://example.test/job/1))");
      expect(bug.body).toContain("at load (file://<tmp>/module.mjs:1:2)");
      expect(bug.body).toContain("Directories: <tmp>, <tmp>. See tests/tmp/a.ts and ./tmp/b.ts");
      expect(bug.body).not.toContain(`file://${temp}`);
    },
  );

  it("names no file when every test passed", () => {
    expect(pastCapRunBug({ ...run, reports: [report("1", ["/work/tests/ok.integration.test.ts", "passed"])] }).files).toEqual([]);
  });

  it("reads reports from disk so a payload past the argument limit still names the failure", () => {
    const dir = mkdtempSync(join(tmpdir(), "past-cap-reports-"));
    dirs.push(dir);
    mkdirSync(join(dir, "reports", "past-cap-report-1"), { recursive: true });
    const passing = Array.from({ length: 4000 }, (_, i) => ({ name: `${dir}/tests/ok-${i}.integration.test.ts`, status: "passed" }));
    writeFileSync(join(dir, "reports", "past-cap-report-1", "past-cap-report.json"), JSON.stringify({
      testResults: [...passing, { name: `${dir}/tests/red.integration.test.ts`, status: "failed", message: "boom" }],
    }));
    const reports = readPastCapReports(join(dir, "reports"));
    expect(pastCapRunBug({ ...run, root: dir, reports }).files).toEqual(["tests/red.integration.test.ts"]);
    expect(reports[0]?.shard).toBe("1");
  });

  it("includes every red file from a broad failure", () => {
    const names = Array.from({ length: 80 }, (_, i) => `/work/tests/red-${i}.integration.test.ts`);
    const { files, bug } = pastCapRunBug({ ...run, reports: [report("1", ...names.map((name): [string, string] => [name, "failed"]))] });
    expect(files).toHaveLength(80);
    expect(bug.body.split("\n").filter(line => line.startsWith("- tests/red-"))).toHaveLength(80);
  });
});

describe("posting to GitHub", () => {
  const repo = "owner/repo";
  const { bug } = pastCapRunBug({ ...run, reports: [report("1", ["/work/tests/red.integration.test.ts", "failed"])] });

  it.each([
    { listed: "12\tci / past-cap-login-contract\n", issue: undefined, path: "repos/owner/repo/issues" },
    { listed: "300\tci / past-cap-red-files\n12\tci / past-cap-login-contract\n25\tci / past-cap-red-files\n", issue: 25, path: "repos/owner/repo/issues/25/comments" },
  ])("posts once to $path", async ({ listed, issue, path }) => {
    vi.mocked(spawnSync)
      .mockReturnValueOnce({ pid: 1, output: [], status: 0, signal: null, stdout: listed, stderr: "" })
      .mockReturnValueOnce({ pid: 1, output: [], status: 0, signal: null, stdout: "HTTP/2 201\n", stderr: "" });
    const openIssue = findOpenIssue(repo, bug.title);
    expect(openIssue).toBe(issue);
    expect(await fileRunBug({ bug, openIssue, send: ghSend(repo), sleep: vi.fn(), remainingMs: () => 540_000 })).toBe(true);
    expect(spawnSync).toHaveBeenCalledTimes(2);
    const args = vi.mocked(spawnSync).mock.calls[1]?.[1];
    if (!Array.isArray(args)) throw new Error("Expected gh CLI arguments.");
    expect(args).toContain(path);
    const body: unknown = args.find((arg: unknown) => typeof arg === "string" && arg.startsWith("body="));
    if (issue === undefined) {
      expect(args).toEqual(expect.arrayContaining(["title=ci / past-cap-red-files", "type=Bug", "milestone=2", "parent_issue_id=6845004172"]));
      for (const line of ["Outcome:", "Stop when:", "Owned paths:", "Branch: task/ci/past-cap-red-files", "Checks:", "Skills:", "Tier: normal", "Kind: backend", "Milestone: Mac fixes", "Parent: #2535", "Blocked by: none", "Gate: none"]) {
        expect(body).toContain(line);
      }
      expect(body).toContain(bug.body);
    } else {
      expect(args).toEqual(["api", "--include", "-X", "POST", path, "-f", `body=${bug.body}`]);
    }
  });
});

describe("filing the run Bug", () => {
  const bug = { title: "ci / past-cap-red-files", body: "body" };
  const attempt = async (results: SendResult[], openIssue?: number, remainingMs = 540_000) => {
    const requests: { kind: string; issue?: number }[] = [];
    const sleeps: number[] = [];
    const filed = await fileRunBug({
      bug, openIssue, remainingMs: () => remainingMs,
      send: async ({ kind, issue }) => {
        requests.push({ kind, issue });
        return results.shift() ?? { status: 201 };
      },
      sleep: async ms => { sleeps.push(ms); },
    });
    return { filed, requests, sleeps };
  };

  it("sends one create request or one comment on the open tracking Bug", async () => {
    expect(await attempt([{ status: 201 }])).toEqual({ filed: true, requests: [{ kind: "create", issue: undefined }], sleeps: [] });
    expect((await attempt([{ status: 201 }], 12)).requests).toEqual([{ kind: "comment", issue: 12 }]);
  });

  it("waits out a cooldown that fits the budget and retries once", async () => {
    const retried = await attempt([{ status: 403, retryAfterSeconds: 30 }]);
    expect(retried).toMatchObject({ filed: true, sleeps: [30_000] });
    expect(retried.requests.map(request => request.kind)).toEqual(["create", "create"]);
  });

  it("assumes the one-minute secondary-limit wait when GitHub names none", async () => {
    expect((await attempt([{ status: 429 }])).sleeps).toEqual([60_000]);
  });

  it("gives up at once when the cooldown outlasts the job budget", async () => {
    expect(await attempt([{ status: 403, retryAfterSeconds: 1800 }])).toMatchObject({ filed: false, sleeps: [] });
  });

  it("compares the cooldown with the time the job has left, not a fixed allowance", async () => {
    expect(await attempt([{ status: 403, retryAfterSeconds: 500 }], undefined, 480_000)).toMatchObject({ filed: false, sleeps: [] });
    expect(await attempt([{ status: 403, retryAfterSeconds: 500 }], undefined, 600_000)).toMatchObject({ filed: true, sleeps: [500_000] });
    expect(await attempt([{ status: 403, retryAfterSeconds: 100 }], undefined, 120_000)).toMatchObject({ filed: false, sleeps: [] });
  });

  it("retries only once and never for a rejection that is not rate limiting", async () => {
    expect((await attempt([{ status: 403, retryAfterSeconds: 1 }, { status: 403, retryAfterSeconds: 1 }])).filed).toBe(false);
    expect((await attempt([{ status: 422 }])).requests).toHaveLength(1);
  });

  it.each([
    { headers: { "retry-after": "7", "x-ratelimit-remaining": "9", "x-ratelimit-reset": "2800" }, delay: 7 },
    { headers: { "x-ratelimit-remaining": "5", "x-ratelimit-reset": "2800" }, delay: undefined },
    { headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1030" }, delay: 30 },
    { headers: {}, delay: undefined },
  ] as { headers: Record<string, string>; delay: number | undefined }[])("reads the wait from $headers", ({ headers, delay }) => {
    expect(retryDelaySeconds(headers, 1000)).toBe(delay);
  });
});
