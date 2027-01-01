
import assert from "node:assert/strict";
import { JsonValueSchema } from "../../../../src/rules/validation/canonical-json.js";
import { describe,it } from "vitest";
import { launchHoldFor, START_DOOR_ABSENCE,
  runControlGroups, startRequestFingerprint, planRefusalNotice, type StartRequestShape } from "../../../../src/dashboard/surfaces/run-start/run-start-model.js";
import { inputRunFieldLabel, previewRunInput } from "../../../../src/dashboard/surfaces/run-start/run-start-input-preview.js";
import { typedInputDefaults, typedInputMode, typedControlAvailable, restoreTypedInput, changeTypedInput } from "../../../../src/dashboard/surfaces/run-start/run-start-typed-draft.js";
import { DESCRIPTORS } from "../../../../src/backend/app/registries/workflow-registry.js";

describe("canonical Person Lookup launch input", () => {
  const surface = DESCRIPTORS.find(workflow => workflow.id === "person-lookup")?.surfaces.inputRun;
  assert.ok(surface);
  const A = "10000001", B = "10000002", C = "10000003";
  const M = "one@example.test", N = "two@example.test";
  const saved = { mode: "search", crmCheck: true, keepNonHdh: false, includeCrmDates: true, name: `${A},${B}` };
  const bad = "Check row 1";
  it.each<[string, string[], (string | null)?, string?]>([
    ["Family, Given, Jr.", ["Family, Given, Jr."]],
    ["Family, Given Jr.", ["Family, Given Jr."]],
    ["Given Family Jr.", ["Given Family Jr."]],
    ["Family Jr., Given", ["Family Jr., Given"]],
    ["Family, Given, III", ["Family, Given, III"]],
    ["Family, Given, V", ["Family, Given, V"]],
    ["Test-Family, Given", ["Test-Family, Given"]],
    ["Test‑Family, Given", ["Test‑Family, Given"]],
    ["O'Test, Given", ["O'Test, Given"]],
    ["O’Test, José", ["O’Test, José"]],
    ["De la Sample, First Middle", ["De la Sample, First Middle"]],
    ["Dr. First Middle Sample", ["Dr. First Middle Sample"]],
    ["Sample, First, Ph.D.", ["Sample, First, Ph.D."]],
    ["First\u00a0Sample", ["First Sample"]],
    ["Sample,\u00a0First", ["Sample, First"]],
    [`${A}\t${B}`, [A, B]],
    [`${A},${B}`, [A, B]],
    [`${A};${B}`, [A, B]],
    [`${A}\n${B}`, [A, B]],
    [`${A} ${B}`, [`${A} ${B}`], bad],
    [`${M}\t${N}`, [M, N]],
    [`${M},${N}`, [M, N]],
    [`${M};${N}`, [M, N]],
    [`${M}\n${N}`, [M, N]],
    [`${M} ${N}`, [`${M} ${N}`], bad],
    [`${A},${M}`, [A, M]],
    [`${M}\t${A}`, [M, A]],
    [`${A} ${M}`, [`${A} ${M}`], bad],
    [`${A}, Family`, [`${A}, Family`], bad],
    [`${M}\tFamily`, [`${M}\tFamily`], bad],
    [`Family, Given;${A}\n${M}`, ["Family, Given", A, M]],
    ["Family, Given, Other, Person", ["Family, Given, Other, Person"]],
    ["First Person,\tSecond Person", ["First Person,\tSecond Person"], bad],
    ["First Person\tSecond Person", ["First Person\tSecond Person"], bad],
    [`${A}\t\t${B}`, [`${A}\t\t${B}`], bad],
    [`${A},,${B}`, [`${A},,${B}`], bad],
    [`${A},${B},`, [`${A},${B},`], bad],
    [`${A},${B}\t`, [A, B]],
    [`${A};;${B};`, [A, B]],
    [`${A}\r\n${B}\r\n`, [A, B]],
    [`${A}\u00a0${B}`, [`${A}\u00a0${B}`], bad],
    [`${A},\u00a0${B}`, [A, B]],
    [`${A}\n\n${B}, Wrong`, [A, `${B}, Wrong`], "Check row 3"],
    [`${A},${B}\n${C}, Wrong`, [A, B, `${C}, Wrong`], "Check row 2"],
    [`${A},${A}`, [A]],
    [`${M}\t${M}`, [M]],
    [";;;", []],
    ["\t\u00a0", []],
    ["Family, Given, x, x", ["Family, Given, x, x"], "Match needs DOB or SSN; both cannot be x.", "match"],
    [saved.name, [saved.name], null, "saved"],
  ])("previews pasted sample %#", (text, expected, problem, kind) => {
    const preview = previewRunInput(surface, text, kind === "match" ? { mode: "match" } : {}, kind === "saved" ? saved : undefined);
    assert.equal(preview.problem, problem ?? null);
    assert.deepEqual(preview.entries.map(entry => entry.sourceText), expected);
    if (problem) assert.deepEqual(preview.submissions, []);
    else if (kind === "saved") assert.deepEqual(preview.submissions, [saved]);
    else assert.deepEqual(preview.submissions, expected.map(value => ({
      mode: "search", crmCheck: true, keepNonHdh: false, includeCrmDates: true, ...([A, B, C].includes(value) ? { emplId: value } : { name: value }),
    })));
    if (problem?.startsWith("Check")) assert.deepEqual(preview.refusedIndexes, [expected.length - 1]);
  });
  it.each(["10000001, Bad!!, 12", "10000001, 10000", "First Person,\tSecond Person", "Rivera, Ana\n10000001, Chen"])("refuses an ambiguous list in Search: %s", text => {
    const preview = previewRunInput(surface, text);
    assert.equal(preview.problem, `Check row ${text.includes("\n") ? 2 : 1}`);
    assert.deepEqual(preview.submissions, []);
  });
  it("splits clear identifiers in Search without reinterpreting saved input", () => {
    const text = "10000001, 10000002";
    const options = { mode: "search", crmCheck: true, keepNonHdh: false, includeCrmDates: true };
    const original = { ...options, name: text };
    assert.deepEqual(previewRunInput(surface, text).submissions, ["10000001", "10000002"].map(emplId => ({ ...options, emplId })));
    assert.deepEqual(previewRunInput(surface, text, {}, original).submissions, [original]);
  });
  it("merges duplicate Search people and retains selected CRM options", () => {
    const preview = previewRunInput(surface, "10000001; 10000001\nExample, Person", { mode: "search", crmCheck: true, includeCrmDates: true });
    assert.equal(preview.problem, null);
    assert.equal(preview.entries.length, 2);
    assert.deepEqual(preview.submissions, [
      { mode: "search", emplId: "10000001", crmCheck: true, keepNonHdh: false, includeCrmDates: true },
      { mode: "search", name: "Example, Person", crmCheck: true, keepNonHdh: false, includeCrmDates: true },
    ]);
  });
  it("parses Match tuples, keeps SSN out of display identity and refuses missing identifiers", () => {
    const preview = previewRunInput(surface, "Example, Person, x, 902481357; Example, Person, x, 902481357", { mode: "match", crmCheck: false, includeCrmDates: false });
    assert.equal(preview.problem, null);
    assert.deepEqual(preview.submissions, [{ mode: "match", lastName: "Example", firstName: "Person", ssn: "902481357", crmCheck: false, includeCrmDates: false }]);
    assert.deepEqual(preview.entries, [{ index: 0, sourceText: "Example, Person, x, [masked]" }]);
    const rejected = previewRunInput(surface, "Example, Person, x, x", { mode: "match", crmCheck: false, includeCrmDates: false });
    assert.equal(rejected.problem, "Match needs DOB or SSN; both cannot be x.");
    assert.deepEqual(rejected.entries, [{ index: 0, sourceText: "Example, Person, x, x" }]);
    assert.deepEqual(rejected.submissions, []);
  });
  it("parses the declared grammar and merges duplicate identities", () => {
    const search = { mode: "search", crmCheck: true, keepNonHdh: false, includeCrmDates: false } as const;
    const match = { mode: "match", lastName: "Example", crmCheck: false, includeCrmDates: false } as const;
    for (const [mode, text, expected] of [
      ["search", " 10000001 ; 10000001\nExample,  Person;example, person", [{ ...search, emplId: "10000001" }, { ...search, name: "Example, Person" }]],
      ["match", "Example, Person, Middle, 01/15/2000, x; Example, Person, Middle, 01/15/2000, x", [{ ...match, firstName: "Person, Middle", dob: "01/15/2000" }]],
      ["match", "Person Example, x, 902481357", [{ ...match, firstName: "Person", ssn: "902481357" }]],
      ["match", "Example, Person, 01/15/2000, 902481357", [{ ...match, firstName: "Person", dob: "01/15/2000", ssn: "902481357" }]],
    ] as const) {
      assert.deepEqual(previewRunInput(surface, text, { mode, crmCheck: mode === "search", includeCrmDates: false }).submissions, expected);
    }
    assert.deepEqual(previewRunInput(surface, "Example, Person, x, 902-48-1357", { mode: "match" }).submissions, previewRunInput(surface, "Example, Person, x, 902481357", { mode: "match" }).submissions);
    for (const text of ["Example, Person, x, 902 48 1357", "Example, , x, 902481357", "Example, Person, x, x"]) {
      assert.ok(previewRunInput(surface, text, { mode: "match" }).problem);
    }
  });
  it("interprets renamed modes and supplied separators without workflow dispatch", () => {
    assert.ok(surface.typedInput);
    const declaration = structuredClone(surface.typedInput);
    declaration.modes[0].value = "identify";
    declaration.initialMode = "identify";
    for (const control of declaration.controls) control.modes = control.modes.map(mode => mode === "search" ? "identify" : mode);
    const parser = declaration.modes[0].parser; assert.equal(parser.kind, "entries");
    parser.spec.split = { kind: "delimited", delimiters: ["|"] };
    const preview = previewRunInput({ ...surface, typedInput: declaration }, "10000001|10000002", { mode: "identify" });
    assert.equal(preview.problem, null);
    assert.deepEqual(preview.submissions, ["10000001", "10000002"].map(emplId => ({ mode: "identify", emplId, crmCheck: true, keepNonHdh: false, includeCrmDates: true })));
  });
  it("refuses malformed source modes and identity fields and clears dependent options", () => {
    assert.ok(surface.typedInput);
    for (const input of [
      { mode: "unknown" },
      { mode: "match", crmCheck: false, includeCrmDates: false, ssn: "902481357" },
      { mode: "match", crmCheck: false, includeCrmDates: false, lastName: "Example", firstName: "Person" },
      { mode: "match", crmCheck: false, includeCrmDates: false, lastName: "Example", firstName: "Person", ssn: "bad" },
    ]) assert.throws(() => restoreTypedInput(surface.typedInput!, JsonValueSchema.parse(input)));
    assert.deepEqual(changeTypedInput(surface.typedInput, { mode: "search", crmCheck: true, keepNonHdh: true, includeCrmDates: true }, "crmCheck", false), { mode: "search", crmCheck: false, keepNonHdh: true, includeCrmDates: false });
    assert.deepEqual(changeTypedInput(surface.typedInput, { mode: "search", crmCheck: true, keepNonHdh: true, includeCrmDates: true }, "mode", "match"), { mode: "match", crmCheck: false, keepNonHdh: true, includeCrmDates: false });
  });
  it("refuses dates in Match mode or without a CRM check", () => {
    assert.ok(previewRunInput(surface, "Example, Person, 01/15/2000, x", { mode: "match", crmCheck: true, includeCrmDates: true }).problem);
    assert.ok(previewRunInput(surface, "10000001", { mode: "search", crmCheck: false, includeCrmDates: true }).problem);
  });
});

describe("compact input guidance follows the declared parser", () => {
  it("capitalizes Employee IDs and uses Kuali ID without changing parsing", () => {
    for (const [pattern, expected] of [["eid", "Employee IDs"], ["document-number", "Kuali ID"]] as const) {
      const parser = { rules: [{ when: { kind: "pattern" as const, pattern }, emit: "value" }], split: { kind: "whole-text" as const } };
      assert.equal(inputRunFieldLabel(parser), expected);
    }
  });
});

describe("why this dialog cannot start a workflow", () => {
  it("names the modal's own precondition and does not speak for the server", () => {
    const reason = START_DOOR_ABSENCE["no-typed-input"];
    assert.match(reason, /This dialog/u);
    assert.doesNotMatch(reason, /refus|server|not allowed|cannot be started/u);
  });

  it("has exactly one arm, because exactly one precondition exists", () => {

    assert.deepEqual(Object.keys(START_DOOR_ABSENCE), ["no-typed-input"]);
  });
});

describe("a plan outlives no change to the request that shaped it", () => {
  const base: StartRequestShape = {
    workflowId: "person-lookup",
    text: "E1234567",
        dryRun: false,
        browserMode: "headless",
        captureBrowserScreenshots: true,
        priority: "interactive",
    selectedStepKeys: ["searching", "cross-verify", "active-status"],
    stepOmissionDrafts: [{ step: "kronos-timecard", draft: { lastDayWorked: "06/30/2026" } }],
  };

  it("changes when ANY field of the start request changes", () => {

    const moved: readonly [string, StartRequestShape][] = [
      ["workflowId", { ...base, workflowId: "kuali-separation" }],
      ["text", { ...base, text: "E7654321" }],
      ["dryRun", { ...base, dryRun: true }],
      ["browserMode", { ...base, browserMode: "headed" }],
      ["captureBrowserScreenshots", { ...base, captureBrowserScreenshots: false }],
      ["priority", { ...base, priority: "bulk" }],
      ["selectedStepKeys", { ...base, selectedStepKeys: [...base.selectedStepKeys, "crm-dates"] }],

      ["stepOmissionDrafts", { ...base, stepOmissionDrafts: [{ step: "kronos-timecard", draft: { lastDayWorked: "07/31/2026" } }] }],
    ];

    assert.deepEqual(
      moved.map(([field]) => field).sort(),
      Object.keys(base).sort(),
      "a field of the start request has no case above",
    );
    for (const [field, next] of moved) {
      assert.notEqual(
        startRequestFingerprint(next),
        startRequestFingerprint(base),
        `changing ${field} left the plan's fingerprint standing`,
      );
    }
  });

});

describe("run-control rail numbers match the drawn groups", () => {
  it("draws no Safety group at all for a workflow that declares no dry run", () => {

    assert.deepEqual(
      runControlGroups(false).map((group) => group.key),
      ["queue"],
    );
    assert.deepEqual(
      runControlGroups(true).map((group) => group.key),
      ["queue", "safety"],
    );
  });

  it("draws no Destination group", () => {
    for (const supportsDryRun of [false, true]) {
      assert.ok(
        runControlGroups(supportsDryRun).every((group) => group.title !== "Destination"),
        `Destination survived with supportsDryRun=${String(supportsDryRun)}`,
      );
    }
  });

  it("leaves no gap in the reading path, in either shape", () => {

    for (const supportsDryRun of [false, true]) {
      const groups = runControlGroups(supportsDryRun);
      assert.deepEqual(
        groups.map((group) => group.step),
        groups.map((_, index) => String(index + 1).padStart(2, "0")),
        `numbering with supportsDryRun=${String(supportsDryRun)}`,
      );
    }
  });

  it("gives every drawn group a title and a description", () => {
    for (const group of runControlGroups(true)) {
      assert.ok(group.title.trim().length > 0, `${group.key} has no title`);
      assert.ok(group.description.trim().length > 0, `${group.key} has no description`);
    }
  });
});

describe("explicit unchosen typed mode", () => {
  const surface = DESCRIPTORS.find(workflow => workflow.id === "onboarding")?.surfaces.inputRun;
  assert.ok(surface?.typedInput);
  const declaration = surface.typedInput;
  it("keeps null unchosen while preserving existing string defaults", () => {
    assert.equal(declaration.initialMode, null);
    assert.deepEqual(typedInputDefaults(declaration), {});
    assert.equal(typedInputMode(declaration, {}), undefined);
    assert.equal(typedControlAvailable(declaration, {}, "unavailable"), false);
    assert.match(previewRunInput(surface, "hire@example.test").problem ?? "", /Choose Hire mode/u);
    const ordinary = DESCRIPTORS.find(workflow => workflow.id === "person-lookup")?.surfaces.inputRun?.typedInput;
    assert.ok(ordinary);
    assert.equal(typedInputDefaults(ordinary).mode, "search");
    assert.equal(typedInputMode(ordinary, {})?.value, "search");
  });
  it("uses declared explicit modes and refuses missing/invalid source modes", () => {
    assert.deepEqual(previewRunInput(surface, "hire@example.test", { mode: "rehire" }).submissions, [{ email: "hire@example.test", mode: "rehire" }]);
    assert.deepEqual(changeTypedInput(declaration, {}, "mode", "new-hire"), { mode: "new-hire" });
    assert.throws(() => restoreTypedInput(declaration, { email: "hire@example.test" }), /no mode/u);
    assert.throws(() => restoreTypedInput(declaration, { email: "hire@example.test", mode: "unknown" }), /Undeclared/u);
  });
});

describe("Separations launch input", () => {
  const surface = DESCRIPTORS.find(workflow => workflow.id === "separations")?.surfaces.inputRun;
  assert.ok(surface);
  it("removes duplicate IDs", () => {
    const preview = previewRunInput(surface, "1234567; 1234567; 7654321");
    assert.equal(preview.problem, null);
    assert.equal(preview.entries.length, 2);
    assert.deepEqual(preview.entries.map(entry => entry.index), [0, 1]);
  });
  it("marks only the invalid entry", () => {
    const preview = previewRunInput(surface, "1234567; nope; 7654321");
    assert.notEqual(preview.problem, null);
    assert.deepEqual(preview.refusedIndexes, [1]);
  });
});

describe("planRefusalNotice", () => {
  const refused = (code: string) => [{ entry: 1, code, message: "" }] as unknown as Parameters<typeof planRefusalNotice>[0];
  it("sends a rerun with a protected input or no dry run to Start run", () => {
    assert.equal(planRefusalNotice(refused("input-invalid"), undefined, true)?.sentence, "The original input cannot be reused; use Start run.");
    assert.equal(planRefusalNotice(refused("dry-run-unsupported"), undefined, true)?.sentence, "Dry run is unavailable, use Start run for a live run");
    assert.equal(planRefusalNotice(refused("input-invalid"))?.sentence, "Cannot use this item");
    assert.equal(planRefusalNotice(refused("dry-run-unsupported"))?.sentence, "Dry run is unavailable for this workflow");
  });
  it("leaves a failed check to its row in Checks, and names the served reason otherwise", () => {
    const message = "The worker pool is paused.";
    const served = [{ entry: 1, code: "preflight-failed", message }] as unknown as Parameters<typeof planRefusalNotice>[0];
    assert.equal(planRefusalNotice(served, undefined, false, true), null);
    assert.equal(planRefusalNotice(served)?.sentence, "The worker pool is paused");
    const unavailable = [{ entry: 1, code: "capability-unavailable", message }] as unknown as Parameters<typeof planRefusalNotice>[0];
    assert.equal(planRefusalNotice(unavailable, undefined, false, true)?.sentence, "The worker pool is paused");
  });
  it("leaves the other codes the same on rerun", () => {
    for (const code of ["preflight-failed", "other"]) assert.deepEqual(planRefusalNotice(refused(code), undefined, true), planRefusalNotice(refused(code)));
  });
});

it.each([
  { modes: [], held: true },
  { modes: ["rehire", "rehire"], held: false },
  { modes: ["new-hire", "rehire"], held: true },
  { modes: ["rehire", "new-hire"], held: true },
  { modes: ["rehire", undefined], held: true },
])("checks the whole batch before offering live for $modes", ({ modes, held }) => {
  const hold = { state: "preview-only", supportsDryRun: true, liveInputMode: "rehire", reason: "Unverified", stopPoint: "Before Save" } as const;
  assert.equal(launchHoldFor(hold, modes.map(mode => ({ mode })), null), held ? hold : undefined);
});
