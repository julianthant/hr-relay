import assert from "node:assert/strict";
import childProcess from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { it, vi } from "vitest";
import { startupImageDigest } from "../../../../src/backend/storage/sqlite/authority-inspection.js";
import { createReadonlyAuthoritySnapshot, createRestoreFenceIndex, readonlyAuthorityImage, withReadonlyAuthoritySnapshot, withReusableReadonlyAuthoritySnapshots } from "../../../../src/backend/storage/sqlite/readonly-authority-snapshot.js";

it("reads restore fence rows in JavaScript UTF-16 order across the BMP and supplementary planes", () => {
  const index = createRestoreFenceIndex();
  try {
    index.append(1, "bmp", "\uE000");
    index.append(1, "ascii", "A");
    index.append(1, "supplementary", "\u{10000}");
    index.seal();
    assert.deepEqual([...index.orderedRows(1)], [
      { key: "ascii", canonical: "A" },
      { key: "supplementary", canonical: "\u{10000}" },
      { key: "bmp", canonical: "\uE000" },
    ]);
  } finally { index.dispose(); }
});

for (const fault of ["writable", "hardlink", "foreign-owner"] as const) {
  it(`refuses a ${fault} snapshot source before starting its observer`, () => {
    const root = fs.mkdtempSync(join(fs.realpathSync(tmpdir()), "private-snapshot-")), path = join(root, "source.db");
    fs.writeFileSync(path, "retained source bytes", { mode: 0o600 });
    let launches = 0;
    try {
      if (fault === "writable") fs.chmodSync(path, 0o660);
      if (fault === "hardlink") fs.linkSync(path, join(root, "alias"));
      if (fault === "foreign-owner") {
        const lstat = fs.lstatSync;
        vi.spyOn(fs, "lstatSync").mockImplementation((target, options) => {
          const metadata = lstat(target, options);
          if (metadata !== undefined && target === path) metadata.uid++;
          return metadata;
        });
      }
      vi.spyOn(childProcess, "spawnSync").mockImplementation(() => { launches++; throw new Error("unexpected observer launch"); });
      syncBuiltinESMExports();
      assert.throws(() => createReadonlyAuthoritySnapshot(path), /authority-readonly-source-unsafe/u);
      assert.equal(launches, 0);
      assert.equal(fs.readFileSync(path, "utf8"), "retained source bytes");
    } finally { vi.restoreAllMocks(); syncBuiltinESMExports(); fs.rmSync(root, { recursive: true }); }
  });
}

it("shares an unchanged stopped copy, rechecks replaced sources and closes each copy after its last reader", async () => {
  const root = fs.mkdtempSync(join(fs.realpathSync(tmpdir()), "private-snapshot-reuse-"));
  const path = join(root, "source.db");
  fs.writeFileSync(path, "original", { mode: 0o600 });
  try {
    const freshPath = await withReusableReadonlyAuthoritySnapshots(async () => {
      const first = createReadonlyAuthoritySnapshot(path);
      const peer = await withReusableReadonlyAuthoritySnapshots(async () => createReadonlyAuthoritySnapshot(path));
      try {
        assert.equal(first.path, peer.path);
        peer.dispose();
        assert.throws(peer.assertUnchanged, /snapshot-closed/u);
        assert.equal(fs.readFileSync(first.path, "utf8"), "original");

        const replacement = join(root, "replacement");
        fs.writeFileSync(replacement, "changed", { mode: 0o600 });
        fs.renameSync(replacement, path);
        assert.throws(first.assertUnchanged, /source-changed/u);
        const fresh = createReadonlyAuthoritySnapshot(path);
        try {
          assert.notEqual(fresh.path, first.path);
          assert.equal(fs.readFileSync(fresh.path, "utf8"), "changed");
          assert.equal(fs.existsSync(first.path), true);
          first.dispose();
          assert.equal(fs.existsSync(first.path), false);
          return fresh.path;
        } finally { fresh.dispose(); }
      } finally { peer.dispose(); first.dispose(); }
    });
    assert.equal(fs.existsSync(freshPath), false);
  } finally { fs.rmSync(root, { recursive: true }); }
});

it("shares the startup digest only between readers of the same private copy", async () => {
  const root = fs.mkdtempSync(join(fs.realpathSync(tmpdir()), "private-snapshot-digest-"));
  const path = join(root, "source.db");
  const write = (sql: string) => {
    const database = new DatabaseSync(path);
    try { database.exec(sql); } finally { database.close(); }
  };
  try {
    write("CREATE TABLE sample(value); INSERT INTO sample VALUES(1)");
    fs.chmodSync(path, 0o600);
    const serialize = vi.spyOn(DatabaseSync.prototype, "serialize");
    try {
      await withReusableReadonlyAuthoritySnapshots(async () => {
        const first = withReadonlyAuthoritySnapshot(path, startupImageDigest);
        assert.equal(first.state, "observed");
        assert.deepEqual(withReadonlyAuthoritySnapshot(path, startupImageDigest), first);
        assert.equal(serialize.mock.calls.length, 1);
        write("UPDATE sample SET value=2");
        const changed = withReadonlyAuthoritySnapshot(path, startupImageDigest);
        assert.equal(changed.state, "observed");
        assert.notDeepEqual(changed, first);
        assert.equal(serialize.mock.calls.length, 2);
      });
    } finally { serialize.mockRestore(); }
  } finally { fs.rmSync(root, { recursive: true }); }
});

it("publishes only the replacement when an older snapshot finishes last", async () => {
  const root = fs.mkdtempSync(join(fs.realpathSync(tmpdir()), "snapshot-order-"));
  const path = join(root, "source.db");
  const replace = (value: number) => {
    const next = join(root, "next.db");
    const db = new DatabaseSync(next);
    try { db.exec(`PRAGMA user_version = ${value}`); } finally { db.close(); }
    fs.chmodSync(next, 0o600);
    fs.renameSync(next, path);
  };
  const observe = (db: DatabaseSync) => {
    const image = readonlyAuthorityImage(db);
    assert.ok(image);
    return { key: image.marker, value: db.prepare("PRAGMA user_version").get()?.user_version };
  };
  try {
    replace(1);
    const currentPath = await withReusableReadonlyAuthoritySnapshots(async () => {
      const old = createReadonlyAuthoritySnapshot(path);
      const published: ReturnType<typeof observe>[] = [];
      try {
        const original = withReadonlyAuthoritySnapshot(path, observe);
        assert.equal(original.value, 1);
        assert.throws(() => published.push(withReadonlyAuthoritySnapshot(path, db => {
          const pending = observe(db);
          assert.deepEqual(pending, original);
          replace(2);
          published.push(withReadonlyAuthoritySnapshot(path, observe));
          return pending;
        })), /authority-readonly-source-changed/u);
        assert.equal(published.length, 1);
        assert.equal(published[0].value, 2);
        assert.notEqual(published[0].key, original.key);
        assert.throws(old.assertUnchanged, /source-changed/u);
        assert.equal(fs.existsSync(old.path), true);
        old.dispose();
        assert.equal(fs.existsSync(old.path), false);
        const current = createReadonlyAuthoritySnapshot(path);
        try {
          assert.deepEqual(withReadonlyAuthoritySnapshot(path, observe), published[0]);
          return current.path;
        } finally { current.dispose(); }
      } finally { old.dispose(); }
    });
    assert.equal(fs.existsSync(currentPath), false);
  } finally { fs.rmSync(root, { recursive: true }); }
});
