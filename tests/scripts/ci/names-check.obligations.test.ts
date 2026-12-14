import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it } from "vitest";
import { deletedObligations, draftProblems, missingProofs, parseSource } from "../../../scripts/ci/names-check-obligations.js";
import { git, initRepo } from "../../support/helpers/names-check-cases.js";

const saveRule = { location: "src/a.ts:4", text: "Save before loading.", message: "src/a.ts:4: deleted obligation: Save before loading." };
const orderRule = { location: "src/a.ts:4", text: "Never load twice.", message: "src/a.ts:4: deleted obligation: Never load twice." };
const onlyRule = { location: "src/b.ts:2", text: "Only use known profiles.", message: "src/b.ts:2: deleted obligation: Only use known profiles." };
const saves = { reference: "test tests/a.test.ts | saves first", code: "it()" };
const profile = { reference: "type src/b.ts | Profile", code: "type Profile = string;" };

it.each([
  { label: "full line", rules: [onlyRule], draft: "Obligation: src/b.ts:2 | Only use known profiles. | type src/b.ts | Profile", problems: [] },
  {
    label: "full lines at a shared location",
    rules: [saveRule, orderRule],
    draft: "Obligation: src/a.ts:4 | Save before loading. | test tests/a.test.ts | saves first\nObligation: src/a.ts:4 | Never load twice. | test tests/a.test.ts | saves first",
    problems: [],
  },
  ...["src/b.ts:2", "src/b.ts:9"].map(location => ({
    label: `stale proof-shaped sentence at ${location}`,
    rules: [onlyRule],
    draft: `Obligation: src/b.ts:2 | ${onlyRule.text} | ${profile.reference}\nObligation: ${location} | test tests/order.test.ts | ${profile.reference}`,
    problems: [],
  })),
  ...["test setup must finish.", "type narrowing must happen first.", "lint rules must apply."].map(sentence => ({
    label: `stale sentence starting with ${sentence}`,
    rules: [onlyRule],
    draft: `Obligation: src/b.ts:2 | ${onlyRule.text} | ${profile.reference}\nObligation: src/b.ts:2 | ${sentence} | ${profile.reference}`,
    problems: [],
  })),
  {
    label: "stale full line beside the cited one",
    rules: [onlyRule],
    draft: "Obligation: src/b.ts:2 | Only use known profiles. | type src/b.ts | Profile\nObligation: src/b.ts:2 | Use profiles. | type src/b.ts | Profile",
    problems: [],
  },
])("preserves the verdict for $label", ({ rules, draft, problems }) => {
  expect(missingProofs(rules, [saves, profile], draft)).toEqual(problems);
});

it.each([
  { label: "compact line for a unique location", rules: [onlyRule], draft: "Obligation: src/b.ts:2 | type src/b.ts | Profile", problems: [] },
  {
    label: "compact line at an unknown location",
    rules: [onlyRule], draft: "Obligation: src/b.ts:3 | type src/b.ts | Profile",
    problems: [`${onlyRule.message} (missing enforcement reference)`, "src/b.ts:3: unknown deleted obligation location"],
  },
  {
    label: "compact line at an unknown location after a valid full citation",
    rules: [onlyRule],
    draft: `Obligation: src/b.ts:2 | ${onlyRule.text} | ${profile.reference}\nObligation: src/b.ts:3 | ${profile.reference}`,
    problems: ["src/b.ts:3: unknown deleted obligation location"],
  },
  {
    label: "compact line with an unresolved reference",
    rules: [onlyRule], draft: "Obligation: src/b.ts:2 | type src/b.ts | Profiles",
    problems: [`${onlyRule.message} (unresolved or unchanged enforcement reference: type src/b.ts | Profiles)`],
  },
  {
    label: "compact line with a mistyped extension beside a valid full line",
    rules: [onlyRule],
    draft: `Obligation: src/b.ts:2 | ${onlyRule.text} | ${profile.reference}\nObligation: src/b.ts:2 | type src/b.tss | Profile`,
    problems: [`${onlyRule.message} (multiple enforcement references)`],
  },
  {
    label: "compact line with a mistyped extension",
    rules: [onlyRule], draft: "Obligation: src/b.ts:2 | type src/b.tss | Profile",
    problems: [`${onlyRule.message} (unresolved or unchanged enforcement reference: type src/b.tss | Profile)`],
  },
  {
    label: "compact line duplicating a full line",
    rules: [onlyRule],
    draft: "Obligation: src/b.ts:2 | type src/b.ts | Profile\nObligation: src/b.ts:2 | Only use known profiles. | type src/b.ts | Profile",
    problems: [`${onlyRule.message} (multiple enforcement references)`],
  },
  {
    label: "compact line at a location shared by two obligations",
    rules: [saveRule, orderRule], draft: "Obligation: src/a.ts:4 | test tests/a.test.ts | saves first",
    problems: [saveRule, orderRule].map(rule => `${rule.message} (location names 2 deleted obligations; cite the sentence)`),
  },
])("checks a $label", ({ rules, draft, problems }) => {
  expect(missingProofs(rules, [saves, profile], draft)).toEqual(problems);
});

it.each(["rejects duplicate loads", "type src/b.ts | Profile"])("resolves a compact title matching %s when the deleted text is the proof path", title => {
  const rules = deletedObligations(parseSource("src/b.ts", "\n// test tests/order.test.ts"), parseSource("src/b.ts", ""));
  const proof = { reference: `test tests/order.test.ts | ${title}`, code: "it()" };
  const compact = `Obligation: src/b.ts:2 | ${proof.reference}`;
  const full = `Obligation: src/b.ts:2 | test tests/order.test.ts | ${saves.reference}`;
  expect(missingProofs(rules, [proof, saves], compact)).toEqual([]);
  expect(missingProofs(rules, [proof, saves], full)).toEqual([]);
  expect(missingProofs(rules, [proof, saves], `${full}\n${compact}`)).toEqual([
    "src/b.ts:2: deleted obligation: test tests/order.test.ts (multiple enforcement references)",
  ]);
});

it("rejects a compact location when the diff has no deleted obligations", () => {
  const draft = "Obligation: src/b.ts:3 | lint .oxlintrc.json | no-debugger";
  expect(draftProblems(() => Buffer.alloc(0), "base", draft, "head")).toEqual(["src/b.ts:3: unknown deleted obligation location"]);
});

it("rejects missing combined failure enforcement from #2758 at 9830c17c77 and accepts the corrected draft", () => {
  const root = mkdtempSync(join(tmpdir(), "names-check-damage-"));
  const rule = "Combined failures can include a changed source or unproved closure, so cannot certify damage.";
  const source = "export const assessDamage = (error: Error) => !(error instanceof AggregateError);";
  const path = "src/authority.ts";
  const test = "tests/authority.test.ts";
  const draft = `Closes #2758\nObligation: ${path}:1 | ${rule} | test ${test} | `;
  const check = (input: string) => spawnSync(process.execPath, [
    resolve("scripts/ci/names-check.ts"), "--branch", "task/storage/damage", "--base", "development", "--closing-line",
  ], { cwd: root, encoding: "utf8", input });
  try {
    initRepo(root);
    mkdirSync(join(root, "src"));
    mkdirSync(join(root, "tests"));
    writeFileSync(join(root, path), `// ${rule}\n${source.replace("assessDamage", "certifyDamage")}`);
    git(root, ["add", "."]);
    git(root, ["commit", "-qm", "base"]);
    git(root, ["update-ref", "refs/remotes/origin/development", "HEAD"]);
    git(root, ["switch", "-qc", "task/storage/damage"]);
    writeFileSync(join(root, path), source);
    const unrelated = 'it("reads busy errors", () => { expect(assessDamage(busyError)).toBe(false); });';
    writeFileSync(join(root, test), unrelated);
    git(root, ["add", "."]);
    git(root, ["commit", "-qm", "remove requirement"]);
    const missing = check(`${draft}rejects combined failures`);
    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain(`deleted obligation: ${rule}`);
    writeFileSync(join(root, test), unrelated.replace("reads busy errors", "rejects combined failures"));
    git(root, ["commit", "-qam", "rename busy case"]);
    expect(check(`${draft}rejects combined failures`).status).toBe(0);
    const corrected = 'it("rejects combined failures", () => { expect(assessDamage(new AggregateError([busyError, closureError]))).toBe(false); });';
    writeFileSync(join(root, test), `${unrelated}\n${corrected}`);
    git(root, ["commit", "-qam", "enforce combined failure rule"]);
    expect(check("Closes #2758").status).toBe(1);
    expect(check(draft).status).toBe(1);
    expect(check(`${draft}rejects combined failure`).status).toBe(1);
    expect(check(`${draft}rejects combined failures`).status).toBe(0);
    git(root, ["switch", "-q", "main"]);
    const mismatch = check("Closes #2758");
    expect(mismatch.status).toBe(1);
    expect(mismatch.stderr).toContain("task/storage/damage");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("checks topic citations across a shallow PR merge and refuses unavailable history", () => {
  const root = mkdtempSync(join(tmpdir(), "names-check-merge-"));
  const checkout = join(root, "checkout");
  const branch = "task/storage/damage";
  const rule = "Combined failures cannot certify damage.";
  const citation = `Closes #2758\nObligation: src/value.ts:1 | ${rule} | test tests/value.test.ts | rejects`;
  const check = (input: string) => spawnSync(process.execPath, [
    resolve("scripts/ci/names-check.ts"), "--branch", branch, "--base", "development", "--closing-line",
  ], { cwd: checkout, encoding: "utf8", input });
  try {
    initRepo(root);
    mkdirSync(join(root, "src"));
    mkdirSync(join(root, "tests"));
    const path = join(root, "src/value.ts");
    const test = join(root, "tests/value.test.ts");
    const prefix = "setup();\nprepare();\nready();\n";
    writeFileSync(path, `// ${rule}\nvalue();\n`);
    writeFileSync(test, prefix);
    git(root, ["add", "."]);
    git(root, ["commit", "-qm", "common base"]);
    git(root, ["switch", "-qc", branch]);
    writeFileSync(path, "value();\n");
    writeFileSync(test, prefix + 'it("rejects", () => { expect(certifyDamage(new AggregateError([a, b]))).toBe(false); });\n');
    git(root, ["commit", "-qam", "topic"]);
    git(root, ["switch", "-q", "main"]);
    writeFileSync(path, "value();\n");
    writeFileSync(test, `start();\n${prefix}`);
    git(root, ["commit", "-qam", "development independently removes rule and shifts test"]);
    git(root, ["merge", "-q", "--no-edit", branch]);
    git(root, ["clone", "-q", "--depth=2", "--sparse", pathToFileURL(root).href, checkout]);
    git(checkout, ["sparse-checkout", "disable"]);
    expect(check("Closes #2758").status).toBe(1);
    git(checkout, ["sparse-checkout", "init", "--cone"]);
    git(checkout, ["switch", "-q", "--detach"]);
    mkdirSync(join(checkout, "node_modules/typescript"), { recursive: true });
    expect(check(citation).status).toBe(0);
    expect(check("Closes #2758").stderr).toContain(`deleted obligation: ${rule}`);
    expect(check(citation.replace("rejects", "accepts")).status).toBe(1);
    git(checkout, ["checkout", "-q", "HEAD^2"]);
    git(checkout, ["remote", "remove", "origin"]);
    expect(check("Closes #2758").status).toBe(1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("gives draft mode the same deleted-obligation verdict as the closing-line check", () => {
  const root = mkdtempSync(join(tmpdir(), "names-check-draft-obligation-"));
  const branch = "task/storage/damage";
  const rule = "Combined failures cannot certify damage.";
  const proof = `Obligation: src/value.ts:1 | ${rule} | test tests/value.test.ts | rejects combined failures`;
  const closing = (body: string) => spawnSync(process.execPath, [
    resolve("scripts/ci/names-check.ts"), "--branch", branch, "--base", "development", "--closing-line",
  ], { cwd: root, encoding: "utf8", input: body });
  const draft = (body: string) => {
    writeFileSync(join(root, "pr-body.md"), body);
    return spawnSync(process.execPath, [
      resolve("scripts/ci/names-check.ts"), "--draft", "pr-body.md", "--branch", branch, "--base", "development",
      "--title", "Storage: reject combined failures",
    ], { cwd: root, encoding: "utf8" });
  };
  try {
    initRepo(root);
    writeFileSync(join(root, ".gitignore"), "pr-body.md\n");
    mkdirSync(join(root, "src"));
    mkdirSync(join(root, "tests"));
    writeFileSync(join(root, "src/value.ts"), `// ${rule}\nexport const value = 1;\n`);
    git(root, ["add", "."]);
    git(root, ["commit", "-qm", "base"]);
    git(root, ["update-ref", "refs/remotes/origin/development", "HEAD"]);
    git(root, ["switch", "-qc", branch]);
    writeFileSync(join(root, "src/value.ts"), "export const value = 1;\n");
    writeFileSync(join(root, "tests/value.test.ts"),
      'it("rejects combined failures", () => { expect(certifyDamage(new AggregateError([a, b]))).toBe(false); });\n');
    git(root, ["add", "."]);
    git(root, ["commit", "-qm", "remove requirement and enforce it"]);
    const ci = closing("Closes #2758");
    const pre = draft("Closes #2758");
    expect(ci.status).toBe(1);
    expect(pre.status).toBe(1);
    expect(ci.stderr).toContain(`deleted obligation: ${rule}`);
    expect(pre.stderr).toBe(ci.stderr);
    expect(closing(`Closes #2758\n${proof}`).status).toBe(0);
    expect(draft(`Closes #2758\n${proof}`).status).toBe(0);
    const compact = proof.replace(` ${rule} |`, "");
    expect(closing(`Closes #2758\n${compact}`).status).toBe(0);
    expect(draft(`Closes #2758\n${compact}`).status).toBe(0);
    expect(draft(`Closes #2758\n${compact.replace(":1 |", ":2 |")}`).stderr)
      .toBe(closing(`Closes #2758\n${compact.replace(":1 |", ":2 |")}`).stderr);
    expect(closing(`Closes #2758\n${compact.replace(":1 |", ":2 |")}`).stderr).toContain("(missing enforcement reference)");
    expect(draft(`Closes #2758\n${proof.replace("rejects", "accepts")}`).stderr)
      .toBe(closing(`Closes #2758\n${proof.replace("rejects", "accepts")}`).stderr);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it.each(["--draft", "--closing-line"])("prints full and compact no-behaviour citations for review in %s mode", mode => {
  const root = mkdtempSync(join(tmpdir(), "names-check-notes-"));
  const path = join(root, "pr-body.md");
  const lines = [
    "Obligation: scripts/notes.ts:1 | Review only. | none | Records review clearance.",
    "Obligation: scripts/notes.ts:3 | none | Names an alias.",
  ];
  const body = ["Closes #3219", ...lines].join("\r\n");
  try {
    initRepo(root);
    mkdirSync(join(root, "scripts"));
    const file = join(root, "scripts/notes.ts");
    writeFileSync(file, "// Review only.\na();\n// Alias only.\nb();\n");
    git(root, ["add", "."]);
    git(root, ["commit", "-qm", "base"]);
    git(root, ["update-ref", "refs/remotes/origin/development", "HEAD"]);
    git(root, ["switch", "-qc", "task/ci/notes"]);
    writeFileSync(file, "a();\nb();\n");
    git(root, ["commit", "-qam", "remove notes"]);
    writeFileSync(path, body);
    const args = mode === "--draft" ? [mode, path] : [mode];
    const result = spawnSync(process.execPath, [resolve("scripts/ci/names-check.ts"), ...args], {
      cwd: root, encoding: "utf8", input: body,
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain(["No-behaviour declarations for review", ...lines].join("\n"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

const note = "Obligation: src/b.ts:2 | none | ";
const fullNote = `Obligation: src/b.ts:2 | ${onlyRule.text} | none | `;

it.each([
  [note, "empty reason"],
  [`${fullNote}   `, "empty reason"],
  [note + "x".repeat(201), "reason exceeds 200 characters"],
  [`${note}note\n${fullNote}note`, "multiple enforcement references"],
  [`${note}note\nObligation: src/b.ts:2 | ${profile.reference}`, "multiple enforcement references"],
])("rejects an invalid declaration %s with %s", (draft, problem) => {
  expect(missingProofs([onlyRule], [profile], draft)).toEqual([`${onlyRule.message} (${problem})`]);
});

it.each([note, fullNote])("requires a unique deleted location for %s", prefix => {
  expect(missingProofs([onlyRule], [], prefix + "x".repeat(200))).toEqual([]);
  expect(missingProofs([], [], prefix + "note")).toEqual(["src/b.ts:2: unknown deleted obligation location"]);
  const shared = prefix.replace("src/b.ts:2", saveRule.location).replace(onlyRule.text, saveRule.text);
  expect(missingProofs([saveRule, orderRule], [], shared + "note").join("\n")).toContain("location names 2 deleted obligations");
});

it.each([
  "Stale sentence.", "Stale | sentence.", "Stale | test sample.ts | example.",
  "Stale | type sample.ts | Example", "Stale | lint .oxlintrc.json | example",
  "Stale | test tests/sample.test.ts | example.",
])("reports a mismatched none sentence even beside a valid citation: %s", sentence => {
  const stale = `Obligation: src/b.ts:2 | ${sentence} | none | reason`;
  const review: string[] = [];
  const draft = `Obligation: src/b.ts:2 | ${profile.reference}\n${stale}`;
  expect(missingProofs([onlyRule], [profile], draft, review)).toEqual(["src/b.ts:2: unknown deleted obligation sentence"]);
  expect(review).toEqual([stale]);
});

it.each(["none | reason", "title | none | reason"])("keeps %s inside the test title in full and compact references", title => {
  const proof = { reference: `test tests/b.test.ts | ${title}`, code: "it()" };
  const stale = `Obligation: src/b.ts:9 | Stale sentence. | ${proof.reference}`;
  const review: string[] = [];
  expect(missingProofs([], [], stale, review)).toEqual([]);
  const known = stale.replace("src/b.ts:9", "src/b.ts:2");
  const valid = `Obligation: src/b.ts:2 | ${profile.reference}`;
  expect(missingProofs([onlyRule], [proof, profile], `${valid}\n${known}`, review)).toEqual([]);
  for (const prefix of ["", `${onlyRule.text} | `]) {
    const draft = `Obligation: src/b.ts:2 | ${prefix}${proof.reference}\n${stale}`;
    expect(missingProofs([onlyRule], [proof], draft, review)).toEqual([]);
  }
  expect(review).toEqual([]);

  const noteRule = { location: "src/a.ts:1", text: "Review only.", message: "src/a.ts:1: deleted obligation: Review only." };
  const declaration = "Obligation: src/a.ts:1 | none | reason";
  const mixed = `Obligation: src/b.ts:2 | ${proof.reference}\n${declaration}\n${stale}`;
  expect(missingProofs([onlyRule, noteRule], [proof], mixed, review)).toEqual([]);
  expect(review).toEqual([declaration]);
});

it.each(["none | Review only.", "Review only | none | sample."])("uses only the suffix after the exact sentence %s", text => {
  const rule = { ...onlyRule, text, message: `src/b.ts:2: deleted obligation: ${text}` };
  const prefix = `Obligation: src/b.ts:2 | ${text} | `;
  const unchanged = "test tests/b.test.ts | checks values";
  const review: string[] = [];
  expect(missingProofs([rule], [], prefix + unchanged, review)).toEqual([
    `${rule.message} (unresolved or unchanged enforcement reference: ${unchanged})`,
  ]);
  expect(review).toEqual([]);
  const declaration = prefix + "none | Records review clearance.";
  expect(missingProofs([rule], [], declaration, review)).toEqual([]);
  expect(review).toEqual([declaration]);
});
