import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { fullRunProof, greenFullRun } from "../../../scripts/ci/full-run.js";
import type { Context, GitHub } from "../../../scripts/ci/full-run.js";

const repo = { owner: "owner", repo: "relay" };
const sha = "a".repeat(40);

interface FakeRun { id: number; event: string; path: string; head_sha: string; full?: string; conclusion?: string; repo?: string;
  runId?: number; attempt?: number }
interface Fake { runs?: FakeRun[]; foreignChecks?: { sha: string; id: number; conclusion: string; slug: string }[];
  commits?: Record<string, { tree: string; parents: string[] }> }

// A GitHub API stand-in: each run has a `full` job whose check run shares its id.
function fake({ runs = [], foreignChecks = [], commits = {} }: Fake) {
  const calls: string[] = [];
  const runFor = (id: number) => runs.find(run => run.id === id);
  const method = (name: string, respond: (params: Record<string, unknown>) => unknown[]) =>
    Object.assign(async () => Promise.reject(new Error(`${name} must be paginated`)), { respond, label: name });
  const github: GitHub = {
    paginate: async <T>(operation: (params: Record<string, unknown>) => Promise<unknown>, params: Record<string, unknown>) => {
      const { respond, label } = operation as unknown as { respond: (params: Record<string, unknown>) => unknown[]; label: string };
      calls.push(label);
      return Promise.resolve(respond(params) as T[]);
    },
    rest: {
      actions: {
        getJobForWorkflowRun: async ({ job_id }) => {
          calls.push("getJob");
          const run = runFor(Number(job_id) - 1000);
          if (!run) throw new Error("API 404");
          return Promise.resolve({ data: { id: Number(job_id), run_id: run.runId ?? run.id, run_attempt: run.attempt ?? 1,
            name: "full", conclusion: run.full ?? null, head_sha: run.head_sha } });
        },
        getWorkflowRunAttempt: async ({ run_id, attempt_number }) => {
          calls.push("getRunAttempt");
          const run = runs.find(candidate => (candidate.runId ?? candidate.id) === run_id && (candidate.attempt ?? 1) === attempt_number);
          if (!run) throw new Error("API 404");
          return Promise.resolve({ data: { ...run, id: Number(run_id), html_url: `https://example.test/runs/${String(run_id)}`,
            conclusion: run.conclusion ?? run.full ?? null,
            head_repository: { full_name: run.repo ?? "owner/relay" } } });
        },
      },
      checks: {
        listForRef: method("checks", ({ ref, check_name, filter }) => {
          expect({ check_name, filter }).toEqual({ check_name: "full", filter: "all" });
          return [...runs.filter(run => run.head_sha === ref && run.full !== undefined)
            .map(run => ({ id: run.id + 1000, conclusion: run.full, app: { slug: "github-actions" } })),
          ...foreignChecks.filter(check => check.sha === ref).map(check => ({ id: check.id, conclusion: check.conclusion, app: { slug: check.slug } }))];
        }),
      },
      repos: {
        getCommit: async ({ ref }) => {
          calls.push("getCommit");
          const commit = commits[String(ref)];
          if (!commit) throw new Error("API 404");
          return Promise.resolve({ data: { sha: String(ref), commit: { tree: { sha: commit.tree } }, parents: commit.parents.map(parent => ({ sha: parent })) } });
        },
      },
    },
  };
  return { github, calls };
}

const pushed = (id: number, extra: Partial<FakeRun> = {}): FakeRun => ({ id, event: "push", path: ".github/workflows/full.yml",
  head_sha: sha, full: "success", ...extra });
const context = (pull_request?: Context["payload"]["pull_request"]): Context => ({ repo, payload: { pull_request } });

describe("green full run", () => {
  it("counts a staging push or dispatched full run at this commit", async () => {
    for (const event of ["push", "workflow_dispatch"]) {
      expect(await greenFullRun(fake({ runs: [pushed(1, { event })] }).github, repo, sha)).toMatchObject({ id: 1 });
    }
    expect(await greenFullRun(fake({ runs: [pushed(5, { path: ".github/workflows/full.yml@refs/heads/staging" })] }).github, repo, sha))
      .toMatchObject({ id: 5 });
  });

  it("ignores verdicts that are not green, other events, workflows, repositories and apps", async () => {
    const rejected = [
      pushed(1, { event: "schedule" }),
      pushed(2, { path: ".github/workflows/staging.yml" }),
      pushed(3, { repo: "fork/relay" }),
      pushed(4, { head_sha: "b".repeat(40) }),
      ...["failure", "cancelled", "skipped"].map((full, i) => pushed(10 + i, { full })),
    ];
    const foreignChecks = [{ sha, id: 7, conclusion: "success", slug: "other-app" }];
    expect(await greenFullRun(fake({ runs: rejected, foreignChecks }).github, repo, sha)).toBeUndefined();
  });

  it("lets API failures fail the lookup", async () => {
    const { github } = fake({});
    github.rest.checks.listForRef = Object.assign(async () => Promise.reject(new Error("unused")),
      { respond: () => { throw new Error("API down"); }, label: "checks" });
    await expect(greenFullRun(github, repo, sha)).rejects.toThrow("API down");
  });
});

describe("staging and release full-run proof", () => {
  const head = (ref: string, headSha = sha, full_name = "owner/relay") => ({ ref, sha: headSha, repo: { full_name } });
  const prove = (fixture: Fake, base: string, prHead: ReturnType<typeof head>) =>
    fullRunProof({ github: fake(fixture).github, context: context({ base: { ref: base }, head: prHead }) });

  it("passes a development cut without a full run because the staging push runs it", async () => {
    const { github, calls } = fake({});
    await expect(fullRunProof({ github, context: context({ base: { ref: "staging" }, head: head("development") }) }))
      .resolves.toBe(`Development ${sha} needs no full run before staging: the staging push runs it.`);
    expect(calls).toEqual([]);
  });

  it("passes the main-to-staging sync without a full run and refuses other heads", async () => {
    await expect(prove({}, "staging", head("main"))).resolves.toContain("Main-to-staging sync");
    await expect(prove({ runs: [pushed(1)] }, "staging", head("cut/x"))).rejects.toThrow("No full-run proof rule");
    await expect(prove({ runs: [pushed(1)] }, "staging", head("development", sha, "fork/relay"))).rejects.toThrow("is not owner/relay");
    await expect(fullRunProof({ github: fake({}).github, context: context() })).rejects.toThrow("needs a pull request");
  });

  it("passes a staging release only through a parent cut with a green full run and the same tree", async () => {
    const cut = "c".repeat(40);
    const previous = "d".repeat(40);
    const merge = "e".repeat(40);
    const commits = { [merge]: { tree: "t1", parents: [previous, cut] }, [cut]: { tree: "t1", parents: [] }, [previous]: { tree: "t0", parents: [] } };
    const runs = [pushed(1, { head_sha: cut })];
    await expect(prove({ runs, commits }, "main", head("staging", merge))).resolves
      .toBe(`Cut ${cut} passed full run https://example.test/runs/1, and staging ${merge} carries its exact tree.`);
    await expect(prove({ runs, commits: { ...commits, [cut]: { tree: "t2", parents: [] } } }, "main", head("staging", merge)))
      .rejects.toThrow("No green full run proves staging");
    await expect(prove({ runs: [pushed(1, { head_sha: cut, full: "failure" })], commits }, "main", head("staging", merge)))
      .rejects.toThrow("No green full run proves staging");
    await expect(prove({ runs: [pushed(1, { head_sha: merge })], commits }, "main", head("staging", merge))).resolves.toContain(`Cut ${merge}`);
  });
});

it("loads under plain Node without imports, as actions/github-script does", () => {
  const file = fileURLToPath(new URL("../../../scripts/ci/full-run.ts", import.meta.url));
  expect(readFileSync(file, "utf8")).not.toMatch(/^import /mu);
  const result = spawnSync(process.execPath, ["--input-type=module", "-e",
    `const m = await import(${JSON.stringify(file)}); console.log(Object.keys(m).sort().join(","));`], { encoding: "utf8" });
  expect(result.stderr).not.toMatch(/Error/u);
  expect(result.stdout.trim()).toBe("fullRunProof,greenFullRun");
});
