import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it, vi } from "vitest";
import { testProcessImport } from "../../support/compiled-process.js";
import { rebuildRuntimeIsolation } from "../../../src/backend/app/config/runtime-isolation.js";
import { DISPOSABLE_PROFILE_CLONE_MARKER } from "../../../src/backend/storage/configuration/duo-signing.js";
import { assertCopyInsideTmp, closeThenDelete, copyDisposableProfile, copyWorkspace, occupiedReservedPorts, rebindControlWorkspace, rehearsalControlFiles } from "../../../scripts/verify/prelogin-rehearsal.js";

vi.mock("node:fs", async importOriginal => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return { ...fs, cpSync: vi.fn(fs.cpSync) };
});

const repositoryRoot = fileURLToPath(new URL("../../..", import.meta.url));

describe("prelogin rehearsal guards", () => {
  it("refuses an occupied reserved port and accepts them when all three are free", async () => {
    const busy = rebuildRuntimeIsolation.frontendPort;
    const seen: number[] = [];
    assert.deepEqual(await occupiedReservedPorts(async port => { seen.push(port); return port !== busy; }), [busy]);
    assert.deepEqual(seen, [rebuildRuntimeIsolation.backendPort, rebuildRuntimeIsolation.lockPort, rebuildRuntimeIsolation.frontendPort]);
    assert.deepEqual(await occupiedReservedPorts(async () => true), []);
  });

  it("rebinds workspace in the three control files and keeps the other fields", () => {
    const root = mkdtempSync(join(realpathSync(tmpdir()), "rebind-"));
    try {
      const next = join(root, "copy");
      for (const relative of rehearsalControlFiles) {
        const path = join(root, relative);
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, `${JSON.stringify({ schemaVersion: 1, installationId: "keep", workspace: "/old", role: "state" })}\n`, { mode: 0o600 });
      }
      rebindControlWorkspace(root, next);
      for (const relative of rehearsalControlFiles) {
        assert.deepEqual(JSON.parse(readFileSync(join(root, relative), "utf8")), {
          schemaVersion: 1, installationId: "keep", workspace: next, role: "state",
        });
      }
      const link = join(root, rehearsalControlFiles[0]);
      rmSync(link);
      symlinkSync(join(root, rehearsalControlFiles[1]), link);
      assert.throws(() => rebindControlWorkspace(root, next), /prelogin-control-symlink/u);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("refuses a control directory that a copied symlink points back at the source", () => {
    const root = mkdtempSync(join(realpathSync(tmpdir()), "rebind-link-"));
    try {
      const source = join(root, "source"), copy = join(root, "copy");
      const sourceFile = join(source, rehearsalControlFiles[0]);
      mkdirSync(dirname(sourceFile), { recursive: true });
      writeFileSync(sourceFile, `${JSON.stringify({ workspace: "/source" })}\n`);
      const before = readFileSync(sourceFile);
      mkdirSync(dirname(dirname(join(copy, rehearsalControlFiles[0]))), { recursive: true });
      symlinkSync(dirname(sourceFile), dirname(join(copy, rehearsalControlFiles[0])));
      assert.throws(() => rebindControlWorkspace(copy, copy), /prelogin-control-outside-copy/u);
      assert.deepEqual(readFileSync(sourceFile), before);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("fails a copy with a closed token and prints none of cp's diagnostics", () => {
    const root = mkdtempSync(join(realpathSync(tmpdir()), "copy-fail-"));
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    try {
      assert.throws(() => { copyWorkspace(join(root, "private-sentinel-missing"), join(root, "copy")); }, /^Error: prelogin-copy-failed$/u);
      assert.doesNotMatch(JSON.stringify([...stderr.mock.calls, ...stdout.mock.calls]), /private-sentinel/u);
    } finally {
      stderr.mockRestore(); stdout.mockRestore();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("marks both copy modes, preserving the tracker data needed for dashboard admission", () => {
    const root = mkdtempSync(join(realpathSync(tmpdir()), "copy-marker-"));
    try {
      const source = join(root, "source"), bench = join(root, "bench"), rehearsal = join(root, "rehearsal");
      const authorityFiles = ["credential-keys", "duo-credentials"].map(name => join(rebuildRuntimeIsolation.stateRoot, "machine", name, "fixture.json"));
      for (const path of authorityFiles) {
        mkdirSync(dirname(join(source, path)), { recursive: true });
        writeFileSync(join(source, path), "fixture authority");
      }
      writeFileSync(join(source, "workspace-file"), "rehearsal data");
      mkdirSync(bench);
      copyDisposableProfile(source, bench, "tracker");
      copyWorkspace(source, rehearsal);
      for (const copy of [bench, rehearsal]) {
        assert.ok(existsSync(join(copy, DISPOSABLE_PROFILE_CLONE_MARKER)));
        for (const path of authorityFiles) assert.equal(readFileSync(join(copy, path), "utf8"), "fixture authority");
      }
      assert.equal(existsSync(join(source, DISPOSABLE_PROFILE_CLONE_MARKER)), false);
      assert.equal(existsSync(join(bench, "workspace-file")), false);
      assert.equal(readFileSync(join(rehearsal, "workspace-file"), "utf8"), "rehearsal data");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("fences the destination before an interrupted credential copy in both modes", () => {
    const root = mkdtempSync(join(realpathSync(tmpdir()), "copy-interrupted-"));
    try {
      const source = join(root, "source");
      const credential = join(rebuildRuntimeIsolation.stateRoot, "machine", "duo-credentials", "fixture.json");
      mkdirSync(dirname(join(source, credential)), { recursive: true });
      writeFileSync(join(source, credential), "fixture authority");
      for (const scope of ["tracker", "workspace"] as const) {
        const target = join(root, scope);
        mkdirSync(target);
        const marker = join(target, DISPOSABLE_PROFILE_CLONE_MARKER);
        vi.mocked(cpSync).mockImplementationOnce(() => {
          assert.ok(existsSync(marker));
          assert.equal(existsSync(join(target, credential)), false);
          mkdirSync(dirname(join(target, credential)), { recursive: true });
          writeFileSync(join(target, credential), readFileSync(join(source, credential)));
          throw new Error("copy interrupted");
        });
        assert.throws(() => copyDisposableProfile(source, target, scope), /^Error: copy interrupted$/u);
        assert.equal(readFileSync(join(target, credential), "utf8"), "fixture authority");
        assert.ok(existsSync(marker));
      }
    } finally {
      vi.mocked(cpSync).mockReset();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps the copy when its storage owners did not close", async () => {
    const lines: string[] = [];
    const remove = vi.fn();
    const ok = await closeThenDelete(() => { throw new Error("authority-source-closure-unproved: detail"); }, () => Promise.resolve(), remove, line => { lines.push(line); });
    assert.equal(ok, false);
    assert.equal(remove.mock.calls.length, 0);
    assert.deepEqual(lines, ["FAIL authority-source-closure-unproved", "KEPT copy closure-unproved"]);
    assert.equal(await closeThenDelete(() => undefined, () => Promise.resolve(), remove, line => { lines.push(line); }), true);
    assert.equal(remove.mock.calls.length, 1);
  });

  it("exits the CLI with a failed result while unproved closure keeps the lifetime listener open", () => {
    const root = mkdtempSync(join(realpathSync(tmpdir()), "prelogin-exit-"));
    try {
      const source = join(root, "source");
      for (const relative of rehearsalControlFiles) {
        const path = join(source, relative);
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, JSON.stringify({ workspace: source }));
      }
      const preload = join(root, "closure.mjs");
      writeFileSync(preload, `
        import { Server } from "node:net";
        import { RuntimeLifetimeLock } from "${new URL("../../../src/backend/storage/admission/lifetime-lock.ts", import.meta.url).href}";
        import { AuthoritySourceClosureUnprovedError } from "${new URL("../../../src/backend/storage/source-closure.ts", import.meta.url).href}";
        const listen = Server.prototype.listen;
        Server.prototype.listen = function (port, ...args) {
          return listen.call(this, typeof port === "number" ? 0 : port, ...args);
        };
        const close = RuntimeLifetimeLock.prototype.close;
        RuntimeLifetimeLock.prototype.close = function () {
          this.retainSourceClosure(new AuthoritySourceClosureUnprovedError([]));
          return close.call(this);
        };
      `);
      const entry = join(repositoryRoot, "scripts", "verify", "prelogin-rehearsal.ts");
      const result = spawnSync(process.execPath, ["--import", testProcessImport(), "--import", preload, entry, "--workspace", source], {
        encoding: "utf8", env: { ...process.env, TMPDIR: root, TEMP: root, TMP: root }, timeout: 15_000, killSignal: "SIGKILL",
      });
      assert.ifError(result.error);
      assert.equal(result.status, 1);
      assert.match(result.stdout, /FAIL authority-source-closure-unproved\nKEPT copy closure-unproved/u);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("accepts a copy under the temp root and refuses any other path", () => {
    const root = realpathSync(tmpdir());
    const copy = mkdtempSync(join(root, "prelogin-guard-"));
    try { assertCopyInsideTmp(copy, root); }
    finally { rmSync(copy, { recursive: true, force: true }); }
    assert.throws(() => assertCopyInsideTmp(repositoryRoot, root), /prelogin-copy-outside-tmp/u);
    assert.throws(() => assertCopyInsideTmp(root, root), /prelogin-copy-outside-tmp/u);
  });
});
