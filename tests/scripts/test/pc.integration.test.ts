import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { pcResultSchema, runPc, type PcHost } from "../../../scripts/test/pc.js";

const green = "tests/models/a.test.ts";
const red = "tests/backend/b.integration.test.ts";
const other = process.platform === "win32" ? "darwin" : "win32";
const roots: string[] = [];
const testSettings = { RELAY_TEST_RAM_MB: "2048", RELAY_TEST_TIME_SCALE: "2.5" };
type Listed = { file: string; title: string; platform: string };
const listed = (title: string): Listed => ({ file: green, title, platform: other });
afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture(reportFiles?: (selected: readonly string[]) => readonly string[], runErrors: readonly string[] = []) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "relay-pc-run-")));
  roots.push(base);
  const root = join(base, "checkout");
  const settings = join(root, "scripts/test/test-settings.json");
  mkdirSync(dirname(settings), { recursive: true });
  writeFileSync(settings, JSON.stringify(testSettings));
  writeFileSync(join(root, "package.json"), JSON.stringify({ engines: { node: `>=${process.versions.node}` } }));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  git("init", "--quiet");
  git("add", ".");
  git("-c", "user.name=PC fixture", "-c", "user.email=pc@example.invalid", "commit", "--quiet", "-m", "base");
  const commands: string[][] = [];
  const envs: NodeJS.ProcessEnv[] = [];
  const resultFile = join(base, "result.json");
  const host: PcHost = {
    root, resultFile, tempParent: base, env: {},
    run: async (program, args, env) => {
      commands.push([program, ...args]);
      envs.push(env);
      const listing = args.find(arg => arg.startsWith("--json="))?.slice("--json=".length);
      if (listing) writeFileSync(listing, JSON.stringify([green, red].map(file => ({ file: join(root, file) }))));
      const report = args[3] === "--vitest-report" ? args[4] : undefined;
      if (!report) return 0;
      const ran = [green, red].filter(file => args.includes(file));
      writeFileSync(report, JSON.stringify({ testResults: (reportFiles?.(ran) ?? ran).map(file => ({
        name: file, status: file === red ? "failed" : "passed",
        error: file === red ? `Error: boom in ${root}\n    at ${root}/x.ts:1:1` : null,
      })), runErrors, caseErrors: [], skipped: [] }));
      return ran.includes(red) ? 1 : 0;
    },
  };
  return { host, commands, envs, resultFile, sha: git("rev-parse", "HEAD"), read: () => pcResultSchema.parse(JSON.parse(readFileSync(resultFile, "utf8"))) };
}

function captured() {
  const stdout = vi.spyOn(process.stdout, "write").mockReturnValue(true);
  const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  return { stdout: () => stdout.mock.calls.join(""), stderr: () => stderr.mock.calls.join("") };
}

function realVitest(root: string, sources: Readonly<Record<string, string>>, skips: readonly Listed[] = []): PcHost["run"] {
  symlinkSync(resolve("node_modules"), join(root, "node_modules"), "junction");
  mkdirSync(join(root, "scripts/test"), { recursive: true });
  writeFileSync(join(root, "scripts/test/platform-skips.json"), JSON.stringify(skips));
  writeFileSync(join(root, "vitest.config.mjs"), `export default {
    cacheDir: ".vite-cache",
    test: { projects: [{ test: { name: "unit", globals: true } }] },
  };`);
  for (const [file, source] of Object.entries(sources)) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), source);
  }
  return async (program, args, env) => {
    if (program !== process.execPath) return 0;
    const child = spawnSync(program, args, { cwd: root, env, encoding: "utf8" });
    if (child.status === null) throw child.error ?? new Error(`Vitest stopped by ${child.signal}`);
    if (args[3] === "--vitest-report" && !existsSync(args[4])) throw new Error(`Missing Vitest report: ${child.stderr}`);
    return child.status;
  };
}

describe("full-suite run command", () => {
  it("refuses a host below the checkout's Node floor before running any command", async () => {
    const f = fixture();
    const floor = ">=999.0.0";
    writeFileSync(join(f.host.root, "package.json"), JSON.stringify({ engines: { node: floor } }));
    writeFileSync(f.resultFile, "stale receipt");
    const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);

    await expect(runPc(["--sha", f.sha], f.host)).resolves.toBe(2);
    expect(f.commands).toEqual([]);
    expect(existsSync(f.resultFile)).toBe(false);
    expect(stderr.mock.calls).toEqual([[`test:pc could not run: Node ${process.versions.node} is below ${floor}\n`]]);
  });

  it("gives every command the memory and time scale from the test settings file", async () => {
    const f = fixture();
    await expect(runPc(["--sha", f.sha], f.host)).resolves.toBe(1);
    expect(f.envs).not.toHaveLength(0);
    for (const env of f.envs) expect(env).toMatchObject(testSettings);
  });

  it.each(Object.keys(testSettings))("refuses to run before any command when the test settings file lacks %s", async key => {
    const f = fixture();
    writeFileSync(join(f.host.root, "scripts/test/test-settings.json"), JSON.stringify({ ...testSettings, [key]: undefined }));
    const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);

    await expect(runPc(["--sha", f.sha], f.host)).resolves.toBe(2);
    expect(f.commands).toEqual([]);
    expect(stderr.mock.calls).toEqual([[`test:pc could not run: Missing test setting ${key} in scripts/test/test-settings.json\n`]]);
  });

  it("writes a strict result listing each red file with its first error", async () => {
    const f = fixture();
    await expect(runPc(["--sha", f.sha], f.host)).resolves.toBe(1);
    expect(f.read()).toMatchObject({ sha: f.sha, counts: { files: 2, passed: 1, failed: 1 }, files: [
      { path: red, status: "fail", error: "Error: boom in <root>\n    at <root>/x.ts:1:1" },
      { path: green, status: "pass", error: null, fingerprint: null },
    ] });
  });

  it("reruns only the named files at the same SHA with the same result schema", async () => {
    const f = fixture();
    await expect(runPc(["--sha", f.sha, "--files", green], f.host)).resolves.toBe(0);
    expect(f.read()).toMatchObject({ sha: f.sha, counts: { files: 1, passed: 1, failed: 0 } });
    expect(f.commands.at(-1)).toContain(green);
    expect(f.commands.at(-1)).not.toContain(red);
  });

  it("accepts --sha appended after --files, as the Fleet loop appends it", async () => {
    const f = fixture();
    await expect(runPc(["--files", green, "--sha", f.sha], f.host)).resolves.toBe(0);
    expect(f.read().counts.files).toBe(1);
  });

  it("runs just the manifest paths when Fleet appends only --sha", async () => {
    const f = fixture();
    const manifest = join(dirname(f.resultFile), "confirmation.files");
    writeFileSync(manifest, JSON.stringify([green]));
    await expect(runPc(["--sha", f.sha], { ...f.host, manifestFile: manifest })).resolves.toBe(0);
    expect(f.read().files.map(file => file.path)).toEqual([green]);
    expect(f.commands.at(-1)).toContain(green);
    expect(f.commands.at(-1)).not.toContain(red);
  });

  it.each(["{", "[]", "[1]", '["tests/missing.test.ts"]'])("refuses an invalid Fleet manifest %s", async content => {
    const f = fixture();
    const manifest = join(dirname(f.resultFile), "confirmation.files");
    writeFileSync(manifest, content);
    await expect(runPc(["--sha", f.sha], { ...f.host, manifestFile: manifest })).resolves.toBe(2);
    expect(existsSync(f.resultFile)).toBe(false);
  });

  it("rejects simultaneous CLI and manifest selectors", async () => {
    const f = fixture();
    const manifest = join(dirname(f.resultFile), "confirmation.files");
    writeFileSync(manifest, JSON.stringify([red]));
    await expect(runPc(["--sha", f.sha, "--files", green], { ...f.host, manifestFile: manifest })).resolves.toBe(2);
    expect(f.commands).toEqual([]);
    expect(existsSync(f.resultFile)).toBe(false);
  });

  it.each([
    { reason: "duplicate normalized rows", files: [green, "tests/models/../models/a.test.ts"] },
    { reason: "an unselected row", files: [green, red] },
    { reason: "a missing selected row", files: [] },
  ])("refuses a report with $reason", async ({ files }) => {
    const f = fixture(() => files);
    await expect(runPc(["--sha", f.sha, "--files", green], f.host)).resolves.toBe(2);
    expect(existsSync(f.resultFile)).toBe(false);
  });

  it("refuses an empty suite before a child can report success", async () => {
    const f = fixture();
    const run: PcHost["run"] = async (program, args, env) => {
      const code = await f.host.run(program, args, env);
      const listing = args.find(arg => arg.startsWith("--json="));
      if (listing) writeFileSync(listing.slice("--json=".length), "[]");
      return code;
    };
    await expect(runPc(["--sha", f.sha], { ...f.host, run })).resolves.toBe(2);
    expect(existsSync(f.resultFile)).toBe(false);
    expect(f.commands.flat()).not.toContain("--vitest-report");
  });

  it("refuses a nonzero child exit despite a green report", async () => {
    const f = fixture();
    const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const run: PcHost["run"] = async (program, args, env) => {
      const code = await f.host.run(program, args, env);
      return args.includes("--vitest-report") ? 7 : code;
    };
    await expect(runPc(["--sha", f.sha, "--files", green], { ...f.host, run })).resolves.toBe(2);
    expect(stderr.mock.calls.join("")).toContain("Vitest exited 7 with 0 red file(s)");
    expect(existsSync(f.resultFile)).toBe(false);
  });

  it("keeps a real Vitest collection error in the failed file receipt", async () => {
    const f = fixture();
    const run = realVitest(f.host.root, { [green]: 'throw new Error("collection failed before registration");' });
    await expect(runPc(["--sha", f.sha], { ...f.host, run })).resolves.toBe(1);
    const [result] = f.read().files;
    expect(result?.status).toBe("fail");
    expect(result?.error).toContain("collection failed before registration");
  });

  it("summarizes listed platform skips from individual cases and suites without failing confirmation", async () => {
    const f = fixture();
    const titles = ["native case", "native suite > first", "native suite > second"];
    const run = realVitest(f.host.root, { [green]: `
      import { describe, it } from "vitest";
      it("ran", () => {});
      it.runIf(process.platform === "${other}")("native case", () => {});
      describe.skipIf(process.platform !== "${other}")("native suite", () => {
        for (const name of ["first", "second"]) it(name, () => {});
      });
    ` }, titles.map(title => listed(title)));
    const out = captured();
    await expect(runPc(["--sha", f.sha, "--files", green], { ...f.host, run })).resolves.toBe(0);
    expect(f.read().counts).toEqual({ files: 1, passed: 1, failed: 0 });
    expect(out.stdout()).toContain(`3 skipped (platform)\n${titles.map(title => `${green}: ${title}`).join("\n")}\n`);
  });

  it("refuses confirmation when a passing file contains a skipped callback", async () => {
    const f = fixture();
    const run = realVitest(f.host.root, { [green]: 'it("ran", () => {}); it.skip("parked", () => {});' });
    const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    await expect(runPc(["--sha", f.sha, "--files", green], { ...f.host, run })).resolves.toBe(2);
    expect(stderr.mock.calls.join("")).toContain("parked: skipped");
    expect(existsSync(f.resultFile)).toBe(false);
  });

  it("accounts for a file containing only listed platform-gated cases", async () => {
    const f = fixture();
    const run = realVitest(f.host.root, { [green]: `it.runIf(process.platform === "${other}")("native", () => {});` }, [listed("native")]);
    const out = captured();
    await expect(runPc(["--sha", f.sha], { ...f.host, run })).resolves.toBe(0);
    expect(out.stdout()).toContain(`1 skipped (platform)\n${green}: native\n`);
  });

  it("rejects a focused case even when it is the only case", async () => {
    const f = fixture();
    const run = realVitest(f.host.root, { [green]: 'it.only("focused", () => {});' });
    await expect(runPc(["--sha", f.sha], { ...f.host, run })).resolves.toBe(1);
    expect(f.read().files[0]?.error).toContain("only");
  });

  it("keeps the red row of a failing file while listing its platform skips and naming its unlisted skips", async () => {
    const f = fixture();
    const run = realVitest(f.host.root, { [green]: `
      it.runIf(process.platform === "${other}")("native", { timeout: 1000 }, () => {});
      it("fails", () => { throw new Error("first failure"); });
      it.skip("parked", () => {});
      it.todo("unfinished");
    ` }, [listed("native")]);
    const out = captured();
    await expect(runPc(["--sha", f.sha], { ...f.host, run })).resolves.toBe(1);
    expect(f.read().files).toMatchObject([{ path: green, status: "fail" }]);
    expect(f.read().files[0]?.error).toContain("first failure");
    expect(out.stdout()).toContain(`1 skipped (platform)\n${green}: native\n`);
    for (const title of ["parked", "unfinished"]) expect(out.stderr()).toContain(`${green}: ${title}: skipped`);
  });

  it("refuses every unlisted skipped or unstarted case, whatever form disables it", async () => {
    const f = fixture();
    const gate = `process.platform === "${process.platform}"`;
    const run = realVitest(f.host.root, { [green]: `
      it("ran", () => {});
      it.skipIf(${gate})("gated", () => {}); it.skip("parked", () => {});
      it.todo("unfinished");
      it.skipIf(true)("disabled", () => {});
      it.runIf(${gate})("dynamic", context => context.skip());
      describe.skipIf(${gate})("suite", () => {
        it.skip("hidden", () => {});
        it("parked option", { skip: true }, () => {});
        it("pending option", { todo: true }, () => {});
        it("missing");
      });
      it.skipIf(${gate})("direct", { skip: true }, () => {});
      it.skipIf(${gate})("no callback");
      describe.skipIf(${gate})("disabled suite", { skip: true }, () => {
        it("child", () => {});
      });
    ` }, [listed("gated")]);
    const out = captured();
    await expect(runPc(["--sha", f.sha, "--files", green], { ...f.host, run })).resolves.toBe(2);
    expect(out.stdout()).toContain(`1 skipped (platform)\n${green}: gated\n`);
    expect(out.stderr()).toContain("Vitest reported 11 run error(s)");
    for (const title of [
      "parked", "unfinished", "disabled", "dynamic", "suite > hidden", "suite > parked option",
      "suite > pending option", "suite > missing", "direct", "no callback", "disabled suite > child",
    ]) expect(out.stderr()).toContain(`${green}: ${title}: skipped`);
    expect(existsSync(f.resultFile)).toBe(false);
  });

  it("refuses unlisted cases parked through a local registrar binding inside a listed gate", async () => {
    const f = fixture();
    const run = realVitest(f.host.root, { [green]: `
      it("ran", () => {});
      describe.skipIf(process.platform === "${process.platform}")("gate", () => {
        test("gated case", () => {});
        const it = test.skip;
        const describe = suite.skip;
        it("parked case", () => {});
        describe("parked suite", () => { test("child", () => {}); });
      });
    ` }, [listed("gate > gated case")]);
    const out = captured();
    await expect(runPc(["--sha", f.sha, "--files", green], { ...f.host, run })).resolves.toBe(2);
    expect(out.stdout()).toContain(`1 skipped (platform)\n${green}: gate > gated case\n`);
    expect(out.stderr()).toContain("Vitest reported 2 run error(s)");
    expect(out.stderr()).toContain(`${green}: gate > parked case: skipped`);
    expect(out.stderr()).toContain(`${green}: gate > parked suite > child: pending`);
    expect(existsSync(f.resultFile)).toBe(false);
  });

  it("accepts a listed case Vitest leaves pending under nested gates and refuses unlisted pending cases", async () => {
    const f = fixture();
    const gate = `describe.skipIf(process.platform === "${process.platform}")`;
    const run = realVitest(f.host.root, { [green]: `
      it("ran", () => {});
      ${gate}("outer", () => { ${gate}("inner", () => { it("nested", () => {}); }); });
      ${gate}("gated", () => { describe.skip("parked", () => { it("hidden", () => {}); }); });
      describe.skip("parked outer", () => { describe.skip("parked inner", () => { it("buried", () => {}); }); });
    ` }, [listed("outer > inner > nested")]);
    const out = captured();
    await expect(runPc(["--sha", f.sha, "--files", green], { ...f.host, run })).resolves.toBe(2);
    expect(out.stdout()).toContain(`1 skipped (platform)\n${green}: outer > inner > nested\n`);
    expect(out.stderr()).toContain("Vitest reported 2 run error(s)");
    expect(out.stderr()).toContain(`${green}: gated > parked > hidden: pending`);
    expect(out.stderr()).toContain(`${green}: parked outer > parked inner > buried: pending`);
    expect(existsSync(f.resultFile)).toBe(false);
  });

  it.each([
    { placement: "a failing root afterAll", hook: 'afterAll(() => { throw new Error("teardown could not close its store"); });', first: "teardown could not close its store" },
    { placement: "only a failing nested beforeAll", hook: "", first: "setup could not open its store" },
  ])("keeps the red row with $placement while listing platform skips and naming unlisted skips", async ({ hook, first }) => {
    const f = fixture();
    const run = realVitest(f.host.root, { [green]: `
      ${hook}
      it("ran", () => {});
      it.runIf(process.platform === "${other}")("native", () => {});
      it.skip("parked", () => {});
      it.todo("unfinished");
      describe("hooked", () => {
        beforeAll(() => { throw new Error("setup could not open its store"); });
        it.runIf(process.platform === "${process.platform}")("blocked", () => {});
      });
    ` }, [listed("native")]);
    const out = captured();
    await expect(runPc(["--sha", f.sha, "--files", green], { ...f.host, run })).resolves.toBe(1);
    expect(f.read().files).toMatchObject([{ path: green, status: "fail" }]);
    expect(f.read().files[0]?.error).toContain(first);
    expect(out.stdout()).toContain(`1 skipped (platform)\n${green}: native\n`);
    for (const title of ["parked", "unfinished"]) expect(out.stderr()).toContain(`${green}: ${title}: skipped`);
    expect(out.stdout() + out.stderr()).not.toContain("hooked > blocked");
  });

  it("refuses stale list entries for a selected file and ignores entries for unselected files", async () => {
    const f = fixture();
    const run = realVitest(f.host.root, { [green]: 'it("ran", () => {}); it.skip("parked", () => {});' }, [
      listed("ran"), listed("gone"), { file: green, title: "parked", platform: process.platform }, { file: red, title: "elsewhere", platform: other },
    ]);
    const out = captured();
    await expect(runPc(["--sha", f.sha, "--files", green], { ...f.host, run })).resolves.toBe(2);
    expect(out.stderr()).toContain("Vitest reported 3 run error(s)");
    expect(out.stderr()).toContain(`${green}: ran: passed on ${process.platform}, listed for ${other}`);
    expect(out.stderr()).toContain(`${green}: gone: listed for ${other}, not collected`);
    expect(out.stderr()).toContain(`${green}: parked: skipped`);
    expect(out.stderr()).not.toContain("elsewhere");
    expect(existsSync(f.resultFile)).toBe(false);
  });

  it("confirms only the exact file and keeps the beforeEach error from #2777 7c32fb9c38", async () => {
    const f = fixture();
    const run = realVitest(f.host.root, {
      [green]: 'beforeEach(() => { throw new Error("setup stopped"); }); it("proof", () => { throw new Error("callback red"); });',
      [green + ".extra.test.ts"]: 'it("unselected", () => {});',
    });
    await expect(runPc(["--sha", f.sha, "--files", green], { ...f.host, run })).resolves.toBe(1);
    const { files } = f.read();
    expect(files).toMatchObject([{ path: green, status: "fail" }]);
    expect(files[0].error).toContain("setup stopped");
  });

  it("reports the original error from a real nested Vitest hook failure", async () => {
    const f = fixture();
    const run = realVitest(f.host.root, { [green]: `describe("outer suite", () => {
      describe("nested suite", () => {
        beforeAll(() => { throw new Error("nested hook could not open its store"); });
        it("never reaches the test body", () => {});
      });
    });` });
    await expect(runPc(["--sha", f.sha], { ...f.host, run })).resolves.toBe(1);
    const files = f.read().files;
    expect(files).toHaveLength(1);
    const [result] = files;
    expect(result).toMatchObject({ path: green, status: "fail" });
    expect(result?.error).toContain("Error: nested hook could not open its store");
    expect(result?.fingerprint).toMatch(/^[a-f0-9]{64}$/u);
  });

  it("writes the report when a test worker crashes and marks the crashed file red", async () => {
    const f = fixture();
    const run = realVitest(f.host.root, {
      [green]: `it("passes beside the crash", () => {});`,
      [red]: `it("kills its own worker", () => { process.kill(process.pid, "SIGKILL"); });`,
    });
    await expect(runPc(["--sha", f.sha], { ...f.host, run })).resolves.toBe(1);
    const result = f.read();
    expect(result.counts).toEqual({ files: 2, passed: 1, failed: 1 });
    expect(result.files).toMatchObject([
      { path: red, status: "fail" },
      { path: green, status: "pass", error: null, fingerprint: null },
    ]);
    expect(result.files[0]?.error).toContain(`Worker exited unexpectedly with signal SIGKILL`);
    expect(result.files[0]?.error).toContain(`while running test file <root>/${red}`);
  });

  it("names the unhandled errors Vitest could not tie to a file instead of writing a result", async () => {
    const f = fixture(undefined, ["Error: setup failed outside any test file"]);
    const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    await expect(runPc(["--sha", f.sha], f.host)).resolves.toBe(2);
    expect(stderr.mock.calls.join("")).toContain("Error: setup failed outside any test file");
    expect(existsSync(f.resultFile)).toBe(false);
  });

  it("refuses a HEAD that differs from --sha before running anything", async () => {
    const f = fixture();
    await expect(runPc(["--sha", "0".repeat(40)], f.host)).resolves.toBe(2);
    expect(f.commands).toEqual([]);
    expect(existsSync(join(dirname(f.host.root), "result.json"))).toBe(false);
  });

  it.each([[[]], [["--sha", "abc"]], [["--files", green]]])("reports could-not-run for arguments %j", async argv => {
    const f = fixture();
    writeFileSync(f.resultFile, "stale receipt");
    await expect(runPc(argv, f.host)).resolves.toBe(2);
    expect(f.commands).toEqual([]);
    expect(existsSync(f.resultFile)).toBe(false);
  });

  it("reports could-not-run when preparation fails", async () => {
    const f = fixture();
    await expect(runPc(["--sha", f.sha], { ...f.host, run: async () => 1 })).resolves.toBe(2);
  });
});
