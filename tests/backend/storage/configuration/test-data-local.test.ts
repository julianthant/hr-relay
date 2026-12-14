import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "vitest";
import { createTestDataInputSource, readTestDataLocalConfig, writeTestDataLocalConfig } from "../../../../src/backend/storage/configuration/test-data-local.js";

for (const fault of ["foreign-owner", "shared-read"] as const) {
  it(`refuses ${fault} private test inputs before reading their contents`, () => {
    const root = fs.mkdtempSync(join(fs.realpathSync(tmpdir()), "private-test-input-")), path = join(root, "input.json");
    fs.writeFileSync(path, JSON.stringify({ schemaVersion: 1, inputs: {}, files: {} }), { mode: 0o600 });
    let reads = 0, closes = 0;
    try {
      assert.equal(readTestDataLocalConfig(path).state, "valid");
      assert.throws(() => readTestDataLocalConfig(path, {
        open: fs.openSync,
        inspect(descriptor) {
          const metadata = fs.fstatSync(descriptor);
          if (fault === "foreign-owner") metadata.uid++;
          else metadata.mode = (metadata.mode & ~0o7777) | 0o640;
          return metadata;
        },
        read(descriptor) { reads++; return fs.readFileSync(descriptor); },
        close(descriptor) { closes++; fs.closeSync(descriptor); },
      }), /must be private to its owner/u);
      assert.equal(reads, 0);
      assert.equal(closes, 1);
      assert.equal(readTestDataLocalConfig(path).state, "valid");
    } finally { fs.rmSync(root, { recursive: true }); }
  });
}

it("keeps a single private snapshot and refuses invalid or concurrent replacements without exposing values", () => {
  const root = fs.mkdtempSync(join(fs.realpathSync(tmpdir()), "private-snapshot-")), path = join(root, "input.json");
  const write = (text: string) => fs.writeFileSync(path, text, { mode: 0o600 });
  try {
    write('{"schemaVersion":1,"inputs":{},"files":{}}');
    const prior = readTestDataLocalConfig(path), source = createTestDataInputSource(path);
    assert.equal(prior.state, "valid");
    assert.equal(source.has("emergencyContactCanaryPdf"), false);
    write('{"schemaVersion":1,"inputs":{},"inputs":{},"files":{}}');
    assert.throws(() => readTestDataLocalConfig(path), /repeats key inputs/u);
    assert.equal(source.read("emergencyContactCanaryPdf"), undefined);
    write('{"schemaVersion":1,"inputs":{},"files":{},"unexpected":"private-marker"}');
    assert.throws(() => readTestDataLocalConfig(path), error => error instanceof Error
      && error.message.endsWith("invalid at unexpected") && !error.message.includes("private-marker"));
    fs.unlinkSync(path);
    assert.throws(() => writeTestDataLocalConfig(path, prior.config, prior), /changed before it could be replaced/u);
    assert.deepEqual(fs.readdirSync(root), []);
  } finally { fs.rmSync(root, { recursive: true }); }
});
