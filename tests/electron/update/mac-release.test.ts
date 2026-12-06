import { generateKeyPairSync } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { signReleaseManifest } from "../../../electron/release/release-signing.js";
import { macReleaseUrl, prepareMacUpdate } from "../../../electron/update/mac-release.js";

const archive = "Relay-mac-arm64.zip";
const { privateKey, publicKey } = generateKeyPairSync("ed25519");
let root: string;
let installedBundle: string;

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "relay-mac-release-")));
  installedBundle = join(root, "Relay.app");
  await mkdir(installedBundle);
  await writeFile(join(root, archive), "signed bundle");
});

afterEach(async () => { await rm(root, { recursive: true, force: true }); });

async function release({ version = "2.0.0", invalidSignature = false, download = "signed bundle" } = {}) {
  const signed = await signReleaseManifest({ version, directory: root, names: [archive], privateKey });
  const assets = new Map([
    ["manifest.json", Uint8Array.from(signed.manifest)],
    ["manifest.sig", invalidSignature ? new Uint8Array(64) : Uint8Array.from(signed.signature)],
    [archive, new TextEncoder().encode(download)],
  ]);
  const fetchAsset = vi.fn(async (url: URL) => new Response(assets.get(basename(url.pathname))));
  const unpack = vi.fn(async ({ archive, directory }: { archive: string; directory: string }) => {
    expect(await readFile(archive, "utf8")).toBe("signed bundle");
    await mkdir(join(directory, "Relay.app"));
  });
  const prepare = () => prepareMacUpdate({ installedBundle, installedVersion: "1.0.0", arch: "arm64", publicKey,
    releaseUrl: new URL("http://127.0.0.1/releases/"), fetchAsset, unpack });
  return { prepare, fetchAsset, unpack };
}

it("downloads the manifest-selected ZIP and stages it on the app's volume", async () => {
  const { prepare, unpack } = await release();
  const update = await prepare();
  expect(update.version).toBe("2.0.0");
  expect(update.directory).toMatch(/\/\.relay-update-[^/]+$/u);
  expect(unpack).toHaveBeenCalledExactlyOnceWith({ archive: join(update.directory, archive), directory: update.directory,
    version: "2.0.0", arch: "arm64", signal: undefined });
  expect(await readdir(installedBundle)).toEqual([]);
});

it.each([
  [{ invalidSignature: true }, /signature/u, false],
  [{ version: "0.9.0" }, /not newer/u, false],
  [{ download: "SIGNED BUNDLE" }, /SHA-256/u, true],
  [{ download: "short" }, /size/u, true],
])("refuses an unverified release (%j) before unpacking", async (input, reason, fetchedArchive) => {
  const { prepare, fetchAsset, unpack } = await release(input);
  await expect(prepare()).rejects.toThrow(reason);
  expect(fetchAsset.mock.calls.some(([url]) => basename(url.pathname) === archive)).toBe(fetchedArchive);
  expect(unpack).not.toHaveBeenCalled();
  expect((await readdir(root)).sort()).toEqual([archive, "Relay.app"].sort());
});

it.each([
  [[], "https://github.com/julianthant/hr-relay/releases/latest/download/"],
  [["--relay-update-feed=http://127.0.0.1:8123/feed/"], "http://127.0.0.1:8123/feed/"],
  [["--other", "--relay-update-feed=http://localhost:8123/"], "http://localhost:8123/"],
  [["--relay-update-feed=http://[::1]:8123/"], "http://[::1]:8123/"],
])("reads the update feed from launch arguments %j", (argv, expected) => {
  expect(macReleaseUrl(argv).href).toBe(expected);
});

it.each([
  "",
  "https://127.0.0.1/",
  "http://example.com/",
  "http://127.0.0.2/",
  "http://127.0.0.1/feed",
  "http://user@127.0.0.1/",
  "http://127.0.0.1/?next=https://example.com/",
  "file:///tmp/feed/",
])("refuses the non-loopback update feed %j", feed => {
  expect(() => macReleaseUrl([`--relay-update-feed=${feed}`])).toThrow(/must be a loopback http URL/u);
});

it("refuses more than one update feed", () => {
  expect(() => macReleaseUrl(["--relay-update-feed=http://127.0.0.1/", "--relay-update-feed=http://127.0.0.1/"]))
    .toThrow(/more than once/u);
});
