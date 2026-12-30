import type { z } from "zod";
import { ProcessEidCanonicalInput, ProcessEidInput, ProcessEidCanonicalValue } from "../../models/workflows/process-eid/input.js";
import { bindProcessEidRoster } from "../../rules/process-eid/roster.js";
import { StandaloneOcrCanonicalInput, StandaloneOcrInput, standaloneOcrChild } from "../../models/workflows/standalone-ocr/input.js";
import type { SchemaBoundCanonicalValue } from "../../models/validation/schema-bound-value.js";
import { WorkbookLibraryError } from "../workbooks/workbook-library-error.js";
import { OnboardingCanonicalInput, OnboardingCanonicalValueSchema, OnboardingInput } from "../../models/workflows/onboarding/input.js";
import { bindOnboardingRosterSources } from "../../rules/onboarding/roster.js";
import { OcrInputSchema } from "../../models/workflows/ocr/input.js";
import { EmergencyContactCanonicalInput, EmergencyContactInputSchema, emergencyContactOcrInput } from "../../models/workflows/emergency-contact/input.js";
import { bindOcrRoster } from "../../rules/spreadsheets/ocr-roster.js";
import { readsRosterSelection } from "../../workflow-kit/validation/row-selection.js";

const onboardingInputBinding = Object.freeze({
  sourceToIngress(source: unknown) {
    const { roster: _roster, ...input } = OnboardingCanonicalValueSchema.parse(source);
    return OnboardingInput.parse(input);
  },
  assertSubmission(input: unknown) {
    if (input !== null && typeof input === "object" && Object.hasOwn(input, "roster")) {
      throw new Error("Onboarding roster values are captured by Relay; caller-supplied roster input is invalid");
    }
  },
  bind(input: unknown, references: readonly SchemaBoundCanonicalValue[] | undefined, capturedAt: string) {
    if (input === null || typeof input !== "object" || Array.isArray(input)) throw new WorkbookLibraryError("WORKBOOK_INVALID");
    const email = OnboardingInput.shape.email.parse(Reflect.get(input, "email"));
    if (references === undefined || references.length === 0) throw new WorkbookLibraryError("WORKBOOK_INVALID");
    return { ...input, email, roster: bindOnboardingRosterSources(references, email, capturedAt).roster };
  },
});
const rosterInputBinding = Object.freeze({
  sourceToIngress(source: unknown) {
    if (source === null || typeof source !== "object" || Array.isArray(source)) throw new WorkbookLibraryError("WORKBOOK_INVALID");
    return { ...source, roster: null, rosterChoice: "not-required" };
  },
  assertSubmission(input: unknown) {
    if (input !== null && typeof input === "object" && (Reflect.get(input, "roster") != null
      || Object.hasOwn(input, "rosterChoice") && Reflect.get(input, "rosterChoice") !== "not-required")) {
      throw new Error("OCR roster values are captured by Relay; caller-supplied roster input is invalid");
    }
  },
  bind(input: unknown, references: readonly SchemaBoundCanonicalValue[] | undefined, capturedAt: string) {
    if (input === null || typeof input !== "object" || Array.isArray(input) || references === undefined) throw new WorkbookLibraryError("WORKBOOK_INVALID");
    const { roster, conflicts } = bindOcrRoster(references, capturedAt);
    return { ...input, roster, rosterChoice: conflicts.size === 0 ? "not-required" : "required" };
  },
});
const processEidInputBinding = Object.freeze({
  sourceToIngress(source: unknown) {
    const { roster: _roster, ...input } = ProcessEidCanonicalValue.parse(source);
    return ProcessEidInput.parse(input);
  },
  assertSubmission(input: unknown) {
    if (input !== null && typeof input === "object" && Object.hasOwn(input, "roster")) throw new Error("Process EID roster values are captured by Relay");
  },
  bind(input: unknown, references: readonly SchemaBoundCanonicalValue[] | undefined) {
    const parsed = ProcessEidInput.parse(input);
    if (references === undefined) throw new WorkbookLibraryError("WORKBOOK_INVALID");
    return { ...parsed, roster: bindProcessEidRoster(references) };
  },
});
const standaloneOcrInputBinding = Object.freeze({
  ...rosterInputBinding,
  bind(input: unknown, references: readonly SchemaBoundCanonicalValue[] | undefined, capturedAt: string) {
    const parsed = StandaloneOcrInput.parse(input);
    if (parsed.rosterMode === "none" && references === undefined) return parsed;
    return rosterInputBinding.bind(parsed, references, capturedAt);
  },
});
interface WorkbookInputBinding {
  sourceToIngress?(this: void, source: unknown): unknown;
  assertSubmission(input: unknown): void;
  bind(input: unknown, references: readonly SchemaBoundCanonicalValue[] | undefined, capturedAt: string): unknown;
}

export function workbookInputBinding(canonicalInput: z.ZodType): WorkbookInputBinding | undefined {
  if (canonicalInput === ProcessEidCanonicalInput) return processEidInputBinding;
  if (canonicalInput === OnboardingCanonicalInput) return onboardingInputBinding;
  if (canonicalInput === StandaloneOcrCanonicalInput) return standaloneOcrInputBinding;
  return readsRosterSelection(canonicalInput) ? rosterInputBinding : undefined;
}

export function workbookStartChildInput(parent: object, child: object, input: unknown) {
  if (child !== OcrInputSchema) return undefined;
  if (parent === StandaloneOcrCanonicalInput) return standaloneOcrChild(StandaloneOcrInput.parse(input));
  if (parent !== EmergencyContactCanonicalInput) return undefined;
  return { ...emergencyContactOcrInput(EmergencyContactInputSchema.parse(input)), roster: null };
}
