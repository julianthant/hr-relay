// actions/github-script imports this file on its own Node runtime without npm ci, so it has no imports.

const WORKFLOW_FILE = "full.yml";
const WORKFLOW = `.github/workflows/${WORKFLOW_FILE}`;
const FULL_EVENTS = ["push", "workflow_dispatch"];

interface Run { id: number; event: string; path: string; head_sha: string; html_url: string; conclusion: string | null;
  head_repository?: { full_name: string } | null }
interface Job { id: number; run_id: number; run_attempt: number; name: string; conclusion: string | null; head_sha: string }
interface CheckRun { id: number; conclusion: string | null; app?: { slug: string } | null }
interface Commit { sha: string; commit: { tree: { sha: string } }; parents: { sha: string }[] }
interface PullRequest { base: { ref: string }; head: { ref: string; sha: string; repo?: { full_name: string } | null } }
type Params = Record<string, unknown>;
type Repo = { owner: string; repo: string };

export interface GitHub {
  paginate: <T>(method: (params: Params) => Promise<unknown>, params: Params) => Promise<T[]>;
  rest: {
    actions: {
      getJobForWorkflowRun: (params: Params) => Promise<{ data: Job }>;
      getWorkflowRunAttempt: (params: Params) => Promise<{ data: Run }>;
    };
    checks: { listForRef: (params: Params) => Promise<unknown> };
    repos: { getCommit: (params: Params) => Promise<{ data: Commit }> };
  };
}
export interface Context { repo: Repo; payload: { pull_request?: PullRequest } }

// A green full run is the successful `full` job of a staging push or dispatched full.yml run at exactly this commit.
export async function greenFullRun(github: GitHub, repo: Repo, sha: string): Promise<Run | undefined> {
  const checks = await github.paginate<CheckRun>(github.rest.checks.listForRef,
    { ...repo, ref: sha, check_name: "full", filter: "all", per_page: 100 });
  for (const check of checks) {
    if (check.conclusion !== "success" || check.app?.slug !== "github-actions") continue;
    const { data: job } = await github.rest.actions.getJobForWorkflowRun({ ...repo, job_id: check.id });
    if (job.name !== "full" || job.conclusion !== "success" || job.head_sha !== sha) continue;
    const { data: run } = await github.rest.actions.getWorkflowRunAttempt({ ...repo, run_id: job.run_id, attempt_number: job.run_attempt });
    if (FULL_EVENTS.includes(run.event) && run.path.split("@")[0] === WORKFLOW && run.head_sha === sha
      && run.head_repository?.full_name === `${repo.owner}/${repo.repo}`) return run;
  }
  return undefined;
}

// Release pull requests pass only on a green full run of the exact content they carry.
export async function fullRunProof({ github, context }: { github: GitHub; context: Context }): Promise<string> {
  const pr = context.payload.pull_request;
  if (!pr) throw new Error("The full-run proof needs a pull request.");
  const { repo } = context;
  if (pr.head.repo?.full_name !== `${repo.owner}/${repo.repo}`) throw new Error(`Pull request head ${pr.head.repo?.full_name} is not ${repo.owner}/${repo.repo}.`);
  const { ref, sha } = pr.head;
  if (pr.base.ref === "staging" && ref === "main") return `Main-to-staging sync ${sha} needs no full run: main moves only through the production gate.`;
  if (pr.base.ref === "staging" && ref === "development") return `Development ${sha} needs no full run before staging: the staging push runs it.`;
  if (pr.base.ref === "main" && ref === "staging") {
    const { data: head } = await github.rest.repos.getCommit({ ...repo, ref: sha });
    for (const candidate of [head.sha, ...head.parents.map(parent => parent.sha)]) {
      const run = await greenFullRun(github, repo, candidate);
      if (!run) continue;
      const tree = candidate === head.sha ? head.commit.tree.sha : (await github.rest.repos.getCommit({ ...repo, ref: candidate })).data.commit.tree.sha;
      if (tree === head.commit.tree.sha) return `Cut ${candidate} passed full run ${run.html_url}, and staging ${sha} carries its exact tree.`;
    }
    throw new Error(`No green full run proves staging ${sha} or a parent cut with its exact tree.`);
  }
  throw new Error(`No full-run proof rule for ${ref} into ${pr.base.ref}.`);
}
