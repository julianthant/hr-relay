import { execFile } from "node:child_process";
import type { KeyObject } from "node:crypto";
import { constants, createWriteStream, rmSync } from "node:fs";
import { access, lstat, mkdtemp, realpath, rm } from "node:fs/promises";
import { basename, dirname, join, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { verifyReleaseFile, verifyReleaseManifest } from "../release/release-signing.js";

const exec = promisify(execFile);
const METADATA_TIMEOUT_MS = 15_000;
const ARCHIVE_TIMEOUT_MS = 20 * 60_000;
const MAC_TOOL_TIMEOUT_MS = 3 * 60_000;
const STAGE_PREFIX = ".relay-update-";
const BUNDLE_NAME = "Relay.app";
const BUNDLE_ID = "io.github.julianthant.hr-relay";
const RELEASE_URL = "https://github.com/julianthant/hr-relay/releases/latest/download/";
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "[::1]", "localhost"]);
const UPDATE_FEED_SWITCH = "--relay-update-feed=";
export const LOOPBACK_FEED_MARKER = "loopback-update-feed";

export type MacArchitecture = "arm64" | "x64";
type FetchAsset = (url: URL, options: { signal: AbortSignal; redirect: RequestRedirect }) => Promise<Response>;
interface ReleaseSource {
  readonly fetchAsset: FetchAsset;
  readonly releaseUrl: URL;
  readonly signal?: AbortSignal;
}
export interface StagedMacUpdate {
  readonly installedBundle: string;
  readonly directory: string;
  readonly version: string;
}

export class MacUpdateLocationError extends Error {}
export class ReleaseUnavailableError extends Error {}
export class MacStageCleanupError extends AggregateError {}

export async function carriesLoopbackFeedMarker(resources: string): Promise<boolean> {
  try {
    await access(join(resources, LOOPBACK_FEED_MARKER));
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
    throw error;
  }
}

export function macReleaseUrl({ argv, loopbackFeed }: { argv: readonly string[]; loopbackFeed: boolean }): URL {
  if (!loopbackFeed) return new URL(RELEASE_URL);
  const feeds = argv.filter(arg => arg.startsWith(UPDATE_FEED_SWITCH)).map(arg => arg.slice(UPDATE_FEED_SWITCH.length));
  if (feeds.length > 1) throw new Error(`${UPDATE_FEED_SWITCH} was given more than once`);
  const [feed] = feeds;
  if (feed === undefined) return new URL(RELEASE_URL);
  const url = URL.parse(feed);
  if (url === null || url.protocol !== "http:" || !LOOPBACK_HOSTS.has(url.hostname) || url.username !== "" || url.password !== ""
    || !url.pathname.endsWith("/") || url.search !== "" || url.hash !== "") {
    throw new Error(`${UPDATE_FEED_SWITCH} must be a loopback http URL ending in "/": ${feed}`);
  }
  return url;
}

export function macBundleExecutable(bundle: string): string {
  return join(bundle, "Contents", "MacOS", "Relay");
}

export function stagedMacBundle(directory: string): string {
  return join(directory, BUNDLE_NAME);
}

export function removeMacStage(directory: string): void {
  const noAsar = process.noAsar;
  process.noAsar = true;
  try { rmSync(directory, { recursive: true, force: true }); }
  finally { process.noAsar = noAsar; }
}

async function plistValue(bundle: string, key: string, signal?: AbortSignal): Promise<string> {
  const { stdout } = await exec("/usr/bin/plutil", ["-extract", key, "raw", "-o", "-", join(bundle, "Contents", "Info.plist")],
    { timeout: MAC_TOOL_TIMEOUT_MS, signal });
  return stdout.trim();
}

export async function installedMacBundle(executable: string, version: string, signal?: AbortSignal): Promise<string> {
  const bundle = dirname(dirname(dirname(executable)));
  if (!bundle.endsWith(".app") || macBundleExecutable(bundle) !== executable) {
    throw new MacUpdateLocationError("Relay must be opened from its installed Mac app to update.");
  }
  const installed = await realpath(bundle);
  if (await plistValue(installed, "CFBundleShortVersionString", signal) !== version) {
    throw new Error("The installed Relay bundle does not match the running version.");
  }
  return installed;
}

async function makeStage(bundle: string): Promise<string> {
  const parent = dirname(bundle);
  const message = "Move Relay to a writable Applications folder and reopen it to install updates.";
  if (bundle.split(sep).includes("AppTranslocation")) throw new MacUpdateLocationError(message);
  try {
    await access(bundle, constants.W_OK);
    return await mkdtemp(join(parent, STAGE_PREFIX));
  } catch (error) {
    if (error instanceof Error && "code" in error && ["EACCES", "EPERM", "EROFS"].includes(String(error.code))) {
      throw new MacUpdateLocationError(message, { cause: error });
    }
    throw error;
  }
}

async function releaseBody({ fetchAsset, releaseUrl, signal }: ReleaseSource, asset: string, timeout: number): Promise<ReadableStream<Uint8Array>> {
  let response: Response;
  const redirect = LOOPBACK_HOSTS.has(releaseUrl.hostname) ? "manual" : "follow";
  try {
    const deadline = AbortSignal.timeout(timeout);
    response = await fetchAsset(new URL(asset, releaseUrl), { signal: signal === undefined ? deadline : AbortSignal.any([signal, deadline]), redirect });
  } catch (cause) {
    if (redirect === "manual") throw cause;
    throw new ReleaseUnavailableError("Relay releases could not be reached.", { cause });
  }
  if (response.status >= 300 && response.status < 400) throw new Error(`The loopback update feed redirected ${asset} (${response.status})`);
  if (response.status === 404) throw new ReleaseUnavailableError("The latest release has no Mac update assets yet.");
  if (!response.ok || response.body === null) throw new Error(`Release download failed for ${asset} (${response.status})`);
  return response.body;
}

async function* boundedBytes(body: ReadableStream<Uint8Array>, limit: number, name: string): AsyncGenerator<Uint8Array> {
  const reader = body.getReader();
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      size += value.byteLength;
      if (size > limit) throw new Error(`Release asset size exceeds the limit: ${name}`);
      yield value;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

async function metadata(source: ReleaseSource, name: string, limit: number): Promise<Buffer> {
  const body = await releaseBody(source, name, METADATA_TIMEOUT_MS);
  const chunks = [];
  for await (const chunk of boundedBytes(body, limit, name)) chunks.push(chunk);
  return Buffer.concat(chunks);
}

async function unpackMacArchive({ archive, directory, version, arch, signal }: {
  archive: string;
  directory: string;
  version: string;
  arch: MacArchitecture;
  signal?: AbortSignal;
}): Promise<void> {
  const options = { timeout: MAC_TOOL_TIMEOUT_MS, signal };
  await exec("/usr/bin/ditto", ["-x", "-k", archive, directory], options);
  const bundle = stagedMacBundle(directory);
  const executable = macBundleExecutable(bundle);
  if (await realpath(executable) !== executable || !(await lstat(executable)).isFile()) {
    throw new Error("The release does not contain a regular Relay executable in its app bundle.");
  }
  await exec("/usr/bin/codesign", ["--verify", "--deep", "--strict", bundle], options);
  const { stderr } = await exec("/usr/bin/codesign", ["--display", "--arch", arch === "x64" ? "x86_64" : arch, "--verbose=4", bundle], options);
  if (!/^Signature=adhoc$/mu.test(stderr)) throw new Error("The Relay update bundle is missing its ad-hoc signature.");

  const [bundleId, bundleVersion] = await Promise.all([
    plistValue(bundle, "CFBundleIdentifier", signal), plistValue(bundle, "CFBundleShortVersionString", signal),
  ]);
  if (bundleId !== BUNDLE_ID || bundleVersion !== version) throw new Error("The Relay app identity or version does not match its signed release.");
}

export async function prepareMacUpdate({ installedBundle, installedVersion, arch, publicKey, releaseUrl,
  fetchAsset = fetch, unpack = unpackMacArchive, signal }: {
  installedBundle: string;
  installedVersion: string;
  arch: MacArchitecture;
  publicKey: KeyObject;
  releaseUrl: URL;
  fetchAsset?: FetchAsset;
  unpack?: typeof unpackMacArchive;
  signal?: AbortSignal;
}): Promise<StagedMacUpdate> {
  const source = { fetchAsset, releaseUrl, signal };
  const [manifest, signature] = await Promise.all([
    metadata(source, "manifest.json", 64 * 1024),
    metadata(source, "manifest.sig", 64),
  ]);
  const verified = verifyReleaseManifest({ manifest, signature, installedVersion, publicKey });
  const file = verified.files.find(({ name }) => name === `Relay-mac-${arch}.zip`);
  if (file === undefined) throw new Error(`The signed release has no Mac ZIP for ${arch}.`);

  const directory = await makeStage(installedBundle);
  try {
    const archive = join(directory, file.name);
    const body = await releaseBody(source, file.name, ARCHIVE_TIMEOUT_MS);
    await pipeline(boundedBytes(body, file.size, file.name), createWriteStream(archive, { flags: "wx", mode: 0o600 }));
    await verifyReleaseFile(archive, file);
    await unpack({ archive, directory, version: verified.version, arch, signal });
    await rm(archive);
    return { installedBundle, directory, version: verified.version };
  } catch (error) {
    try { removeMacStage(directory); }
    catch (cleanup) { throw new MacStageCleanupError([error, cleanup], `The Mac update stage ${directory} could not be removed: ${String(cleanup)}`); }
    throw error;
  }
}

export function isMacUpdateStage(update: StagedMacUpdate): boolean {
  return update.installedBundle.endsWith(".app") && dirname(update.directory) === dirname(update.installedBundle)
    && basename(update.directory).startsWith(STAGE_PREFIX);
}
