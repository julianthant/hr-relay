import { z } from "zod";
import { systemClock } from "../../src/rules/time/clock.js";
import type { ProductionReleaseTarget } from "./production-smoke.js";
import { nextReleaseTag } from "./release.js";

export const repository = "julianthant/hr-relay";
export const remote = `https://github.com/${repository}.git`;
const api = `repos/${repository}`;
const shaSchema = z.string().regex(/^[0-9a-f]{40}$/u);
const tagPattern = /^v\d{4}\.\d{2}\.\d{2}(?:\.[1-9]\d*)?$/u;
const releaseTagOrder = new Intl.Collator("en", { numeric: true });
const branchSchema = z.object({ ref: z.string(), sha: shaSchema, repo: z.object({ full_name: z.string() }).nullable() });
const pullSchema = z.object({
  head: branchSchema, base: branchSchema, state: z.enum(["open", "closed"]), draft: z.boolean(),
  merged: z.boolean(), merge_commit_sha: shaSchema.nullable(), mergeable_state: z.string(),
});
type Run = (program: string, args: string[]) => string;
export type PublishedReleaseTarget = ProductionReleaseTarget & { approvedTree: string; tree: string; previous?: ProductionReleaseTarget };

type Pull = z.infer<typeof pullSchema>;
interface Promotion {
  number: string;
  run: Run;
  report: (message: string) => void;
  approvedHead?: string;
  approvedTree?: string;
  tree?: string;
  tag?: string;
  commit?: string;
  previous: ProductionReleaseTarget | undefined;
}

function gh({ run }: Promotion, ...args: string[]) {
  return run("gh", args);
}

function read<T>(promotion: Promotion, route: string, schema: z.ZodType<T>): T {
  return schema.parse(JSON.parse(gh(promotion, "api", `${api}/${route}`)));
}

function pull(promotion: Promotion) {
  return read(promotion, `pulls/${promotion.number}`, pullSchema);
}

function main(promotion: Promotion) {
  return read(promotion, "branches/main", z.object({ commit: z.object({ sha: shaSchema }) })).commit.sha;
}

function tags({ run }: Promotion) {
  const entries = new Map<string, string>();
  const output = run("git", ["ls-remote", "--tags", remote]);
  for (const line of output.split("\n").filter(Boolean)) {
    const match = /^([0-9a-f]{40})\trefs\/tags\/(.+?)(\^\{\})?$/u.exec(line);
    if (match === null) throw new Error("Could not read remote release tags.");
    if (match[3] !== undefined || !entries.has(match[2])) entries.set(match[2], match[1]);
  }
  return entries;
}

function releases(promotion: Promotion) {
  return gh(promotion, "api", `${api}/releases`, "--paginate", "--jq", ".[] | [.tag_name, .draft] | @tsv")
    .split("\n").filter(Boolean).map(line => {
      const [tag, draft] = line.split("\t");
      if (!tag || (draft !== "true" && draft !== "false")) throw new Error("Could not read GitHub Releases.");
      return { tag, draft: draft === "true" };
    });
}

function validateBranches({ head, base }: Pull) {
  if (head.ref !== "staging" || base.ref !== "main" || head.repo?.full_name !== repository || base.repo?.full_name !== repository) {
    throw new Error("Release requires a staging-to-main pull request in HR Relay.");
  }
}

function merge(promotion: Promotion, pr: Pull) {
  if (pr.merged) return shaSchema.parse(pr.merge_commit_sha);
  const result = z.object({ merged: z.literal(true), sha: shaSchema }).parse(JSON.parse(
    gh(promotion, "api", "--method", "PUT", `${api}/pulls/${promotion.number}/merge`, "-f", `sha=${pr.head.sha}`, "-f", "merge_method=merge"),
  ));
  return result.sha;
}

function verify(promotion: Promotion, pr: Pull) {
  validateBranches(pr);
  if (pr.merged) {
    if (pr.merge_commit_sha !== main(promotion)) throw new Error("This promotion is no longer the main tip.");
  } else if (pr.state !== "open" || pr.draft || pr.mergeable_state !== "clean") {
    throw new Error("The staging promotion must be open, ready, and clear of GitHub merge requirements.");
  }
  const checks = z.array(z.object({ name: z.string(), bucket: z.string() })).parse(JSON.parse(
    gh(promotion, "pr", "checks", promotion.number, "--repo", repository, "--required", "--json", "name,bucket"),
  ));
  for (const name of ["production", "codeql"]) {
    if (!checks.some(check => check.name === name && check.bucket === "pass")) {
      throw new Error(`The ${name} check must pass.`);
    }
  }
  if (checks.some(check => check.bucket !== "pass" && check.bucket !== "skipping")) {
    throw new Error("All other required checks must pass.");
  }
}

function pickTag(promotion: Promotion, target: string | null) {
  const currentTags = tags(promotion);
  const existing = releases(promotion);
  const matching = [...currentTags].filter(([name, sha]) => tagPattern.test(name) && sha === target);
  if (matching.length > 1) throw new Error("More than one release tag names this promotion.");
  return { currentTags, existing, tag: matching[0]?.[0] ?? nextReleaseTag(systemClock.todayLocal(), [
    ...currentTags.keys(), ...existing.map(release => release.tag),
  ]) };
}

function confirm(promotion: Promotion, commit: string, approvedHead: string) {
  const merged = pull(promotion);
  if (!merged.merged || merged.merge_commit_sha !== commit || commit !== main(promotion)) {
    throw new Error("GitHub did not confirm the promotion as the main tip.");
  }
  const { parents, commit: details } = read(promotion, `commits/${commit}`, z.object({
    sha: z.literal(commit), parents: z.array(z.object({ sha: shaSchema })), commit: z.object({ tree: z.object({ sha: shaSchema }) }),
  }));
  if (parents.length !== 2 || parents[1].sha !== approvedHead) throw new Error("The merge commit does not contain the approved staging head as its second parent.");
  return details.tree.sha;
}

function previousRelease(plan: ReturnType<typeof pickTag>, tag: string) {
  let previous: ProductionReleaseTarget | undefined;
  for (const release of plan.existing) {
    const priorCommit = plan.currentTags.get(release.tag);
    if (priorCommit !== undefined && !release.draft && tagPattern.test(release.tag)
      && releaseTagOrder.compare(release.tag, tag) < 0
      && (previous === undefined || releaseTagOrder.compare(release.tag, previous.tag) > 0)) {
      previous = { tag: release.tag, commit: priorCommit };
    }
  }
  return previous;
}

function publish(promotion: Promotion) {
  const { approvedHead, approvedTree, report } = promotion;
  if (approvedHead === undefined || approvedTree === undefined) throw new Error("Verify the approved staging tree before publishing.");
  const pr = pull(promotion);
  if (pr.head.sha !== approvedHead) throw new Error("The staging head changed after approval. Review the updated promotion.");
  verify(promotion, pr);
  const commit = merge(promotion, pr);
  const tree = confirm(promotion, commit, approvedHead);
  if (tree !== approvedTree) {
    throw new Error("GitHub main was merged, but its tree differs from the approved staging tree. Keep production stopped and prepare an approved forward fix.");
  }
  const plan = pickTag(promotion, commit);
  const { tag } = plan;
  const existing = plan.existing.find(release => release.tag === tag);
  if (existing?.draft) throw new Error("The promotion tag has a draft release. Resolve it before continuing.");
  if (existing === undefined) {
    const target = plan.currentTags.has(tag) ? ["--verify-tag"] : ["--target", commit];
    report(gh(promotion, "release", "create", tag, "--repo", repository, "--generate-notes", ...target));
  }
  if (tags(promotion).get(tag) !== commit) throw new Error("The published tag does not point to the promotion merge commit.");
  promotion.commit = commit;
  promotion.tag = tag;
  promotion.tree = tree;
  promotion.previous = previousRelease(plan, tag);
  report(`Published ${tag} at ${commit}.`);
}

function verifyPromotion(promotion: Promotion) {
  const pr = pull(promotion);
  verify(promotion, pr);
  const approvedTree = read(promotion, `commits/${pr.head.sha}`, z.object({
    sha: z.literal(pr.head.sha), commit: z.object({ tree: z.object({ sha: shaSchema }) }),
  })).commit.tree.sha;
  promotion.approvedHead = pr.head.sha;
  promotion.approvedTree = approvedTree;
  const { report } = promotion;
  report(`Release tag ${pickTag(promotion, pr.merged ? pr.merge_commit_sha : null).tag}`);
  return approvedTree;
}

function syncStaging(promotion: Promotion) {
  const { commit, tag, report } = promotion;
  if (commit === undefined || commit !== main(promotion)) throw new Error("Main changed before the staging sync.");
  const comparison = read(promotion, `compare/staging...${commit}`, z.object({ ahead_by: z.number().int().nonnegative() }));
  if (comparison.ahead_by === 0) return;
  const existing = read(promotion, "pulls?state=open&base=staging&head=julianthant%3Amain", z.array(z.object({ html_url: z.url() })));
  report(existing[0]?.html_url ?? gh(promotion, "pr", "create", "--repo", repository, "--base", "staging", "--head", "main",
    "--title", `Release: Sync main into staging after ${tag}`, "--body", `Sync the merge commit for release ${tag} back into staging.`));
}

function target({ tag, commit, approvedTree, tree, previous }: Promotion): PublishedReleaseTarget {
  if (tag === undefined || commit === undefined || approvedTree === undefined || tree === undefined) throw new Error("Publish the release before deploying.");
  return previous === undefined ? { tag, commit, approvedTree, tree } : { tag, commit, approvedTree, tree, previous };
}

export function githubRelease(number: string, run: Run, report: (message: string) => void) {
  const promotion: Promotion = { number, run, report, previous: undefined };
  return {
    verifyPromotion: () => verifyPromotion(promotion),
    publish: () => publish(promotion),
    syncStaging: () => syncStaging(promotion),
    target: () => target(promotion),
  };
}
