import { execFileSync, fork, spawnSync, type ChildProcess } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";

const homes: string[] = [];

afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

function checkout(scenario: string) {
  const home = mkdtempSync(join(realpathSync(tmpdir()), "relay-start-"));
  homes.push(home);
  const root = join(home, "Projects", scenario === "other checkout" ? "hr-relay" : "hr-relay-production");
  const entry = join(root, "scripts", "dev", "relay-start.ts");
  mkdirSync(join(root, "scripts", "dev"), { recursive: true });
  copyFileSync(new URL("../../../scripts/dev/relay-start.ts", import.meta.url), entry);
  mkdirSync(join(root, "config"));
  const ports = { launcherLockPort: 0 };
  writeFileSync(join(root, "config", "runtime-isolation.json"), JSON.stringify({ profiles: { production: ports, staging: ports } }));
  const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
  git("init", "-b", "main");
  git("config", "user.name", "Relay");
  git("config", "user.email", "relay@example.invalid");
  git("remote", "add", "origin", "https://github.com/julianthant/hr-relay.git");
  git("add", ".");
  git("commit", "-m", "base");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  if (scenario === "unreachable") git("commit", "--allow-empty", "-m", "unreleased");
  if (scenario !== "untagged") git("tag", "-a", scenario === "other tag" ? "preview" : "v2026.12.01.2", "-m", "tag");
  if (scenario !== "branch" && scenario !== "staging") git("switch", "--detach", "--quiet");
  if (scenario === "dirty") writeFileSync(join(root, "unexpected.ts"), "");
  const observe = join(home, "observe.mjs");
  writeFileSync(observe, [
    'import net from "node:net"',
    'import { syncBuiltinESMExports } from "node:module"',
    'net.createServer = () => { process.stdout.write("bind"); process.exit(0) }',
    'syncBuiltinESMExports()',
  ].join("\n"));
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))),
    HOME: home, USERPROFILE: home, RELAY_RUNTIME_PROFILE: scenario === "staging" ? "staging" : "production" };
  return { root, home, git, observe, entry, env };
}

function launch(scenario: string) {
  const { root, home, git, observe, entry, env } = checkout(scenario);
  const result = spawnSync(process.execPath, ["--import", observe, entry, "serve"], { cwd: home, env, encoding: "utf8" });
  return { root, head: git("rev-parse", "HEAD"), result };
}

async function launchResult(child: ChildProcess) {
  let stdout = "";
  let stderr = "";
  child.stdout?.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
  child.stderr?.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
  const code = await new Promise<number | null>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
  });
  return { code, stdout, stderr };
}

it.each(["branch", "untagged", "unreachable", "other tag", "other checkout", "dirty"])("refuses %s before the launcher bind", scenario => {
  const { root, head, result } = launch(scenario);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("ProductionCheckoutError");
  expect(result.stderr).toContain(root);
  expect(result.stderr).toContain(head);
  expect(result.stdout).toBe("");
});

it.each(["release", "staging"])("reaches the launcher bind for %s", scenario => {
  const { result } = launch(scenario);
  expect(result.status).toBe(0);
  expect(result.stdout).toBe("bind");
});

it.each(["approved", "earlier commit with the same tree", "retargeted tag", "wrong tree", "advanced main"])("checks the %s release pin before binding", async fault => {
  const { home, git, observe, entry, env } = checkout("release");
  const earlier = git("rev-parse", "HEAD");
  const tag = "v2026.12.01.3";
  git("commit", "--allow-empty", "-m", "approved");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  git("tag", tag, fault === "retargeted tag" ? earlier : "HEAD");
  git("tag", "v2026.12.01.4");
  const commit = git("rev-parse", "HEAD");
  const tree = fault === "wrong tree" ? "a".repeat(40) : git("rev-parse", "HEAD^{tree}");
  if (fault === "advanced main") {
    git("commit", "--allow-empty", "-m", "newer main");
    git("update-ref", "refs/remotes/origin/main", "HEAD");
    git("switch", "--detach", commit);
  }
  if (fault === "earlier commit with the same tree") git("switch", "--detach", "v2026.12.01.2");
  const child = fork(entry, ["serve-release", commit, tag, tree], { cwd: home, env, execArgv: ["--import", observe], silent: true });
  const { code, stdout, stderr } = await launchResult(child);
  expect(code).toBe(fault === "approved" ? 0 : 1);
  expect(stdout).toBe(fault === "approved" ? "bind" : "");
  if (fault !== "approved") expect(stderr).toContain("Production checkout differs from the approved release pin.");
});

it.each([
  ["GIT_DIR", "private-value"],
  ["GIT_RELAY_SYNTHETIC", ""],
] as const)("refuses %s before pinned release Git work or bind", async (key, value) => {
  const home = mkdtempSync(join(realpathSync(tmpdir()), "relay-start-"));
  homes.push(home);
  const observe = join(home, "observe.mjs");
  writeFileSync(observe, [
    'import childProcess from "node:child_process";',
    'import net from "node:net";',
    'import { syncBuiltinESMExports } from "node:module";',
    'childProcess.execFileSync = () => {',
    '  process.stdout.write("git");',
    '  throw new Error("Unexpected Git command.");',
    '};',
    'net.createServer = () => {',
    '  process.stdout.write("bind");',
    '  throw new Error("Unexpected launcher bind.");',
    '};',
    'syncBuiltinESMExports();',
  ].join("\n"));
  const entry = new URL("../../../scripts/dev/relay-start.ts", import.meta.url);
  const child = fork(entry, ["serve-release", "a".repeat(40), "v2026.12.01.2", "b".repeat(40)], {
    cwd: home, env: { HOME: home, USERPROFILE: home, RELAY_RUNTIME_PROFILE: "production", [key]: value },
    execArgv: ["--import", observe], silent: true,
  });
  const { code, stdout, stderr } = await launchResult(child);
  expect(code).toBe(1);
  expect(stdout).toBe("");
  expect(stderr).toContain("ProductionCheckoutError");
  expect(stderr).toContain("at HEAD unknown.");
  expect(stderr).toContain("Remove Git environment overrides before starting the approved release.");
  expect(stderr).not.toContain("private-value");
});
