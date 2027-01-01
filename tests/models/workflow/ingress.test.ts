import { KualiDocumentNumberSchema } from "../../../src/models/ui/kuali-document-identity.js";
import { emergencyContactModule, separationsDescriptor } from "../../support/helpers/registered-workflows.js";
import { workflowDryRunSupport } from "../../../src/workflow-kit/workflow.js";
import { default as assert } from "node:assert/strict";
import { describe, it } from "vitest";
import * as ingress from "../../../src/models/workflow/ingress.js";
import {
  ENTRY_PATTERNS, ENTRY_PATTERN_NOUNS,
  InputParserSpecSchema, type InputRunExample, InputRunSurfaceSchema, SurfaceValueSchema, UploadRunSurfaceSchema,
  inputRunParserLabel, inputRunSeparatorLabel, inputRunValueNoun,
  parseInputRunText, parseTypedDate, renderTextTemplate, toRawSubmission,
} from "../../../src/models/workflow/ingress.js";
import { personLookupDescriptor } from "../../support/helpers/registered-workflows.js";
import { z } from "zod";
import { defineCanonicalInput } from "../../../src/models/workflow/canonical-input.js";
import { STANDARD_WORKFLOW_ACTIONS } from "../../../src/models/workflow/presentation.js";
import { EidSchema, FingerprintSchema } from "../../../src/rules/identity/ids.js";
import { flow as flow_m1 } from "../../../src/workflow-kit/flow.js";
import { defineWorkflowDescriptor } from "../../../src/workflow-kit/workflow.js";
import { FixtureReadReceipt } from "../../support/fixtures/descriptor-fixtures.js";

{

const PARSER = InputParserSpecSchema.parse({
  split: { kind: "delimited", delimiters: [";", "\n"] },
  rules: [
    { when: { kind: "pattern", pattern: "eid" }, emit: "emplId" },
    { when: { kind: "otherwise" }, emit: "name" },
  ],
  constants: [{ field: "keepNonHdh", value: { kind: "boolean", value: false } }],
});

describe("run-surface ingress", () => {
  it.each(["UploadedFileSchema", "resolveUploadFields", "assertFileAccepted"])(
    "does not export the unused upload declaration %s",
    (name) => assert.equal(Object.hasOwn(ingress, name), false),
  );
  it("retains a declared workbook row source for a parser-emitted field", () => {
    const surface = { placeholder: "Employee IDs", parser: PARSER };
    assert.equal(SurfaceValueSchema.safeParse({ kind: "boolean", value: false, runtime: true }).success, false);
    const workbookRows = { typeId: "employee-roster", inputField: "emplId" };
    assert.deepEqual(InputRunSurfaceSchema.parse({ ...surface, workbookRows }), { ...surface, workbookRows });
    assert.deepEqual(InputRunSurfaceSchema.parse(surface), surface);
  });
  it("refuses malformed workbook row declarations and fields the parser does not emit", () => {
    const surface = { placeholder: "Employee IDs", parser: PARSER };
    for (const workbookRows of [
      { typeId: "", inputField: "emplId" }, { typeId: " \t\n", inputField: "emplId" },
      { typeId: 1, inputField: "emplId" }, { typeId: "employee-roster", inputField: "employee_id" },
      { typeId: "employee-roster" }, { typeId: "employee-roster", inputField: "emplId", sheetId: "people" },
      { typeId: "employee-roster", inputField: "email" }, { typeId: "employee-roster", inputField: "keepNonHdh" },
    ]) assert.throws(() => InputRunSurfaceSchema.parse({ ...surface, workbookRows }));
  });
  it("splits typed text into one entry per intended run and classifies each", () => {
    const entries = parseInputRunText(PARSER, " 10873698 ; Sampleworker, Casefixture\n10101010 ");
    assert.deepEqual(entries.map((entry) => entry.sourceText), [
      "10873698",
      "Sampleworker, Casefixture",
      "10101010",
    ]);
    assert.deepEqual(entries.map((entry) => entry.fields[0].field), ["emplId", "name", "emplId"]);

    for (const entry of entries) {
      assert.equal(toRawSubmission(entry).keepNonHdh, false);
      assert.deepEqual(entry.fields[1], { field: "keepNonHdh", value: { kind: "boolean", value: false } });
    }
  });
  it("fails loud on empty text and on an entry no rule claims", () => {
    assert.throws(() => parseInputRunText(PARSER, "   \n ; "), /contained no entries to run/);
    const eidOnly = InputParserSpecSchema.parse({
      split: { kind: "delimited", delimiters: [";"] },
      rules: [{ when: { kind: "pattern", pattern: "eid" }, emit: "emplId" }],
    });

    assert.throws(() => parseInputRunText(eidOnly, "10873698; Sampleworker"), /matched no parser rule/);
  });
  it("hands the caller a raw submission the workflow's own schema then parses", () => {
    const [entry] = parseInputRunText(PARSER, "10873698");
    const submission = toRawSubmission(entry);
    assert.deepEqual(submission, { emplId: "10873698", keepNonHdh: false });

    assert.deepEqual(personLookupDescriptor.input.parse(submission), {
      mode: "search", crmCheck: true,
      emplId: "10873698",
      keepNonHdh: false,
      includeCrmDates: false,
    });
  });
  it("treats whole-text parsing as a single entry", () => {
    const whole = InputParserSpecSchema.parse({
      split: { kind: "whole-text" },
      rules: [{ when: { kind: "otherwise" }, emit: "name" }],
    });
    assert.deepEqual(
      parseInputRunText(whole, "  Sampleworker, Casefixture; and a note  ").map((entry) => entry.sourceText),
      ["Sampleworker, Casefixture; and a note"],
    );
  });
  it("renders a template and refuses to render a missing field blank", () => {
    assert.throws(() => renderTextTemplate({ segments: [{ kind: "field", field: "missing" }] }, []), /missing/u);
    const template = {
      segments: [
        { kind: "literal" as const, text: "Queued " },
        { kind: "count" as const, field: "pages", singular: "page", plural: "pages" },
        { kind: "literal" as const, text: " for " },
        { kind: "field" as const, field: "documentName" },
      ],
    };
    assert.equal(
      renderTextTemplate(template, [
        { field: "pages", value: { kind: "count", value: 1 } },
        { field: "documentName", value: { kind: "text", text: "packet.pdf" } },
      ]),
      "Queued 1 page for packet.pdf",
    );
    assert.equal(
      renderTextTemplate(template, [
        { field: "pages", value: { kind: "count", value: 3 } },
        { field: "documentName", value: { kind: "text", text: "packet.pdf" } },
      ]),
      "Queued 3 pages for packet.pdf",
    );
    assert.throws(
      () => renderTextTemplate(template, [{ field: "pages", value: { kind: "count", value: 1 } }]),
      /references field "documentName", which the surface did not supply/,
    );
    assert.throws(
      () => renderTextTemplate(template, [
        { field: "pages", value: { kind: "text", text: "3" } },
        { field: "documentName", value: { kind: "text", text: "packet.pdf" } },
      ]),
      /count segment "pages" received a text value/,
    );
  });
});
}

{

const parser = (spec: unknown) => InputParserSpecSchema.parse(spec);

describe("the parser, described to the operator", () => {
  it("legends exactly the closed pattern vocabulary — no arm without words, no words without an arm", () => {
    for (const value of ["12", "123", "12345678", "123456789", "12a"]) {
      assert.equal(ENTRY_PATTERNS["document-number"].test(value), KualiDocumentNumberSchema.safeParse(value).success);
    }
    assert.deepEqual(
      Object.keys(ENTRY_PATTERN_NOUNS).sort(),
      Object.keys(ENTRY_PATTERNS).sort(),
    );
  });
  it("names the values a box accepts, and says 'entries' when the spec claims nothing", () => {
    assert.equal(
      inputRunValueNoun(parser({
        split: { kind: "delimited", delimiters: [";"] },
        rules: [
          { when: { kind: "pattern", pattern: "eid" }, emit: "emplId" },
          { when: { kind: "otherwise" }, emit: "name" },
        ],
      })),
      "employee IDs",
    );
    assert.equal(
      inputRunValueNoun(parser({
        split: { kind: "delimited", delimiters: [","] },
        rules: [
          { when: { kind: "pattern", pattern: "eid" }, emit: "emplId" },
          { when: { kind: "pattern", pattern: "email" }, emit: "email" },
          { when: { kind: "pattern", pattern: "digits" }, emit: "docId" },
        ],
      })),
      "employee IDs, email addresses or numbers",
    );
    assert.equal(
      inputRunValueNoun(parser({
        split: { kind: "whole-text" },
        rules: [{ when: { kind: "otherwise" }, emit: "note" }],
      })),
      "entries",
    );
  });
  it("says how the box splits, including the arm where it does not", () => {
    assert.equal(
      inputRunSeparatorLabel(parser({
        split: { kind: "delimited", delimiters: [";", "\n"] },
        rules: [{ when: { kind: "otherwise" }, emit: "name" }],
      })),
      "separated by “;” or a new line",
    );
    assert.equal(
      inputRunSeparatorLabel(parser({
        split: { kind: "whole-text" },
        rules: [{ when: { kind: "otherwise" }, emit: "note" }],
      })),
      "the whole box is one entry",
    );
  });
  it("states the rules — and the two fallbacks are genuinely different promises", () => {
    assert.equal(
      inputRunParserLabel(parser({
        split: { kind: "delimited", delimiters: [";"] },
        rules: [
          { when: { kind: "pattern", pattern: "eid" }, emit: "emplId" },
          { when: { kind: "otherwise" }, emit: "name" },
        ],
      })),
      "An employee ID is eight digits beginning 10; anything else is taken exactly as typed.",
    );

    assert.equal(
      inputRunParserLabel(parser({
        split: { kind: "delimited", delimiters: [";"] },
        rules: [{ when: { kind: "pattern", pattern: "eid" }, emit: "emplId" }],
      })),
      "An employee ID is eight digits beginning 10; an entry matching none of these refuses the whole box, "
      + "and nothing is started.",
    );
  });
  it("describes the registered person-lookup surface with no workflow-specific prose anywhere", () => {
    const surface = InputRunSurfaceSchema.parse(personLookupDescriptor.surfaces.inputRun);
    assert.equal(inputRunValueNoun(surface.parser), "employee IDs");
    assert.equal(inputRunSeparatorLabel(surface.parser), "separated by “;” or a new line");
    assert.equal(
      inputRunParserLabel(surface.parser),
      "An employee ID is eight digits beginning 10; anything else is taken exactly as typed.",
    );
  });
});

describe("a declared input-run example", () => {
  const Input = z.union([
    z.strictObject({ emplId: EidSchema, keepNonHdh: z.boolean().default(false) }),
    z.strictObject({ note: z.string().min(3), keepNonHdh: z.boolean().default(false) }),
  ]);
  const CanonicalInput = defineCanonicalInput(
    Input,
    z.union([
      z.strictObject({ emplId: EidSchema, keepNonHdh: z.boolean() }),
      z.strictObject({ note: z.string().min(3), keepNonHdh: z.boolean() }),
    ]),
    [{ emplId: "10800000", keepNonHdh: false }, { note: "note", keepNonHdh: false }],
  );

  const descriptorWith = (examples: InputRunExample[] | undefined) =>
    () => defineWorkflowDescriptor({
      id: "example-fixture",
      version: 1,
      contractFingerprint: FingerprintSchema.parse("b".repeat(64)),
      code: "ex",
      label: "Example Fixture",
      icon: "ShieldCheck",
      category: "operations",
      canonicalInput: CanonicalInput,
      inputSubject: "eid",
      surface: { shape: "single" },
      enqueue: "reject-active",
      actions: STANDARD_WORKFLOW_ACTIONS,
      surfaces: {
        inputRun: {
          placeholder: "Enter EIDs, semicolon-separated",
          parser: {
            split: { kind: "delimited", delimiters: [";"] },
            rules: [
              { when: { kind: "pattern", pattern: "eid" }, emit: "emplId" },
              { when: { kind: "otherwise" }, emit: "note" },
            ],
            constants: [{ field: "keepNonHdh", value: { kind: "boolean", value: false } }],
          },
          ...(examples === undefined ? {} : { examples }),
        },
      },
      details: [],
      identity: { matchKey: (input) => ("emplId" in input ? `eid:${input.emplId}` : `note:${input.note}`) },
      presentation: { title: () => "Example fixture" },
      scenarios: ["ucpath/person-org-happy"],
      flow: flow_m1(Input)
        .step("probe", FixtureReadReceipt, {
          dependsOn: [],
          replay: "checkpoint",
          bind: ({ input }) => ({ eid: "emplId" in input ? input.emplId : "10800000" }),
        })
        .build({
          schema: z.strictObject({ present: z.boolean() }),
          dependsOn: ["probe"],
          derive: ({ outputs }) => ({ present: outputs.probe.present }),
        }),
    });
  it("accepts an example that parses and satisfies the workflow's own input schema", () => {
    assert.doesNotThrow(descriptorWith([
      { key: "one", label: "One EID", text: "10800000", note: "the ordinary case" },
      { key: "two", label: "Two", text: "10800000; 10800001", note: "two runs from one box" },
    ]));
  });
  it("REFUSES an example the surface's own parser cannot split — at module load", () => {
    assert.throws(
      descriptorWith([{ key: "blank", label: "Blank", text: "  ;  ", note: "nothing at all" }]),
      /input-run example "blank" does not parse under this surface's own parser/u,
    );
  });
  it("REFUSES an example the workflow's own input schema will not accept", () => {
    assert.throws(descriptorWith([{ key: "third", label: "Three", text: "10800000; abc; x", note: "last" }]), /entry 3/u);

    assert.throws(
      descriptorWith([{ key: "empty-note", label: "Bad", text: "10800000; x", note: "n" }]),
      /input-run example "empty-note" entry 2 \("x"\) is refused by this workflow's own input schema/u,
    );
  });
  it("REFUSES two examples sharing one key, and accepts a surface declaring none", () => {
    assert.throws(
      descriptorWith([
        { key: "one", label: "A", text: "10800000", note: "n" },
        { key: "one", label: "B", text: "10800001", note: "n" },
      ]),
      /input-run example keys/u,
    );
    assert.doesNotThrow(descriptorWith(undefined));
  });
  it("proves the registered person-lookup examples the same way the factory did", () => {
    const surface = InputRunSurfaceSchema.parse(personLookupDescriptor.surfaces.inputRun);
    assert.deepEqual(
      (surface.examples ?? []).map((example) => example.key),
      ["one-eid"],
    );
  });
});

describe("typed input controls", () => {
  const EID_PARSER = { split: { kind: "delimited", delimiters: [",", "\n"] }, rules: [{ when: { kind: "pattern", pattern: "eid" }, emit: "emplId" }] };
  const mode = (value: string) => ({ value, label: "Employee IDs", inputLabel: "Employee IDs", placeholder: "10000001",
    defaults: [], parser: { kind: "entries", spec: EID_PARSER }, display: { kind: "first-present", fields: ["emplId"] }, identityFields: ["emplId"] });
  const dateControl = { kind: "date", field: "effectiveDate", label: "Effective date", placement: "input", modes: ["eids"], requires: [],
    required: true, refusal: "Choose a valid effective date." };
  const surface = (controls: readonly unknown[], extra: Record<string, unknown> = {}) => ({ placeholder: "10000001", parser: EID_PARSER,
    typedInput: { modeField: "mode", modeLabel: "Input", initialMode: "eids", description: "Each ID starts one run.", modes: [mode("eids")], controls, ...extra } });
  it("accepts a date control with its label, required flag and refusal, beside an unchanged boolean control", () => {
    const parsed = InputRunSurfaceSchema.parse(surface([dateControl,
      { field: "crmCheck", label: "CRM check", placement: "input", modes: ["eids"], requires: [] }]));
    assert.deepEqual(parsed.typedInput?.controls, [dateControl,
      { field: "crmCheck", label: "CRM check", placement: "input", modes: ["eids"], requires: [] }]);
  });

  it.each([
    ["an unknown kind", { ...dateControl, kind: "time" }],
    ["a date control without its refusal", { ...dateControl, refusal: undefined }],
    ["a date control without its required flag", { ...dateControl, required: undefined }],
    ["a date control placed on a step", { ...dateControl, placement: "step" }],
  ])("refuses %s", (_name, control) => {
    assert.equal(InputRunSurfaceSchema.safeParse(surface([control])).success, false);
  });
  it("keeps the mode out of submissions only for a surface with exactly one mode", () => {
    assert.equal(InputRunSurfaceSchema.parse(surface([dateControl], { submitsMode: false })).typedInput?.submitsMode, false);
    assert.equal(InputRunSurfaceSchema.safeParse(surface([dateControl], { submitsMode: false, modes: [mode("eids"), mode("names")] })).success, false);
    assert.equal(InputRunSurfaceSchema.safeParse(surface([dateControl], { submitsMode: true })).success, false);
  });

  it.each([
    ["08/03/2026", "2026-08-03"],
    ["02/29/2028", "2028-02-29"],
    ["01/01/1000", "1000-01-01"],
  ])("reads the typed date %s as %s", (text, iso) => {
    assert.equal(parseTypedDate(text), iso);
  });

  it.each(["", "8/3/2026", "2026-08-03", "02/30/2026", "02/29/2026", "04/31/2028", "13/01/2026", " 08/03/2026", "08/03/0020", "12/31/0999"])("refuses the typed date %j", (text) => {
    assert.equal(parseTypedDate(text), undefined);
  });
});
}

describe("PDF start declarations", () => {
  const surface = { title: { segments: [{ kind: "literal", text: "PDFs" }] }, fields: [], successMessage: { segments: [{ kind: "literal", text: "Queued" }] },
    accepts: [{ mediaType: "application/pdf", extensions: [".pdf"], maxBytes: 1_000_000 }] };
  const batch = { documentsField: "documents", asOfField: "asOf", reviewerField: "reviewerName" };
  const single = { documentField: "document", fileNameField: "fileName", readingIdField: "readingId", fixed: { reading: { kind: "subscription" } } };
  it("accepts the batch declaration and the per-document declaration, and nothing mixed", () => {
    assert.ok(UploadRunSurfaceSchema.safeParse({ ...surface, pdfInput: batch }).success);
    assert.ok(UploadRunSurfaceSchema.safeParse({ ...surface, pdfInput: single }).success);
    assert.ok(!UploadRunSurfaceSchema.safeParse({ ...surface, pdfInput: { ...batch, ...single } }).success);
    assert.ok(!UploadRunSurfaceSchema.safeParse({ ...surface, pdfInput: { documentField: "document" } }).success);
  });
});

it("derives input preview support from registered graphs", () => {
  for (const descriptor of [personLookupDescriptor, separationsDescriptor]) {
    assert.equal(descriptor.surfaces.inputRun?.supportsDryRun, workflowDryRunSupport(descriptor).state === "supported");
  }
});

it("projects the upload preview boundary", () => {
  const descriptor = emergencyContactModule.descriptor;
  const support = workflowDryRunSupport(descriptor);
  assert.equal(descriptor.surfaces.uploadRun?.supportsDryRun, false);
  assert.ok(support.state === "supported" && "firstDelegationNodeId" in support);
});
