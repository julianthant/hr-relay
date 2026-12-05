import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, sep } from "node:path";
import { z } from "zod";
import { runtimeProfiles } from "../../../models/config/define-runtime-isolation.js";
import { CONFIG_ROUTE_KEYS, ConfigSchema, type Config, type ConfigPaths } from "../../../models/config/schema.js";
import { noSymlinkAncestry, readPrivateFile } from "../../storage/configuration/credential-safe-file.js";
import { copySigninFixtureWorkspace, rebuildRuntimeIsolation } from "./runtime-isolation.js";

export const docsDemo = Object.freeze({
  directory: "relay-docs-demo",
  marker: ".relay-docs-demo",
  markerValue: "relay-docs-demo-v1\n",
  firstName: "Sam",
  lastName: "Sample",
  email: "sam.sample@example.test",
});

export function docsDemoTemporaryRoot(): string {
  const temporary = realpathSync(tmpdir());
  if (process.platform !== "darwin") return temporary;
  const shared = realpathSync("/tmp");
  return temporary.startsWith(`${shared}${sep}`) ? temporary : shared;
}

export function docsDemoWorkspace(): string {
  return join(docsDemoTemporaryRoot(), docsDemo.directory, runtimeProfiles.development.namespace);
}

export function hasDocsDemoMarker(workspace: string): boolean {
  if (basename(dirname(workspace)) !== docsDemo.directory || workspace !== docsDemoWorkspace() || !noSymlinkAncestry(workspace, new Map())) return false;
  const file = readPrivateFile(join(workspace, docsDemo.marker), { label: "docs demo marker", maxBytes: 64 });
  if (file === undefined) return false;
  if (file.bytes.toString("utf8") !== docsDemo.markerValue) throw new Error("docs-demo-marker-invalid");
  return true;
}

export function usesDocsDemoConfig(pair?: Pick<ConfigPaths, "stateRoot" | "artifactRoot">): boolean {
  if (pair === undefined) {
    const workspace = copySigninFixtureWorkspace();
    return workspace !== undefined && hasDocsDemoMarker(workspace);
  }
  const profiles = dirname(pair.stateRoot);
  if (basename(profiles) !== "profiles" || !z.uuid().safeParse(basename(pair.stateRoot)).success) return false;
  const workspace = dirname(dirname(dirname(profiles)));
  const machine = join(workspace, rebuildRuntimeIsolation.stateRoot);
  return profiles === join(machine, "profiles") && pair.artifactRoot === join(pair.stateRoot, "artifacts") && hasDocsDemoMarker(workspace);
}

const urls = ConfigSchema.shape.urls.parse(Object.fromEntries(Object.entries(CONFIG_ROUTE_KEYS).map(([system, routes]) =>
  [system, { prod: Object.fromEntries(routes.map(route => [route, `https://${system}.example.test/${route}`])) }])));

export function docsDemoConfig(config: Config, paths: ConfigPaths): Config {
  return { ...config, urls, paths: { ...paths, duoExtensionDir: join(paths.stateRoot, "fixture-duo") } };
}
