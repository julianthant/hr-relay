import { execFileSync, spawnSync } from "node:child_process";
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
  const env = { ...process.env, HOME: home, USERPROFILE: home, RELAY_RUNTIME_PROFILE: scenario === "staging" ? "staging" : "production" };
  const result = spawnSync(process.execPath, ["--import", observe, entry, "serve"], { cwd: home, env, encoding: "utf8" });
  return { root, head: git("rev-parse", "HEAD"), result };
}

it.each(["branch", "untagged", "unreachable", "other tag", "other checkout", "dirty"])("refuses %s before the launcher bind", scenario => {
  const { root, head, result } = checkout(scenario);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("ProductionCheckoutError");
  expect(result.stderr).toContain(root);
  expect(result.stderr).toContain(head);
  expect(result.stdout).toBe("");
});

it.each(["release", "staging"])("reaches the launcher bind for %s", scenario => {
  const { result } = checkout(scenario);
  expect(result.status).toBe(0);
  expect(result.stdout).toBe("bind");
});
