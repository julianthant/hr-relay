import { describe, expect, it, vi } from "vitest";
import { githubRelease, repository } from "../../../scripts/release/github.js";

const sha = "a".repeat(40);
const base = "b".repeat(40);
const merged = "c".repeat(40);
const tree = "d".repeat(40);
const api = `repos/${repository}`;
const prRoute = `${api}/pulls/42`;
const branch = (ref: string, commit: string) => ({ ref, sha: commit, repo: { full_name: repository } });
const pull = { head: branch("staging", sha), base: branch("main", base), state: "open", draft: false,
  merged: false, merge_commit_sha: null, mergeable_state: "clean" };

describe("GitHub promotion", () => {
  it.each([false, true])("refuses an unapproved promotion when merged is %s", (alreadyMerged) => {
    const run = vi.fn((program: string, [command, route]: string[]) => {
      if (program === "gh" && command === "api" && route === prRoute) {
        return JSON.stringify(alreadyMerged ? { ...pull, state: "closed", merged: true, merge_commit_sha: merged } : pull);
      }
      if (program === "gh" && command === "api" && route === `${api}/branches/main`) return JSON.stringify({ commit: { sha: merged } });
      if (program === "gh" && command === "pr" && route === "checks") return JSON.stringify([{ name: "other", bucket: "pass" }]);
      throw new Error("Unexpected command.");
    });
    const release = githubRelease("42", run, vi.fn());
    expect(() => release.verifyPromotion()).toThrow("The production check");
    expect(run).toHaveBeenCalledTimes(alreadyMerged ? 3 : 2);
  });

  it.each(["missing", "skipping", "pending", "fail", "cancel"])("refuses a %s codeql check", bucket => {
    const release = githubRelease("42", (program, [command, route]) => {
      if (program === "gh" && command === "api" && route === prRoute) return JSON.stringify(pull);
      if (program === "gh" && command === "pr" && route === "checks") {
        return JSON.stringify([{ name: "production", bucket: "pass" }, { name: bucket === "missing" ? "other" : "codeql", bucket: bucket === "missing" ? "pass" : bucket }]);
      }
      throw new Error("Unexpected command.");
    }, vi.fn());
    expect(() => release.verifyPromotion()).toThrow("codeql");
  });

  it("refuses to merge if staging changed after the preflight", () => {
    const run = vi.fn((program: string, [command, route]: string[]) => {
      if (program === "gh" && command === "api" && route === prRoute) return JSON.stringify(pull);
      if (program === "gh" && command === "pr" && route === "checks") return JSON.stringify([{ name: "production", bucket: "pass" }, { name: "codeql", bucket: "pass" }]);
      if (program === "gh" && command === "api" && route === `${api}/commits/${sha}`) return JSON.stringify({ sha, commit: { tree: { sha: tree } } });
      if (program === "gh" && command === "api" && route === `${api}/releases`) return "";
      if (program === "git" && command === "ls-remote") return "";
      throw new Error("Unexpected command.");
    });
    const release = githubRelease("42", run, vi.fn());
    release.verifyPromotion();
    run.mockReturnValueOnce(JSON.stringify({ ...pull, head: branch("staging", base) }));
    expect(() => release.publish()).toThrow("The staging head changed");
    expect(run).toHaveBeenCalledTimes(6);
  });

  it.each([false, true])("merges through GitHub at the approved head and requires the same tree before publication (extra main changes: %s)", extraMainChanges => {
    let promoted = false;
    let publishedTag: string | undefined;
    const apiResponse = (args: string[]) => {
      const route = args[1];
      if (route === prRoute) {
        return JSON.stringify(promoted ? { ...pull, state: "closed", merged: true, merge_commit_sha: merged } : pull);
      }
      if (route === "--method") {
        expect(args).toEqual(["api", "--method", "PUT", `${prRoute}/merge`, "-f", `sha=${sha}`, "-f", "merge_method=merge"]);
        promoted = true;
        return JSON.stringify({ merged: true, sha: merged });
      }
      if (route === `${api}/branches/main`) return JSON.stringify({ commit: { sha: merged } });
      if (route === `${api}/commits/${sha}`) return JSON.stringify({ sha, commit: { tree: { sha: tree } } });
      if (route === `${api}/commits/${merged}`) {
        return JSON.stringify({ sha: merged, commit: { tree: { sha: extraMainChanges ? base : tree } }, parents: [{ sha: base }, { sha }] });
      }
      if (route === `${api}/releases`) return "";
      throw new Error("Unexpected command.");
    };
    const run = vi.fn((program: string, args: string[]) => {
      const [command, route] = args;
      if (program === "gh" && command === "api") return apiResponse(args);
      if (program === "gh" && command === "pr" && route === "checks") return JSON.stringify([{ name: "production", bucket: "pass" }, { name: "codeql", bucket: "pass" }]);
      if (program === "git" && command === "ls-remote") return publishedTag === undefined ? "" : `${merged}\trefs/tags/${publishedTag}`;
      if (program === "gh" && command === "release" && route === "create") {
        expect(args[2]).toMatch(/^v\d{4}\.\d{2}\.\d{2}$/u);
        expect(args.slice(3)).toEqual(["--repo", repository, "--generate-notes", "--target", merged]);
        publishedTag = args[2];
        return "https://example.test/release";
      }
      throw new Error("Unexpected command.");
    });
    const release = githubRelease("42", run, vi.fn());
    expect(release.verifyPromotion()).toBe(tree);
    if (extraMainChanges) {
      expect(() => release.publish()).toThrow("GitHub main was merged, but its tree differs");
      expect(promoted).toBe(true);
      expect(publishedTag).toBeUndefined();
      expect(() => release.syncStaging()).toThrow("Main changed before the staging sync.");
      expect(() => release.target()).toThrow("Publish the release before deploying.");
      expect(run.mock.calls.some(([program, args]) => program === "gh" && args[0] === "release")).toBe(false);
      return;
    }
    release.publish();
    expect(publishedTag).toBeDefined();
    expect(release.target()).toEqual({ tag: publishedTag, commit: merged, approvedTree: tree, tree });
  });
});

it("refuses publication without verified promotion", () => {
  const run = vi.fn();
  const release = githubRelease("42", run, vi.fn());
  expect(() => release.publish()).toThrow("Verify the approved staging tree");
  expect(run).not.toHaveBeenCalled();
});

it("refuses a required-check pass without a verified staging tree", () => {
  const run = vi.fn((program: string, [command, route]: string[]) => {
    if (program === "gh" && command === "api" && route === prRoute) return JSON.stringify(pull);
    if (program === "gh" && command === "pr" && route === "checks") return JSON.stringify([{ name: "production", bucket: "pass" }, { name: "codeql", bucket: "pass" }]);
    if (program === "gh" && command === "api" && route === `${api}/commits/${sha}`) return JSON.stringify({ sha });
    throw new Error("Unexpected command.");
  });
  const release = githubRelease("42", run, vi.fn());
  expect(() => release.verifyPromotion()).toThrow();
  expect(() => release.publish()).toThrow("Verify the approved staging tree");
  expect(run).toHaveBeenCalledTimes(3);
});
