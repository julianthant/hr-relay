import { randomUUID } from "node:crypto";
import { readdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { isDeepStrictEqual, parseEnv } from "node:util";
import { noSymlinkAncestry, PrivateFileReadTransitionError, readPrivateFile, removeExactPath, sameDirectory, statDirectory } from "../storage/configuration/credential-safe-file.js";
import { createPrivateDirectory, fsyncPath, privatePathRejects, replacePrivateFile, writePrivateStage } from "../storage/private-path.js";
import { hasUnprovedSourceClosure } from "../storage/source-closure.js";

const KEY_NAME = "OPENAI_API_KEY";
const KEY_LINE = /^([^\S\r\n]*(?:export[^\S\r\n]+)?)OPENAI_API_KEY[^\S\r\n]*=/u;
const STAGE_NAME = /^\.openai-api-key\.[0-9a-f-]{36}\.tmp$/u;
const MAX_BYTES = 8192;
const READ_ATTEMPTS = 3;

export type ApiKeyState = { state: "available"; key: string } | { state: "missing" } | { state: "unavailable" };

export function isApiKey(value: string): boolean {
  return /^[A-Za-z0-9_-]{16,4096}$/u.test(value);
}

function readKeyFile(path: string, privacy?: "owner") {
  if (!noSymlinkAncestry(dirname(path), new Map())) return undefined;
  for (let attempt = 1; ; attempt += 1) {
    try { return readPrivateFile(path, { label: "launcher", maxBytes: MAX_BYTES, ...(privacy && { privacy }) }); }
    catch (error) {
      if (!(error instanceof PrivateFileReadTransitionError) || attempt === READ_ATTEMPTS) throw error;
    }
  }
}

export function readApiKey(path: string): ApiKeyState {
  try {
    const file = readKeyFile(path);
    if (file === undefined) return { state: "missing" };
    try {
      const key = parseEnv(file.bytes.toString("utf8"))[KEY_NAME];
      if (key === undefined || key === "") return { state: "missing" };
      return isApiKey(key) ? { state: "available", key } : { state: "unavailable" };
    } finally { file.bytes.fill(0); }
  } catch (error) {
    if (hasUnprovedSourceClosure(error)) throw error;
    return { state: "unavailable" };
  }
}

function otherValues(text: string) {
  return Object.entries(parseEnv(text)).filter(([name]) => name !== KEY_NAME);
}

function endsOnItsLine(line: string, rest: string): boolean {
  const probe = "RELAY_KEY_PROBE";
  const [alone, inFile] = [line, rest].map(text => parseEnv(text.replace(KEY_LINE, `${probe}=`))[probe]);
  return alone === inFile;
}

function assertKeyLinesEditable(text: string, lines: readonly string[]): void {
  const editable = !/\r(?!\n)/u.test(text)
    && lines.every((line, index) => !KEY_LINE.test(line) || endsOnItsLine(line, lines.slice(index).join("")));
  if (!editable) throw new Error("assistant-key-file-not-editable");
}

function withKeyLine(text: string, key: string | undefined): string {
  const entry = key === undefined ? undefined : `${KEY_NAME}=${key}`;
  const current = text.split(/(?<=\n)/u);
  assertKeyLinesEditable(text, current);
  let placed = false;
  const lines = current.flatMap(line => {
    const prefix = KEY_LINE.exec(line)?.[1];
    if (prefix === undefined) return [line];
    if (entry === undefined || placed) return [];
    placed = true;
    return [`${prefix}${entry}${/\r?\n$/u.exec(line)?.[0] ?? "\n"}`];
  });
  const kept = lines.join("");
  const next = placed || entry === undefined ? kept : `${kept}${kept === "" || kept.endsWith("\n") ? "" : "\n"}${entry}\n`;
  if (!isDeepStrictEqual(otherValues(text), otherValues(next))) throw new Error("assistant-key-file-not-editable");
  return next;
}

function prepareDirectory(directory: string): void {
  if (!noSymlinkAncestry(directory, new Map())) {
    createPrivateDirectory(directory, { recursive: true, mode: 0o700 });
    if (!noSymlinkAncestry(directory, new Map())) throw new Error("assistant-key-folder-unavailable");
  }
  statDirectory(directory, "API key folder");
}

function clearStages(directory: string): void {
  for (const name of readdirSync(directory)) {
    if (STAGE_NAME.test(name)) rmSync(join(directory, name), { force: true });
  }
}

type KeyFile = ReturnType<typeof readKeyFile>;

function assertUnchanged(path: string, before: KeyFile, privacy?: "owner"): void {
  const current = readKeyFile(path, privacy);
  const unchanged = current === undefined || before === undefined ? current === before
    : sameDirectory(current.identity, before.identity) && current.bytes.equals(before.bytes);
  if (!unchanged) throw new Error("assistant-key-file-changed");
}

function publish(path: string, before: KeyFile, text: string, privacy?: "owner"): void {
  const directory = dirname(path), bytes = Buffer.from(text);
  if (bytes.byteLength > MAX_BYTES) throw new Error("assistant-key-file-too-large");
  try {
    const stage = join(directory, `.openai-api-key.${randomUUID()}.tmp`);
    writePrivateStage(stage, bytes);
    assertUnchanged(path, before, privacy);
    replacePrivateFile(stage, path);
  } finally {
    bytes.fill(0);
    clearStages(directory);
  }
  fsyncPath(directory);
}

export function writeApiKey(path: string, key: string | undefined): void {
  const directory = dirname(path);
  if (key === undefined && !noSymlinkAncestry(directory, new Map())) return;
  prepareDirectory(directory);
  clearStages(directory);
  const privacy = key === undefined ? "owner" : undefined;
  const before = readKeyFile(path, privacy);
  const exposed = before !== undefined && privatePathRejects(path, before.stat, "file-0600");
  const text = before === undefined ? "" : new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(before.bytes);
  const next = withKeyLine(text, key);
  if (next.trim() === "" && before !== undefined) {
    removeExactPath(path, before.identity, false, "assistant-key-file-changed");
    fsyncPath(directory);
  } else if (next !== text || exposed) publish(path, before, next, privacy);
  const saved = readApiKey(path);
  const settled = key === undefined ? saved.state === "missing" : saved.state === "available" && saved.key === key;
  if (!settled) throw new Error("assistant-key-file-unverified");
}
