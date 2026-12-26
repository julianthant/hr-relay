import assert from "node:assert/strict";
import { cpSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join, parse } from "node:path";
import { describe, it, vi } from "vitest";
import { resolveConfigWithProvenance } from "../../../../src/backend/app/config/resolve.js";
import { OrdinaryPathValidationError, validateOrdinaryPathChanges } from "../../../../src/backend/runs/commands/ordinary-path-validator.js";
import { packagedFastDuoDigests, stageFastDuoExtension } from "../../../../src/backend/runtime/browser/fast-duo-extension.js";
import { hostConfigFacts } from "../../../../src/models/config/host-display.js";
import { systemClock } from "../../../../src/rules/time/clock.js";
import { captureNode } from "../../../support/helpers/owned-child.js";
import { createWindowsPrivateFixture, setWindowsFixtureAcl } from "../../../support/helpers/windows-private-path-fixture.js";

function select(duoExtensionDir: string) {
  const current = resolveConfigWithProvenance({}, hostConfigFacts({}), systemClock).config;
  validateOrdinaryPathChanges(current, { ...current, paths: { ...current.paths, duoExtensionDir } });
}

describe.skipIf(process.platform !== "win32")("Windows extension custody", () => {
  it("accepts an owned directory and refuses a malformed manifest, broad access and a drive root", () => {
    const fixture = createWindowsPrivateFixture();
    try {
      const manifest = join(fixture.root, "workflow-manifest.json");
      writeFileSync(manifest, "{}");
      assert.throws(() => select(fixture.root), /unpacked-manifest-required/u);
      writeFileSync(manifest, JSON.stringify({ manifest_version: 3, name: "Synthetic" }));
      select(fixture.root);
      assert.throws(() => select(parse(fixture.root).root), /canonical-absolute-path-required/u);
      setWindowsFixtureAcl(fixture.root, true);
      assert.throws(() => select(fixture.root), /owned-nonwritable-directory-required/u);
    } finally {
      fixture.close();
    }
  });

  it("refuses a different owner SID even with a protected access list", async () => {
    const fixture = createWindowsPrivateFixture();
    try {
      const folder = join(fixture.root, "extension");
      mkdirSync(folder);
      writeFileSync(join(folder, "workflow-manifest.json"), JSON.stringify({ manifest_version: 3, name: "Synthetic" }));
      select(folder);
      await captureNode([folder, "/setowner", "*S-1-5-32-544"], {
        executable: "C:\\Windows\\System32\\icacls.exe", env: process.env, timeoutMs: 5_000,
      });
      assert.throws(() => select(folder), /owned-nonwritable-directory-required/u);
    } finally {
      fixture.close();
    }
  });

  it("refuses junctions at the extension, its ancestor and staging destination", () => {
    const fixture = createWindowsPrivateFixture();
    try {
      const source = join(fixture.root, "source");
      cpSync("fast-duo", source, { recursive: true });
      const alias = join(fixture.root, "alias");
      symlinkSync(source, alias, "junction");
      assert.throws(() => select(alias), OrdinaryPathValidationError);
      const parent = join(fixture.root, "parent");
      symlinkSync(fixture.root, parent, "junction");
      assert.throws(() => select(join(parent, "source")), OrdinaryPathValidationError);
      assert.throws(() => stageFastDuoExtension(source, alias, "workflow"), { name: "FastDuoExtensionError" });
    } finally {
      fixture.close();
    }
  });

  it.each(["workflow", "onboarding"] as const)("pins the packaged %s manifest before staging", mode => {
    const fixture = createWindowsPrivateFixture();
    try {
      const source = join(fixture.root, "source");
      cpSync("fast-duo", source, { recursive: true });
      vi.stubGlobal("RELAY_PACKAGED_FAST_DUO_DIGESTS", packagedFastDuoDigests(source));
      const manifest = join(source, mode === "workflow" ? "workflow-manifest.json" : "relay-manifest.json");
      const destination = join(fixture.root, "staged");
      stageFastDuoExtension(source, destination, mode);
      assert.deepEqual(readFileSync(join(destination, "manifest.json")), readFileSync(manifest));
      writeFileSync(manifest, "\n", { flag: "a" });
      assert.throws(() => stageFastDuoExtension(source, join(fixture.root, "changed"), mode), { name: "FastDuoExtensionError" });
    } finally {
      vi.unstubAllGlobals();
      fixture.close();
    }
  });
});
