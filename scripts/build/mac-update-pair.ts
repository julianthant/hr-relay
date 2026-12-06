import { execFileSync } from "node:child_process";
import { generateKeyPairSync, type KeyObject } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";
import { signReleaseManifest, verifyReleaseFile, verifyReleaseManifest } from "../../electron/release/release-signing.js";
import { LOOPBACK_FEED_MARKER } from "../../electron/update/mac-release.js";

const root = resolve(import.meta.dirname, "../..");
const packages = join(root, "dist", "mac-package");
const output = join(root, "dist", "mac-update-pair");
const arch = "arm64";
const zip = `Relay-mac-${arch}.zip`;
const dmg = `Relay-mac-${arch}.dmg`;
const editedFiles = ["package.json", "package-lock.json", "electron/electron-builder.json"] as const;

const LockfileSchema = z.looseObject({ packages: z.record(z.string(), z.looseObject({ version: z.string().optional() })) })
  .refine(lock => "" in lock.packages, "package-lock.json has no root package entry");

function editJson(path: string, edit: (value: Record<string, unknown>) => Record<string, unknown>): void {
  const value = z.record(z.string(), z.unknown()).parse(JSON.parse(readFileSync(join(root, path), "utf8")));
  writeFileSync(join(root, path), JSON.stringify(edit(value), null, 2) + "\n");
}

function prepareBuild(version: string, publicKeyPath: string): void {
  const markerPath = join(output, LOOPBACK_FEED_MARKER);
  writeFileSync(markerPath, "");
  editJson("package.json", value => ({ ...value, version }));
  editJson("package-lock.json", value => {
    const lock = LockfileSchema.parse(value);
    return { ...lock, version, packages: { ...lock.packages, "": { ...lock.packages[""], version } } };
  });
  editJson("electron/electron-builder.json", value => ({ ...value, artifactName: "Relay-mac-${arch}.${ext}",
    extraResources: [{ from: publicKeyPath, to: "release-signing-ed25519.pub.pem" }, { from: markerPath, to: LOOPBACK_FEED_MARKER }] }));
}

function buildPackage(build: string, version: string, publicKeyPath: string): void {
  prepareBuild(version, publicKeyPath);
  execFileSync("npm", ["run", "app:package:mac", "--", arch], { cwd: root, stdio: "inherit" });
  const bundledKey = execFileSync("unzip", ["-p", join(packages, zip), "Relay.app/Contents/Resources/release-signing-ed25519.pub.pem"]);
  if (!bundledKey.equals(readFileSync(publicKeyPath))) throw new Error(`Build ${build} does not carry the pair's update key`);
  execFileSync("unzip", ["-l", join(packages, zip), `Relay.app/Contents/Resources/${LOOPBACK_FEED_MARKER}`], { stdio: "ignore" });
  const directory = join(output, build);
  mkdirSync(directory, { recursive: true });
  for (const name of [zip, dmg]) renameSync(join(packages, name), join(directory, name));
}

async function signBuildTwo(installedVersion: string, version: string, keys: { privateKey: KeyObject; publicKey: KeyObject }): Promise<void> {
  const directory = join(output, "build-2");
  const signed = await signReleaseManifest({ version, directory, names: [zip], privateKey: keys.privateKey });
  const manifest = verifyReleaseManifest({ ...signed, publicKey: keys.publicKey, installedVersion });
  for (const file of manifest.files) await verifyReleaseFile(join(directory, file.name), file);
  writeFileSync(join(directory, "manifest.json"), signed.manifest);
  writeFileSync(join(directory, "manifest.sig"), signed.signature);
}

if (process.platform !== "darwin") throw new Error("The Mac update pair must be built on macOS");
const { version: base } = z.object({ version: z.string().regex(/^\d+\.\d+\.\d+$/u) })
  .parse(JSON.parse(readFileSync(join(root, "package.json"), "utf8")));
const versions = { "build-1": `${base}-release.1`, "build-2": `${base}-release.2` } as const;
const originals = editedFiles.map(path => [path, readFileSync(join(root, path))] as const);
const keys = generateKeyPairSync("ed25519");
rmSync(output, { recursive: true, force: true });
mkdirSync(output, { recursive: true });
const publicKeyPath = join(output, "update-public-key.pem");
writeFileSync(publicKeyPath, keys.publicKey.export({ type: "spki", format: "pem" }));
try {
  for (const [build, version] of Object.entries(versions)) buildPackage(build, version, publicKeyPath);
} finally {
  for (const [path, content] of originals) writeFileSync(join(root, path), content);
}
await signBuildTwo(versions["build-1"], versions["build-2"], keys);
