import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { it } from "vitest";
import { PanelKindSchema } from "../../../src/models/dashboard/primitives.js";
import { sectionsForPanelKind } from "../../../src/models/dashboard/run-detail.js";

it("keeps the Run Detail wire's public exports", () => {
  const path = fileURLToPath(new URL("../../../src/models/dashboard/run-detail.ts", import.meta.url));
  // The runtime namespace omits type-only exports.
  const program = ts.createProgram([path], {
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    noLib: true,
    types: [],
  });
  const source = program.getSourceFile(path);
  assert.ok(source);
  const checker = program.getTypeChecker();
  const moduleSymbol = checker.getSymbolAtLocation(source);
  assert.ok(moduleSymbol);
  assert.deepEqual(checker.getExportsOfModule(moduleSymbol).map(symbol => symbol.name).sort(), [
    "CaptureListSchema",
    "ContextDataSectionSchema",
    "ContextDataSectionWire",
    "ContextSummaryWireSchema",
    "DryRunPreviewWireSchema",
    "FailureDetailWire",
    "FailureDetailWireSchema",
    "GateDecisionWireSchema",
    "IdentityGateDetailWire",
    "IdentityGateDetailWireSchema",
    "IdentityGateOptionWireSchema",
    "LogPageCursorSchema",
    "LogRowWire",
    "LogRowWireSchema",
    "NativeRunEventWire",
    "NativeRunEventWireSchema",
    "NotePageSchema",
    "NoteWireSchema",
    "ObservedLogRowWireSchema",
    "OcrCommandResultWireSchema",
    "OutcomeWireSchema",
    "ParkedWriteDetailWire",
    "ParkedWriteDetailWireSchema",
    "ParkedWriteSubjectEvidenceSchema",
    "ParkedWriteSubjectWireSchema",
    "PeopleMemberWireSchema",
    "PeoplePageSchema",
    "ProofContractWire",
    "ProofContractWireSchema",
    "ProofFieldWire",
    "ProofFieldWireSchema",
    "ReviewPage",
    "ReviewPageSchema",
    "ReviewRecordWireSchema",
    "RunCaptureArtifactWire",
    "RunCaptureArtifactWireSchema",
    "RunCaptureAvailabilityWire",
    "RunCaptureAvailabilityWireSchema",
    "RunCaptureOriginWireSchema",
    "RunDetailSectionResponse",
    "RunDetailSectionResponseSchema",
    "RunDetailWire",
    "RunDetailWireSchema",
    "RunIdentityWireSchema",
    "RunLogSearchQuerySchema",
    "RunLogSearchResponse",
    "RunLogSearchResponseSchema",
    "RunWorkbookReferenceChoiceWire",
    "RunWorkbookReferenceChoiceWireSchema",
    "RunWorkbookWritesWire",
    "RunWorkbookWritesWireSchema",
    "TimelineDuration",
    "TimelineDurationSchema",
    "TimelineEventWireSchema",
    "TimelineNotRunReasonSchema",
    "TimelineReplaySourceSchema",
    "TimelineStepMemberWireSchema",
    "TimelineStepWire",
    "TimelineStepWireSchema",
    "TimelineTypedValuesWire",
    "TimelineTypedValuesWireSchema",
    "TimelineUsesTypedWire",
    "TimelineUsesTypedWireSchema",
    "TimelineWireSchema",
    "TypedValueMark",
    "TypedValueMarkSchema",
    "WorkbookReferenceRowCandidateWireSchema",
    "sectionsForPanelKind",
    "timelineEventDuration",
    "usesTypedLine",
  ]);
});

it("advertises the expected sections for every panel kind", () => {
  const sharedSections = [
    "context-data", "context-evidence", "context-attempts", "failure", "captures",
    "parked-write", "identity-gate", "workbook-writes",
  ];
  const runSections = ["logs", "receipt", ...sharedSections];
  const expected = {
    run: runSections,
    member: runSections,
    review: ["logs", "receipt", "review", ...sharedSections],
    group: ["logs", "receipt", "people", ...sharedSections],
  } satisfies Record<(typeof PanelKindSchema.options)[number], readonly string[]>;

  assert.deepEqual([...PanelKindSchema.options].sort(), Object.keys(expected).sort());
  for (const kind of PanelKindSchema.options) {
    assert.deepEqual(sectionsForPanelKind(kind), expected[kind], kind);
  }
});
