import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { readApiKey, writeApiKey } from "../../../src/backend/accounts/assistant-api-key-file.js";

const first = "synthetic-first-saved-key", second = "synthetic-second-saved-key";
const NAME = "openai-api-key.env";
let root: string, directory: string, keyFile: string;

beforeEach(() => {
  root = mkdtempSync(join(realpathSync(tmpdir()), "relay-key-file-"));
  directory = join(root, "config", "relay");
  keyFile = join(directory, NAME);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function seed(text: string) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  writeFileSync(keyFile, text, { mode: 0o600 });
}
const permissions = (path: string) => statSync(path).mode & 0o777;

it("creates the private folder and file for the first key", () => {
  expect(readApiKey(keyFile)).toEqual({ state: "missing" });
  writeApiKey(keyFile, first);
  expect(readApiKey(keyFile)).toEqual({ state: "available", key: first });
  expect(permissions(keyFile)).toBe(0o600);
  expect(permissions(directory)).toBe(0o700);
  expect(readdirSync(directory)).toEqual([NAME]);
});

it.each([
  ["a middle line", `# mine\nOTHER=one\nOPENAI_API_KEY=${first}\nLAST="two words"\n`, `# mine\nOTHER=one\nOPENAI_API_KEY=${second}\nLAST="two words"\n`],
  ["an exported line", `export OPENAI_API_KEY=${first}\nOTHER=one\n`, `export OPENAI_API_KEY=${second}\nOTHER=one\n`],
  ["an exported line with a comment", `export OPENAI_API_KEY=${first} # my key\n`, `export OPENAI_API_KEY=${second}\n`],
  ["repeated lines", `OPENAI_API_KEY=${first}\nOTHER=one\nOPENAI_API_KEY=${first}\n`, `OPENAI_API_KEY=${second}\nOTHER=one\n`],
  ["Windows line endings", `OTHER=one\r\nOPENAI_API_KEY=${first}\r\n`, `OTHER=one\r\nOPENAI_API_KEY=${second}\r\n`],
  ["no key and no final newline", "OTHER=one", `OTHER=one\nOPENAI_API_KEY=${second}\n`],
])("replaces only the key with %s", (_name, before, after) => {
  seed(before);
  writeApiKey(keyFile, second);
  expect(readFileSync(keyFile, "utf8")).toBe(after);
  expect(readApiKey(keyFile)).toEqual({ state: "available", key: second });
});

it("removes the key and keeps the person's other lines", () => {
  seed(`# mine\nOPENAI_API_KEY=${first}\nOTHER=one\n`);
  writeApiKey(keyFile, undefined);
  expect(readFileSync(keyFile, "utf8")).toBe("# mine\nOTHER=one\n");
  expect(readApiKey(keyFile)).toEqual({ state: "missing" });
});

it("removes a file that held only the key and accepts a second removal", () => {
  writeApiKey(keyFile, first);
  writeApiKey(keyFile, undefined);
  expect(existsSync(keyFile)).toBe(false);
  writeApiKey(keyFile, undefined);
  expect(readdirSync(directory)).toEqual([]);
});

it("refuses a linked key file and leaves its target alone", () => {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const target = join(root, "target.env");
  writeFileSync(target, `OPENAI_API_KEY=${first}\n`, { mode: 0o600 });
  symlinkSync(target, keyFile);
  expect(readApiKey(keyFile)).toEqual({ state: "unavailable" });
  expect(() => writeApiKey(keyFile, second)).toThrow();
  expect(() => writeApiKey(keyFile, undefined)).toThrow();
  expect(readFileSync(target, "utf8")).toBe(`OPENAI_API_KEY=${first}\n`);
});

it("refuses a linked folder", () => {
  const target = join(root, "elsewhere");
  mkdirSync(target, { mode: 0o700 });
  mkdirSync(join(root, "config"), { mode: 0o700 });
  symlinkSync(target, directory);
  expect(() => writeApiKey(keyFile, first)).toThrow();
  expect(readdirSync(target)).toEqual([]);
});

it("refuses a file other people can read without changing it", () => {
  seed(`OPENAI_API_KEY=${first}\n`);
  chmodSync(keyFile, 0o640);
  expect(() => writeApiKey(keyFile, second)).toThrow();
  expect(readFileSync(keyFile, "utf8")).toBe(`OPENAI_API_KEY=${first}\n`);
});

it.each([0o640, 0o644, 0o666])("removes the key from the person's own file with mode %o and makes the file private", mode => {
  seed(`OPENAI_API_KEY=${first}\nOTHER=one\n`);
  chmodSync(keyFile, mode);
  expect(readApiKey(keyFile)).toEqual({ state: "unavailable" });
  writeApiKey(keyFile, undefined);
  expect(readFileSync(keyFile, "utf8")).toBe("OTHER=one\n");
  expect(permissions(keyFile)).toBe(0o600);
  expect(readdirSync(directory)).toEqual([NAME]);
});

it("makes an exposed file without a key private on removal", () => {
  seed("OTHER=one\n");
  chmodSync(keyFile, 0o644);
  writeApiKey(keyFile, undefined);
  expect(readFileSync(keyFile, "utf8")).toBe("OTHER=one\n");
  expect(permissions(keyFile)).toBe(0o600);
});

it("refuses to remove a key from a file that has a second name", () => {
  seed(`OPENAI_API_KEY=${first}\n`);
  chmodSync(keyFile, 0o644);
  const other = join(root, "second-name.env");
  linkSync(keyFile, other);
  expect(() => writeApiKey(keyFile, undefined)).toThrow();
  expect(readFileSync(other, "utf8")).toBe(`OPENAI_API_KEY=${first}\n`);
  expect(permissions(other)).toBe(0o644);
});

it("keeps the saved key whole when the folder refuses the write", () => {
  seed(`OPENAI_API_KEY=${first}\n`);
  chmodSync(directory, 0o500);
  try {
    expect(() => writeApiKey(keyFile, second)).toThrow();
    expect(readApiKey(keyFile)).toEqual({ state: "available", key: first });
  } finally { chmodSync(directory, 0o700); }
  expect(readdirSync(directory)).toEqual([NAME]);
});

it.each([["save", second], ["removal", undefined]])("clears a draft left by a crash on the next %s", (_name, key) => {
  seed(`OPENAI_API_KEY=${first}\nOTHER=one\n`);
  writeFileSync(join(directory, ".openai-api-key.00000000-0000-4000-8000-000000000000.tmp"), `OPENAI_API_KEY=${second.slice(0, 9)}`, { mode: 0o600 });
  expect(readApiKey(keyFile)).toEqual({ state: "available", key: first });
  writeApiKey(keyFile, key);
  expect(readdirSync(directory)).toEqual([NAME]);
});

it.each([
  ["a key line inside another multi-line value", `NOTE="start\nOPENAI_API_KEY=inside-the-note\nend"\n`],
  ["a key that runs over two lines", `OPENAI_API_KEY="synthetic-first-half\nsynthetic-second-half"\n`],
  ["a two-line key before a later key", `OPENAI_API_KEY="synthetic-first-half\nsynthetic-second-half"\nOPENAI_API_KEY=${first}\n`],
  ["a key on the line below its name", `OPENAI_API_KEY= \n${first}\n`],
  ["bare carriage returns", `OTHER=one\rOPENAI_API_KEY=${first}\r`],
])("refuses to edit or remove %s", (_name, text) => {
  seed(text);
  expect(() => writeApiKey(keyFile, second)).toThrow("assistant-key-file-not-editable");
  expect(() => writeApiKey(keyFile, undefined)).toThrow("assistant-key-file-not-editable");
  expect(readFileSync(keyFile, "utf8")).toBe(text);
});
