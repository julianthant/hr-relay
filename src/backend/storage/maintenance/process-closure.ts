import { AsyncLocalStorage } from "node:async_hooks";
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { lstatSync, readdirSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { singleQuery } from "./windows-process-query.js";

const censusSupported = () => process.platform === "darwin";
export const profileProcessQuery = { spawnSync, supported: censusSupported };
const refuse = (): never => { throw new Error("profile-process-closure-unproved"); };

export const queryOutcomes = Object.freeze([
  "spawn", "timeout", "signal", "stderr", "malformed", "1",
  "10", "11", "12", "13", "14", "15", "16", "17", "18", "19",
  "20", "21", "22", "23", "24", "25", "26", "28", "29",
  "30", "31", "32", "33", "34", "35", "36", "37", "38",
  "41", "42", "43", "44", "46", "47", "48", "49", "50", "51", "52", "53", "55",
  "60", "61", "62", "63", "64", "65", "66", "67", "68", "69", "70", "71", "72", "73", "74", "75",
] as const);
export type QueryOutcome = typeof queryOutcomes[number];

type ProcessResult = Pick<SpawnSyncReturns<string>, "signal" | "status" | "stdout" | "stderr" | "error">;
type ProcessQuery = (root: string, volume: string) => ProcessResult;
const backupQueries = new AsyncLocalStorage<ProcessQuery>();

export function withWindowsProcessQuery<T>(query: ProcessQuery, work: () => Promise<T>) {
  return backupQueries.run(query, work);
}

function queryWindowsProcesses(root: string, volume: string): ProcessResult {
  const query = backupQueries.getStore();
  if (query) return query(root, volume);
  const script = `$relayPid = ${process.pid}\n$volume = '${volume}'\n${singleQuery}`;
  return profileProcessQuery.spawnSync("C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", script], {
      input: Buffer.from(root).toString("base64"), encoding: "utf8", timeout: 10_000, windowsHide: true,
    });
}

function processEvidence(stdout: string) {
  if (stdout === "mapped") return "mapped" as const;
  if (stdout === "retry:56" || stdout === "retry:60" || stdout === "retry:62") return "retry" as const;
  if (/^clear(?:\|[1-9]\d*:[1-9]\d*:[0-48]:(?:unavailable|[A-Za-z0-9_.-]{1,128}\.[eE][xX][eE]))*$/u.test(stdout)) return { protected: stdout };
}

export function windowsCommandState(root: string, volume: string, report?: (outcome: QueryOutcome) => void): "mapped" | "retry" | "command" | { protected: string } | "unproved" {
  const result = queryWindowsProcesses(root, volume);
  const unproved = (outcome: QueryOutcome) => {
    report?.(outcome);
    return "unproved" as const;
  };
  if (result.error !== undefined) return unproved("code" in result.error && result.error.code === "ETIMEDOUT" ? "timeout" : "spawn");
  if (result.signal !== null) return unproved("signal");
  if (result.stderr !== "") return unproved("stderr");
  if (result.status === 27 && result.stdout === "") return "command";
  if (result.status === 45 && result.stdout === "") return "mapped";
  if (result.status !== 0) return unproved(queryOutcomes.find(stage => Number(stage) === result.status) ?? "malformed");
  return processEvidence(result.stdout) ?? unproved("malformed");
}

function requireRoot(path: string, descendants = false): void {
  if (resolve(path) !== path) refuse();
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (info === undefined) { const parent = dirname(path); if (parent !== path) requireRoot(parent); return; }
  if (info.isSymbolicLink() || !info.isDirectory() || realpathSync(path) !== path) refuse();
  if (descendants) for (const entry of readdirSync(path, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) refuse();
    if (entry.isDirectory()) requireRoot(join(path, entry.name), true);
  }
}

export function assertProfileCensusSupported(): void {
  if (!profileProcessQuery.supported()) refuse();
}

export function proveProfileRootsUnused(roots: readonly string[]): void {
  if (!censusSupported()) refuse();
  const query = (command: string, args: string[], exitedAllowed = false) => {
    const result = profileProcessQuery.spawnSync(command, args, { encoding: "utf8", timeout: 10_000, maxBuffer: 32 * 1024 * 1024 });
    if (result.error !== undefined || result.signal !== null || result.stderr.length !== 0
      || (result.status !== 0 && !(exitedAllowed && result.status === 1)) || (result.status === 0 && result.stdout.length === 0)) refuse();
    return result.stdout;
  };
  const processes = query("/bin/ps", ["-axo", "pid=,command=", "-ww"]);
  if (processes.trim().length === 0 || processes.split("\n").filter(Boolean).some(line => !/^\s*\d+\s+\S/u.test(line))
    || roots.some(root => processes.includes(root))) refuse();
  for (const root of roots) requireRoot(root, true);
  let unresolved = descriptorProcessesUnresolved(query("/usr/sbin/lsof", ["-nP", "-F", "pftn"]), roots, false);
  for (let attempt = 1; attempt < DESCRIPTOR_CENSUS_ATTEMPTS && unresolved.length > 0; attempt++) {
    unresolved = descriptorProcessesUnresolved(query("/usr/sbin/lsof", ["-nP", "-F", "pftn", "-p", unresolved.join(",")], true), roots, true);
  }
  if (unresolved.length > 0) refuse();
}

const DESCRIPTOR_CENSUS_ATTEMPTS = 5;
const FILESYSTEM_TYPES = ["", "VREG", "VDIR", "VLNK", "VCHR", "VBLK", "DIR", "REG", "CHR", "BLK", "LINK", "FIFO", "GDIR", "GREG"];

function isDescriptorName(field: string, state: string, fileType: string): boolean {
  return field.startsWith("n") && (state === "name" || state === "type") && (field.length > 1 || ["NPOLICY", "NEXUS", "PIPE"].includes(fileType));
}

function descriptorProcessesUnresolved(stdout: string, roots: readonly string[], exitedAllowed: boolean): string[] {
  if (exitedAllowed && stdout === "") return [];
  return parseDescriptors(stdout, roots);
}

function parseDescriptors(stdout: string, roots: readonly string[]): string[] {
  const fields = stdout.split("\n");
  if (fields.pop() !== "" || fields.length === 0) refuse();
  let state: "process" | "file" | "type" | "name" | "complete" = "process";
  let fileType = "";
  let pid = "";
  const unresolved = new Set<string>();
  for (const field of fields) {
    if (/^p[1-9]\d*$/u.test(field) && (state === "process" || state === "complete")) { pid = field.slice(1); state = "file"; }
    else if (isFileDescriptor(field, state)) { fileType = ""; state = "type"; }
    else if (field.startsWith("t") && field.length > 1 && state === "type") { fileType = field.slice(1); state = "name"; }
    else if (isDescriptorName(field, state, fileType)) {
      if (unresolvedName(field.slice(1), roots, fileType)) unresolved.add(pid);
      state = "complete";
    } else refuse();
  }
  if (state !== "complete") refuse();
  return [...unresolved];
}

function unresolvedName(name: string, roots: readonly string[], fileType: string): boolean {
  if (roots.some(root => name === root || name.startsWith(`${root}${sep}`))) refuse();
  return (FILESYSTEM_TYPES.includes(fileType) || isAbsolute(name))
    && (!isAbsolute(name) || resolve(name) !== name || name.includes("\0"));
}

function isFileDescriptor(field: string, state: string): boolean {
  return field.startsWith("f") && field.length > 1 && (state === "file" || state === "complete");
}
