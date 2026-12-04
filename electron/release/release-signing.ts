import { createHash, createPublicKey, sign, verify, type KeyObject } from "node:crypto";
import { createReadStream, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

const PUBLIC_KEY_NAME = "release-signing-ed25519.pub.pem";
const ReleaseVersionSchema = z.string().regex(/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-release\.[1-9]\d*)?$/u);
const ReleaseFileNameSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/u);
const ReleaseFileSchema = z.strictObject({
  name: ReleaseFileNameSchema,
  size: z.int().nonnegative(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/u),
});
const ReleaseManifestSchema = z.strictObject({
  version: ReleaseVersionSchema,
  files: z.array(ReleaseFileSchema).min(1).refine(
    files => new Set(files.map(({ name }) => name.toLowerCase())).size === files.length,
    "Release asset names must be unique",
  ),
});

export function releaseVersionFromTag(tag: string): string {
  const match = /^v(\d+)\.(\d+)\.(\d+)(?:\.([1-9]\d*))?(?:-dry-run\.[1-9]\d*)?$/u.exec(tag);
  if (match === null) throw new Error("Expected a version tag");
  const [, major, minor, patch, sequence] = match;
  const base = [major, minor, patch].map(part => BigInt(part)).join(".");
  return sequence === undefined ? base : base + "-release." + sequence;
}

function isNewer(version: string, installedVersion: string): boolean {
  // The release suffix orders builds within the same date.
  const candidate = version.replace("-release", "").split(".");
  const installed = ReleaseVersionSchema.parse(installedVersion).replace("-release", "").split(".");
  for (const index of [0, 1, 2, 3]) {
    const difference = BigInt(candidate[index] ?? "0") - BigInt(installed[index] ?? "0");
    if (difference !== 0n) return difference > 0n;
  }
  return false;
}

async function hashFile(path: string): Promise<{ size: number; sha256: string }> {
  const hash = createHash("sha256");
  let size = 0;
  for await (const chunk of createReadStream(path)) {
    if (!Buffer.isBuffer(chunk)) throw new Error("Expected release asset bytes");
    size += chunk.length;
    hash.update(chunk);
  }
  return { size, sha256: hash.digest("hex") };
}

export async function signReleaseManifest({ version, directory, names, privateKey }: {
  version: string;
  directory: string;
  names: readonly string[];
  privateKey: KeyObject;
}): Promise<{ manifest: Buffer; signature: Buffer }> {
  if (privateKey.type !== "private" || privateKey.asymmetricKeyType !== "ed25519") {
    throw new Error("Expected an Ed25519 private key");
  }
  const files = [];
  for (const name of [...names].sort()) {
    ReleaseFileNameSchema.parse(name);
    files.push({ name, ...await hashFile(join(directory, name)) });
  }
  const manifest = Buffer.from(JSON.stringify(ReleaseManifestSchema.parse({ version, files })) + "\n");
  return { manifest, signature: sign(null, manifest, privateKey) };
}

export function verifyReleaseManifest({ manifest, signature, installedVersion, publicKey }: {
  manifest: Buffer;
  signature: Buffer;
  installedVersion: string;
  publicKey?: KeyObject;
}): z.infer<typeof ReleaseManifestSchema> {
  const keyDirectory = import.meta.dirname.endsWith(".asar") ? join(import.meta.dirname, "..") : import.meta.dirname;
  const key = publicKey ?? createPublicKey(readFileSync(join(keyDirectory, PUBLIC_KEY_NAME)));
  if (key.type !== "public" || key.asymmetricKeyType !== "ed25519") throw new Error("Expected an Ed25519 public key");
  if (!verify(null, manifest, key, signature)) throw new Error("Invalid release manifest signature");
  const verified = ReleaseManifestSchema.parse(JSON.parse(manifest.toString("utf8")));
  if (!isNewer(verified.version, installedVersion)) throw new Error("Release version is not newer than the installed version");
  return verified;
}

export async function verifyReleaseFile(path: string, file: z.infer<typeof ReleaseFileSchema>): Promise<void> {
  const { size, sha256 } = await hashFile(path);
  if (size !== file.size) throw new Error(`Release asset size mismatch: ${file.name}`);
  if (sha256 !== file.sha256) throw new Error(`Release asset SHA-256 mismatch: ${file.name}`);
}
