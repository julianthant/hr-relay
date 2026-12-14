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

const unknownSentence = "src/b.ts:2: unknown deleted obligation sentence";
const guidance = "src/a.ts:4: location names 2 deleted obligations. Use Obligation: <location> | <exact deleted text> | <reference>";
const ambiguous = [
  `${saveRule.message} (missing enforcement reference)`,
  `${orderRule.message} (missing enforcement reference)`,
  guidance,
];

it("resolves overlapping sentences only when one reference is valid", () => {
  const long = "Must save | test tests/a.test.ts | saves first.";
  const rules = deletedObligations(parseSource("src/a.ts", `// ${long}\n// Must save`), parseSource("src/a.ts", ""));
  const proof = { ...saves, reference: `${saves.reference}. | audit` };
  const shortLine = `Obligation: src/a.ts:1 | Must save | ${proof.reference}`;
  const longLine = `Obligation: src/a.ts:1 | ${long} | none | Example.`;
  const draft = `${shortLine}\n${longLine}`;
  const review: string[] = [];
  expect(missingProofs(rules, [proof], draft, review)).toEqual([]);
  expect(review).toEqual([longLine]);
  const overlap = { ...saves, reference: `${saves.reference}. | none | Example.` };
  expect(missingProofs(rules, [proof, overlap], draft)).toEqual([
    `${rules[0].message} (missing enforcement reference)`,
    "src/a.ts:1: ambiguous deleted obligation sentence and reference",
  ]);
});

it("requires one full citation for repeated normalized text in a deleted block", () => {
  const before = parseSource("src/a.ts", "// Alias only.\n// Alias   only.");
  const rules = deletedObligations(before, parseSource("src/a.ts", ""));
  const line = "Obligation: src/a.ts:1 | Alias only. | none | Names an alias.";
  expect(rules).toHaveLength(2);
  expect(missingProofs(rules, [], line)).toEqual([]);
  expect(missingProofs(rules, [], `${line}\n${line}`)).toEqual([`${rules[0].message} (multiple enforcement references)`]);
  expect(missingProofs(rules, [], `${line}\nProof: src/a.ts:1 | none | Alias.`)).toEqual([guidance.replace(":4:", ":1:")]);
});

it.each([saves, profile, { reference: "lint .oxlintrc.json | no-debugger", code: "error" }])(
  "matches shared sentences independently with $reference", proof => {
    const rules = [saveRule, orderRule];
    const first = `Obligation: src/a.ts:4 | ${saveRule.text} | ${proof.reference}`;
    const second = `Obligation: src/a.ts:4 | ${orderRule.text} | none | Review note.`;
    const draft = `${second}\n${first}`;
    const review: string[] = [];
    expect(missingProofs(rules, [proof], draft, review)).toEqual([]);
    expect(review).toEqual([second]);
    expect(missingProofs(rules, [proof], first)).toEqual([`${orderRule.message} (missing enforcement reference)`]);
    expect(missingProofs(rules, [proof], `${draft}\n${first}`)).toEqual([`${saveRule.message} (multiple enforcement references)`]);
    expect(missingProofs(rules, [proof], `${draft}\nProof: src/a.ts:4 | none | note`)).toEqual([guidance]);
    expect(missingProofs(rules, [proof], `${draft}\nObligation: src/a.ts:4 | Stale. | none | note`))
      .toEqual(["src/a.ts:4: unknown deleted obligation sentence"]);
  },
);

it.each([
  "Use profiles.", "test tests/order.test.ts", "test setup must finish.", "type narrowing must happen first.",
  "lint rules must apply.", "Stale sentence.", "Stale | sentence.", "Stale | test sample.ts | example.",
  "Stale | type sample.ts | Example", "Stale | lint .oxlintrc.json | example", "Stale | test tests/sample.test.ts | example.",
])("rejects stale full text %s beside a valid citation", sentence => {
  const valid = `Obligation: src/b.ts:2 | ${onlyRule.text} | ${profile.reference}`;
  const stale = `Obligation: src/b.ts:2 | ${sentence} | `;
  const review: string[] = [];
  for (const suffix of [profile.reference, "none | reason"]) {
    expect(missingProofs([onlyRule], [profile], `${valid}\n${stale}${suffix}`, review)).toEqual([unknownSentence]);
  }
  expect(review).toEqual([]);
});

it.each([
  { label: "compact line for a unique location", rules: [onlyRule], draft: "Proof: src/b.ts:2 | type src/b.ts | Profile", problems: [] },
  {
    label: "compact line at an unknown location",
    rules: [onlyRule], draft: "Proof: src/b.ts:3 | type src/b.ts | Profile",
    problems: [`${onlyRule.message} (missing enforcement reference)`, "src/b.ts:3: unknown deleted obligation location"],
  },
  {
    label: "compact line at an unknown location after a valid full citation",
    rules: [onlyRule],
    draft: `Obligation: src/b.ts:2 | ${onlyRule.text} | ${profile.reference}\nProof: src/b.ts:3 | ${profile.reference}`,
    problems: ["src/b.ts:3: unknown deleted obligation location"],
  },
  {
    label: "compact line with an unresolved reference",
    rules: [onlyRule], draft: "Proof: src/b.ts:2 | type src/b.ts | Profiles",
    problems: [`${onlyRule.message} (unresolved or unchanged enforcement reference: type src/b.ts | Profiles)`],
  },
  {
    label: "compact line with a mistyped extension beside a valid full line",
    rules: [onlyRule],
    draft: `Obligation: src/b.ts:2 | ${onlyRule.text} | ${profile.reference}\nProof: src/b.ts:2 | type src/b.tss | Profile`,
    problems: [`${onlyRule.message} (multiple enforcement references)`],
  },
  {
    label: "compact line with a mistyped extension",
    rules: [onlyRule], draft: "Proof: src/b.ts:2 | type src/b.tss | Profile",
    problems: [`${onlyRule.message} (unresolved or unchanged enforcement reference: type src/b.tss | Profile)`],
  },
  {
    label: "compact line duplicating a full line",
    rules: [onlyRule],
    draft: "Proof: src/b.ts:2 | type src/b.ts | Profile\nObligation: src/b.ts:2 | Only use known profiles. | type src/b.ts | Profile",
    problems: [`${onlyRule.message} (multiple enforcement references)`],
  },
  {
    label: "compact line at a location shared by two obligations",
    rules: [saveRule, orderRule], draft: "Proof: src/a.ts:4 | test tests/a.test.ts | saves first",
    problems: ambiguous,
  },
])("checks a $label", ({ rules, draft, problems }) => {
  expect(missingProofs(rules, [saves, profile], draft)).toEqual(problems);
});

it.each(["rejects duplicate loads", "type src/b.ts | Profile"])("resolves a compact title matching %s when the deleted text is the proof path", title => {
  const rules = deletedObligations(parseSource("src/b.ts", "\n// test tests/order.test.ts"), parseSource("src/b.ts", ""));
  const proof = { reference: `test tests/order.test.ts | ${title}`, code: "it()" };
  const compact = `Proof: src/b.ts:2 | ${proof.reference}`;
  const full = `Obligation: src/b.ts:2 | test tests/order.test.ts | ${saves.reference}`;
  expect(missingProofs(rules, [proof, saves], compact)).toEqual([]);
  expect(missingProofs(rules, [proof, saves], full)).toEqual([]);
  expect(missingProofs(rules, [proof, saves], `${full}\n${compact}`)).toEqual([
    "src/b.ts:2: deleted obligation: test tests/order.test.ts (multiple enforcement references)",
  ]);
});

it("rejects a compact location when the diff has no deleted obligations", () => {
  const draft = "Proof: src/b.ts:3 | lint .oxlintrc.json | no-debugger";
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
    const compact = proof.replace(`Obligation: src/value.ts:1 | ${rule} |`, "Proof: src/value.ts:1 |");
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

it.each(["--draft", "--closing-line"])("prints all no-behaviour citations for review in %s mode", mode => {
  const root = mkdtempSync(join(tmpdir(), "names-check-notes-"));
  const path = join(root, "pr-body.md");
  const lines = [
    "Proof: scripts/notes.ts:1 | none | Records review clearance.",
    "Obligation: scripts/notes.ts:3 | Alias only. | none | Names an alias.",
    "Obligation: scripts/notes.ts:3 | Example only. | none | Describes an example.",
  ];
  const body = ["Closes #3219", ...lines].join("\r\n");
  try {
    initRepo(root);
    mkdirSync(join(root, "scripts"));
    const file = join(root, "scripts/notes.ts");
    writeFileSync(file, "// Review only.\na();\n// Alias only.\n// Example only.\nb();\n");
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

const note = "Proof: src/b.ts:2 | none | ";

it.each([
  [note, "empty reason"],
  [`${note}   `, "empty reason"],
  [note + "x".repeat(201), "reason exceeds 200 characters"],
  [`${note}note\n${note}note`, "multiple enforcement references"],
  [`${note}note\nProof: src/b.ts:2 | ${profile.reference}`, "multiple enforcement references"],
  [`${note}note\nObligation: src/b.ts:2 | ${onlyRule.text} | ${profile.reference}`, "multiple enforcement references"],
])("rejects an invalid declaration %s with %s", (draft, problem) => {
  expect(missingProofs([onlyRule], [profile], draft)).toEqual([`${onlyRule.message} (${problem})`]);
});

it.each([
  ["", "empty reason"],
  ["x".repeat(201), "reason exceeds 200 characters"],
])("rejects a full no-behaviour citation with %s because of %s", (reason, problem) => {
  const draft = `Obligation: src/b.ts:2 | ${onlyRule.text} | none | ${reason}`;
  expect(missingProofs([onlyRule], [], draft)).toEqual([`${onlyRule.message} (${problem})`]);
});

it("requires a unique deleted location for a reason up to 200 characters", () => {
  expect(missingProofs([onlyRule], [], note + "x".repeat(200))).toEqual([]);
  expect(missingProofs([], [], note + "note")).toEqual(["src/b.ts:2: unknown deleted obligation location"]);
  expect(missingProofs([saveRule, orderRule], [], "Proof: src/a.ts:4 | none | note")).toEqual(ambiguous);
});

it.each(["Proof:", "Proof:bad", "Obligation:", "Obligation: missing separator"])("rejects malformed %s without deletions", line => {
  expect(missingProofs([], [], line)).toEqual([`${line}: malformed citation`]);
});

it.each(["none | reason", "title | none | reason"])("keeps %s inside literal titles regardless of proof eligibility", title => {
  const proof = { reference: `test tests/b.test.ts | ${title}`, code: "it()" };
  const stale = `Obligation: src/b.ts:9 | Stale sentence. | ${proof.reference}`;
  const review: string[] = [];
  expect(missingProofs([], [], stale, review)).toEqual(["src/b.ts:9: unknown deleted obligation location"]);
  const known = stale.replace("src/b.ts:9", "src/b.ts:2");
  const valid = `Proof: src/b.ts:2 | ${profile.reference}`;
  for (const candidates of [[profile], [proof, profile]]) {
    expect(missingProofs([onlyRule], candidates, `${valid}\n${known}`, review)).toEqual([unknownSentence]);
  }
  for (const prefix of ["Proof: src/b.ts:2 | ", `Obligation: src/b.ts:2 | ${onlyRule.text} | `]) {
    expect(missingProofs([onlyRule], [proof], prefix + proof.reference, review)).toEqual([]);
    expect(missingProofs([onlyRule], [], prefix + proof.reference, review)).toEqual([
      `${onlyRule.message} (unresolved or unchanged enforcement reference: ${proof.reference})`,
    ]);
  }
  expect(review).toEqual([]);
  const declaration = "Proof: src/a.ts:4 | none | reason";
  const mixed = `Proof: src/b.ts:2 | ${proof.reference}\n${declaration}`;
  expect(missingProofs([onlyRule, saveRule], [proof], mixed, review)).toEqual([]);
  expect(review).toEqual([declaration]);
});

it.each(["none | Review only.", "Review only | none | sample.", "test tests/b.test.ts | Must save first."])(
  "uses the prefix when the deleted sentence contains reference fields: %s", text => {
    const rule = { ...onlyRule, text, message: `src/b.ts:2: deleted obligation: ${text}` };
    const prefix = `Obligation: src/b.ts:2 | ${text} | `;
    const unchanged = "test tests/b.test.ts | checks values";
    const review: string[] = [];
    expect(missingProofs([rule], [], prefix + unchanged, review)).toEqual([
      `${rule.message} (unresolved or unchanged enforcement reference: ${unchanged})`,
    ]);
    const proof = { reference: "test tests/b.test.ts | Must save first. | none | reason", code: "it()" };
    expect(missingProofs([rule], [proof], prefix + "none | reason", review)).toEqual([]);
    const full = prefix + "none | reason";
    expect(missingProofs([rule], [proof], `Proof: src/b.ts:2 | ${proof.reference}`, review)).toEqual([]);
    expect(review).toEqual([full]);
    const declaration = note + "Review only. | Records review clearance.";
    expect(missingProofs([rule], [], declaration, review)).toEqual([]);
    expect(review).toEqual([full, declaration]);
  },
);
