import { generateKeyPairSync, sign } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { releaseVersionFromTag, signReleaseManifest, verifyReleaseFile, verifyReleaseManifest } from "../../../electron/release/release-signing.js";

const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const name = "Relay-mac-arm64.zip";
let directory: string;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "relay-release-signing-"));
  await writeFile(join(directory, name), "hello");
});

afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

async function signedRelease(version = "2.10.0") {
  return await signReleaseManifest({ version, directory, names: [name], privateKey });
}

describe("release signing", () => {
  it("verifies a signed manifest and its asset as separate steps", async () => {
    const signed = await signedRelease();
    const manifest = verifyReleaseManifest({ ...signed, installedVersion: "2.9.0", publicKey });
    expect(manifest).toEqual({
      version: "2.10.0",
      files: [{ name, size: 5, sha256: "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824" }],
    });
    await expect(verifyReleaseFile(join(directory, name), manifest.files[0])).resolves.toBeUndefined();
  });

  it.each(["HELLO", "hell"])("refuses changed or truncated asset bytes (%s)", async (contents) => {
    const manifest = verifyReleaseManifest({ ...await signedRelease(), installedVersion: "2.9.0", publicKey });
    await writeFile(join(directory, name), contents);
    await expect(verifyReleaseFile(join(directory, name), manifest.files[0])).rejects.toThrow(/size|SHA-256/u);
  });

  it("refuses a changed manifest even when the altered bytes parse to the same object", async () => {
    const { manifest, signature } = await signedRelease();
    expect(() => verifyReleaseManifest({
      manifest: Buffer.concat([manifest, Buffer.from("\n")]), signature, installedVersion: "2.9.0", publicKey,
    })).toThrow(/signature/u);
  });

  it("refuses a signature from an unknown key", async () => {
    const signed = await signedRelease();
    expect(() => verifyReleaseManifest({ ...signed, installedVersion: "2.9.0" })).toThrow(/signature/u);
  });

  it.each(["2.10.0", "3.0.0"])("refuses the installed version or a downgrade from %s", async (installedVersion) => {
    const signed = await signedRelease();
    expect(() => verifyReleaseManifest({ ...signed, installedVersion, publicKey })).toThrow(/newer/u);
  });

  it("refuses unsafe asset names even in a correctly signed manifest", () => {
    const manifest = Buffer.from(JSON.stringify({
      version: "2.10.0", files: [{ name: "../Relay.zip", size: 5, sha256: "a".repeat(64) }],
    }));
    expect(() => verifyReleaseManifest({
      manifest, signature: sign(null, manifest, privateKey), installedVersion: "2.9.0", publicKey,
    })).toThrow(/name/u);
  });
});

describe("release versions", () => {
  it.each([
    ["v2026.05.04", "2026.5.4"],
    ["v2026.05.04.12", "2026.5.4-release.12"],
    ["v0.1.1-dry-run.1152", "0.1.1"],
  ])("maps tag %s to the packaged version %s", (tag, version) => {
    expect(releaseVersionFromTag(tag)).toBe(version);
  });

  it("refuses a non-version tag", () => {
    expect(() => releaseVersionFromTag("vnightly")).toThrow(/tag/u);
  });

  it("orders same-day releases numerically and rejects a return to the base release", async () => {
    const next = await signedRelease("2026.5.4-release.12");
    const base = await signedRelease("2026.5.4");
    expect(verifyReleaseManifest({ ...next, installedVersion: "2026.5.4-release.2", publicKey }).version).toBe("2026.5.4-release.12");
    expect(() => verifyReleaseManifest({ ...base, installedVersion: "2026.5.4-release.2", publicKey })).toThrow(/newer/u);
  });
});
