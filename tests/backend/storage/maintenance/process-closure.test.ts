import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it, vi } from "vitest";
import { profileProcessQuery, proveProfileRootsUnused, windowsCommandState } from "../../../../src/backend/storage/maintenance/process-closure.js";

afterEach(() => vi.restoreAllMocks());
const result = (stdout: string, status = 0, stderr = "") => ({ pid: 0, output: [], stdout, stderr, status, signal: null });

it("reports only fixed Windows query failures without changing command or mapping decisions", () => {
  const query = vi.spyOn(profileProcessQuery, "spawnSync");
  const signal = "SIGTERM" as const;
  const failure = { ...result("private output", 50, "private warning"), signal };
  for (const [answer, expected] of [
    [{ ...failure, error: Object.assign(new Error("private"), { code: "ETIMEDOUT" }) }, "timeout"],
    [{ ...failure, error: Object.assign(new Error("ETIMEDOUT"), { code: "private" }) }, "spawn"],
    [failure, "signal"], [result("", 50, "private"), "stderr"], [result("private"), "malformed"],
    [result("clear|42:123:3:C:\\private\\sample.exe"), "malformed"], [result("clear|42:123:3:sample.exe --private"), "malformed"],
    [result("clear|42:123:3"), "malformed"], [result("clear|42:123:8:sample.exe\nprivate"), "malformed"],
    [result("private", 27), "malformed"], [result("private", 45), "malformed"],
    [result("", 39), "malformed"], [result("", 40), "malformed"], [result("", 54), "malformed"], [result("", 55), "55"],
    [{ ...result("clear"), status: null }, "malformed"], [result("", 1), "1"], [result("", 38), "38"],
    [result("", 41), "41"], [result("", 44), "44"], [result("", 50), "50"], [result("", 53), "53"],
    [result("", 60), "60"], [result("", 61), "61"], [result("", 62), "62"], [result("", 63), "63"],
    [result("", 64), "64"], [result("", 65), "65"], [result("", 66), "66"], [result("", 67), "67"],
    [result("", 68), "68"], [result("", 69), "69"], [result("", 70), "70"], [result("", 71), "71"],
    [result("", 72), "72"], [result("", 73), "73"], [result("", 74), "74"], [result("", 75), "75"],
    [result("", 76), "malformed"], [result("", 56), "malformed"], [result("retry:57"), "malformed"],
  ] as const) {
    const calls = query.mock.calls.length;
    query.mockReturnValueOnce(answer);
    const outcomes: string[] = [];
    assert.equal(windowsCommandState("private", "private", outcome => outcomes.push(outcome)), "unproved");
    assert.deepEqual(outcomes, [expected]);
    assert.equal(query.mock.calls.length, calls + 1);
  }
  for (const [answer, expected] of [[result("", 27), "command"], [result("", 45), "mapped"], [result("retry:56"), "retry"], [result("retry:60"), "retry"], [result("retry:62"), "retry"], [result("clear"), { protected: "clear" }]] as const) {
    query.mockReturnValueOnce(answer);
    assert.deepEqual(windowsCommandState("private", "private", () => assert.fail()), expected);
  }
});

it("refuses process closure off macOS without querying the OS", () => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform");
  assert.ok(platform);
  const query = vi.spyOn(profileProcessQuery, "spawnSync");
  try {
    Object.defineProperty(process, "platform", { value: "win32" });
    assert.throws(() => proveProfileRootsUnused([]), /profile-process-closure-unproved/u);
    assert.equal(query.mock.calls.length, 0);
  } finally {
    Object.defineProperty(process, "platform", platform);
    query.mockRestore();
  }
});

function asDarwin(run: () => void) {
  const platform = Object.getOwnPropertyDescriptor(process, "platform");
  assert.ok(platform);
  try {
    Object.defineProperty(process, "platform", { value: "darwin" });
    run();
  } finally { Object.defineProperty(process, "platform", platform); }
}

it("never treats a failed, signalled, partial or empty OS query as absence", () => {
  asDarwin(() => {
    for (const output of [result(""), result(" 123 synthetic-worker\n", 1), result(" 123 synthetic-worker\n", 0, "partial"), result("malformed\n"),
      { ...result(" 123 synthetic-worker\n"), error: new Error("spawnSync /bin/ps ETIMEDOUT") }, { ...result(" 123 synthetic-worker\n"), status: null, signal: "SIGTERM" as const }]) {
      const query = vi.spyOn(profileProcessQuery, "spawnSync").mockReturnValue(output);
      assert.throws(() => proveProfileRootsUnused([]), /profile-process-closure-unproved/u);
      assert.equal(query.mock.calls.length, 1);
      query.mockRestore();
    }
  });
});

it("accepts an empty descriptor read only from a per-process re-read that exits 1 without stderr", () => {
  asDarwin(() => {
    const census = vi.spyOn(profileProcessQuery, "spawnSync");
    census.mockReturnValueOnce(result(" 124 synthetic-churn\n")).mockReturnValueOnce(result("", 1));
    assert.throws(() => proveProfileRootsUnused([]), /profile-process-closure-unproved/u);
    assert.equal(census.mock.calls.length, 2);
    census.mockRestore();
    const reread = vi.spyOn(profileProcessQuery, "spawnSync");
    reread.mockReturnValueOnce(result(" 124 synthetic-churn\n")).mockReturnValueOnce(result("p124\nf99\nnvnode: FD unavailable\n"))
      .mockReturnValueOnce(result("", 1));
    proveProfileRootsUnused([]);
    assert.deepEqual(reread.mock.calls.map(call => call[1]), [["-axo", "pid=,command=", "-ww"], ["-nP", "-F", "pftn"], ["-nP", "-F", "pftn", "-p", "124"]]);
  });
});

it("re-reads only the processes each census leaves unresolved until all resolve outside the roots", () => {
  asDarwin(() => {
    const query = vi.spyOn(profileProcessQuery, "spawnSync");
    query.mockReturnValueOnce(result(" 123 synthetic-worker\n 124 synthetic-churn\n 125 synthetic-late\n"))
      .mockReturnValueOnce(result("p123\nf1\ntREG\nn/synthetic-other\np124\nf99\nnvnode: FD unavailable\np125\nf98\nnvnode: FD unavailable\n"))
      .mockReturnValueOnce(result("p124\nf1\ntREG\nn/synthetic-churn\np125\nf98\nnvnode: FD unavailable\n"))
      .mockReturnValueOnce(result("p125\nf1\ntREG\nn/synthetic-late\n"));
    proveProfileRootsUnused([]);
    assert.deepEqual(query.mock.calls.slice(1).map(call => call[1]),
      [["-nP", "-F", "pftn"], ["-nP", "-F", "pftn", "-p", "124,125"], ["-nP", "-F", "pftn", "-p", "125"]]);
  });
});

describe.skipIf(process.platform !== "darwin")("complete process and descriptor closure observations", () => {
  it("accepts complete process/cwd framing without opening any profile", () => {
    const query = vi.spyOn(profileProcessQuery, "spawnSync");
    query.mockReturnValueOnce(result(" 123 synthetic-worker\n")).mockReturnValueOnce(result("p123\nfcwd\ntDIR\nn/synthetic-other\n"));
    proveProfileRootsUnused([]);
    assert.equal(query.mock.calls.length, 2);
  });
  it("refuses incomplete or failed OS observations", () => {
    for (const output of [result(""), result(" 123 synthetic-worker\n", 1), result(" 123 synthetic-worker\n", 0, "partial"), result("malformed\n")]) {
      const query = vi.spyOn(profileProcessQuery, "spawnSync").mockReturnValue(output);
      assert.throws(() => proveProfileRootsUnused([]), /closure-unproved/u); query.mockRestore();
    }
    for (const stdout of ["", "p123\n", "p123\nfcwd\ntDIR\n", "p123\nfcwd\ntDIR\nn/other", "n/other\n", "p123\nfcwd\ntDIR\nn/other\ntrailing\n"]) {
      const query = vi.spyOn(profileProcessQuery, "spawnSync");
      query.mockReturnValueOnce(result(" 123 synthetic-worker\n")).mockReturnValueOnce(result(stdout));
      assert.throws(() => proveProfileRootsUnused([]), /closure-unproved/u); query.mockRestore();
    }
  });

  it("accepts nonempty descriptor names with and without a type in each file set", () => {
    const root = mkdtempSync(join(realpathSync(tmpdir()), "relay-process-closure-"));
    try {
      const query = vi.spyOn(profileProcessQuery, "spawnSync");
      query.mockReturnValueOnce(result(" 123 synthetic-worker\n"))
        .mockReturnValueOnce(result("p123\nf1\ntREG\nn/synthetic-other\nf2\nn/synthetic-second\nf3\ntDIR\nn/synthetic-third\np124\nf4\nn/synthetic-fourth\n"));
      proveProfileRootsUnused([root]);
      assert.equal(query.mock.calls.length, 2);
    } finally { rmSync(root, { recursive: true }); }
  });

  for (const typed of [false, true]) it(`refuses a ${typed ? "typed" : "type-absent"} descriptor under the supplied root`, () => {
    const root = mkdtempSync(join(realpathSync(tmpdir()), "relay-process-closure-"));
    try {
      const query = vi.spyOn(profileProcessQuery, "spawnSync");
      query.mockReturnValueOnce(result(" 123 synthetic-worker\n"))
        .mockReturnValueOnce(result(`p123\nf1\ntREG\nn/synthetic-other\nf2\n${typed ? "tREG\n" : ""}n${join(root, "state.db")}\n`));
      assert.throws(() => proveProfileRootsUnused([root]), /closure-unproved/u);
      assert.equal(query.mock.calls.length, 2);
    } finally { rmSync(root, { recursive: true }); }
  });

  it("does not inherit an empty-name type allowance from a preceding descriptor", () => {
    for (const type of ["NPOLICY", "NEXUS", "PIPE"]) {
      const accepted = vi.spyOn(profileProcessQuery, "spawnSync");
      accepted.mockReturnValueOnce(result(" 123 synthetic-worker\n"))
        .mockReturnValueOnce(result(`p123\nf1\nt${type}\nn\n`));
      proveProfileRootsUnused([]);
      assert.equal(accepted.mock.calls.length, 2); accepted.mockRestore();
      const refused = vi.spyOn(profileProcessQuery, "spawnSync");
      refused.mockReturnValueOnce(result(" 123 synthetic-worker\n"))
        .mockReturnValueOnce(result(`p123\nf1\nt${type}\nn\nf2\nn\n`));
      assert.throws(() => proveProfileRootsUnused([]), /closure-unproved/u);
      assert.equal(refused.mock.calls.length, 2); refused.mockRestore();
    }
  });

  it("refuses empty, missing, malformed or unframed untyped descriptor names", () => {
    for (const stdout of ["p123\nf1\nn\n", "p123\nf1\n", "p123\nf1\nn/other", "p123\nf1\nxunknown\nn/other\n",
      "p123\nf1\nn/other\ntREG\n", "p123\nf1\ntREG\ntDIR\nn/other\n"]) {
      const query = vi.spyOn(profileProcessQuery, "spawnSync");
      query.mockReturnValueOnce(result(" 123 synthetic-worker\n")).mockReturnValueOnce(result(stdout));
      assert.throws(() => proveProfileRootsUnused([]), /closure-unproved/u);
      assert.equal(query.mock.calls.length, 2); query.mockRestore();
    }
  });

  for (const type of ["", "VREG", "VDIR", "VLNK", "VCHR", "VBLK", "DIR", "REG", "CHR", "BLK", "LINK", "FIFO", "GDIR", "GREG"]) {
    it(`requires normalized absolute filesystem names with ${type || "no type"}`, () => {
      const empty = vi.spyOn(profileProcessQuery, "spawnSync");
      empty.mockReturnValueOnce(result(" 123 synthetic-worker\n")).mockReturnValueOnce(result(`p123\nf99\n${type ? `t${type}\n` : ""}n\n`));
      assert.throws(() => proveProfileRootsUnused([]), /profile-process-closure-unproved/u);
      assert.equal(empty.mock.calls.length, 2); empty.mockRestore();
      for (const target of ["vnode: FD unavailable", "relative/target", "/synthetic/../other", "/synthetic//other", "/synthetic\0other"]) {
        const query = vi.spyOn(profileProcessQuery, "spawnSync");
        query.mockReturnValueOnce(result(" 123 synthetic-worker\n"))
          .mockReturnValue(result(`p123\nf99\n${type ? `t${type}\n` : ""}n${target}\n`));
        assert.throws(() => proveProfileRootsUnused([]), /profile-process-closure-unproved/u);
        assert.equal(query.mock.calls.length, 6); query.mockRestore();
      }
      const query = vi.spyOn(profileProcessQuery, "spawnSync");
      query.mockReturnValueOnce(result(" 123 synthetic-worker\n"))
        .mockReturnValueOnce(result(`p123\nf99\n${type ? `t${type}\n` : ""}n/synthetic-other\n`));
      proveProfileRootsUnused([]);
      assert.equal(query.mock.calls.length, 2);
    });
  }

  for (const type of ["IPv4", "IPv6", "unix", "PIPE", "KQUEUE", "NPOLICY", "NEXUS", "systm"]) {
    it(`preserves non-path ${type} descriptor handling`, () => {
      const query = vi.spyOn(profileProcessQuery, "spawnSync");
      query.mockReturnValueOnce(result(" 123 synthetic-worker\n"))
        .mockReturnValueOnce(result(`p123\nf1\nt${type}\nn${type === "IPv4" ? "127.0.0.1:1234" : "synthetic endpoint"}\n`));
      proveProfileRootsUnused([]);
      assert.equal(query.mock.calls.length, 2);
    });
  }

  it("validates path names even for other descriptor types", () => {
    for (const target of ["/synthetic/../other", "/synthetic//other", "/synthetic\0other"]) {
      const query = vi.spyOn(profileProcessQuery, "spawnSync");
      query.mockReturnValueOnce(result(" 123 synthetic-worker\n"))
        .mockReturnValue(result(`p123\nf1\ntunix\nn${target}\n`));
      assert.throws(() => proveProfileRootsUnused([]), /profile-process-closure-unproved/u);
      assert.equal(query.mock.calls.length, 6); query.mockRestore();
    }
  });

  it("accepts the next fully resolved census after a descriptor closes mid-census", () => {
    const query = vi.spyOn(profileProcessQuery, "spawnSync");
    query.mockReturnValueOnce(result(" 123 synthetic-worker\n"))
      .mockReturnValueOnce(result("p123\nf1\ntREG\nn/synthetic-other\nf99\nnvnode: FD unavailable\n"))
      .mockReturnValueOnce(result("p123\nf1\ntREG\nn/synthetic-other\n"));
    proveProfileRootsUnused([]);
    assert.equal(query.mock.calls.length, 3);
  });

  it("refuses a re-read that fails, is empty on success, is truncated, matches a root or stays unavailable", () => {
    for (const reread of [result("", 0), result("", 2), result("", 1, "lsof: failure"), result("p124\nf1\ntREG\nn/synthetic-churn\n", 0, "partial"),
      result("p124\nf1\ntREG\nn/synthetic-churn", 1)]) {
      const query = vi.spyOn(profileProcessQuery, "spawnSync");
      query.mockReturnValueOnce(result(" 124 synthetic-churn\n"))
        .mockReturnValueOnce(result("p124\nf99\nnvnode: FD unavailable\n")).mockReturnValueOnce(reread);
      assert.throws(() => proveProfileRootsUnused([]), /closure-unproved/u);
      assert.equal(query.mock.calls.length, 3); query.mockRestore();
    }
    const root = mkdtempSync(join(realpathSync(tmpdir()), "relay-process-closure-"));
    try {
      const matched = vi.spyOn(profileProcessQuery, "spawnSync");
      matched.mockReturnValueOnce(result(" 124 synthetic-churn\n"))
        .mockReturnValueOnce(result("p124\nf99\nnvnode: FD unavailable\n")).mockReturnValueOnce(result(`p124\nf2\ntREG\nn${join(root, "state.db")}\n`, 1));
      assert.throws(() => proveProfileRootsUnused([root]), /closure-unproved/u);
      matched.mockRestore();
    } finally { rmSync(root, { recursive: true }); }
    const query = vi.spyOn(profileProcessQuery, "spawnSync");
    query.mockReturnValueOnce(result(" 124 synthetic-churn\n"))
      .mockReturnValue(result("p124\nf99\nnvnode: FD unavailable\n"));
    assert.throws(() => proveProfileRootsUnused([]), /closure-unproved/u);
    assert.equal(query.mock.calls.length, 6);
    assert.deepEqual(query.mock.calls[5]?.[1], ["-nP", "-F", "pftn", "-p", "124"]);
  });

  it("refuses a root match in a later census even after an unresolved one", () => {
    const root = mkdtempSync(join(realpathSync(tmpdir()), "relay-process-closure-"));
    try {
      const query = vi.spyOn(profileProcessQuery, "spawnSync");
      query.mockReturnValueOnce(result(" 123 synthetic-worker\n"))
        .mockReturnValueOnce(result("p123\nf99\nnvnode: FD unavailable\n"))
        .mockReturnValueOnce(result(`p123\nf2\ntREG\nn${join(root, "state.db")}\n`));
      assert.throws(() => proveProfileRootsUnused([root]), /closure-unproved/u);
      assert.equal(query.mock.calls.length, 3);
    } finally { rmSync(root, { recursive: true }); }
  });
});
