import { historicalWorkbookSelection } from "../../../models/dashboard/workbooks-historical.js";
import type { AnyWorkflowDescriptor } from "../../../workflow-kit/workflow.js";
import { readProfileIdentity } from "../../../models/config/secrets.js";
import type { ProfileIdentity } from "../../../models/profiles/profile-identity.js";
import { canonicalJsonStringify, JsonValueSchema, type JsonValue } from "../../../rules/validation/canonical-json.js";
import { PositiveIntSchema } from "../../../rules/identity/ids.js";
import { PROFILE_INITIALS_INPUT_PATH, ProtectedInputBindingsSchema, protectedDeclarationPaths, protectedInputBindings, type ProtectedInputBinding } from "../../../models/write-safety/protected-input.js";
import type { SchemaBoundCanonicalValue } from "../../../models/validation/schema-bound-value.js";
import { projectFailureDisplay } from "../../../models/dashboard/failure-display.js";
import { ErrorCodeSchema } from "../../../rules/identity/ids.js";
import type { ProtectedSecretSource } from "../../../models/config/secrets.js";
import { ProfileInitialsSchema } from "../../../models/profiles/profile.js";
import type { RunInputStorage } from "../../../models/run/record.js";
import { OnboardingCanonicalValueSchema } from "../../../models/workflows/onboarding/input.js";
import { ONBOARDING_ROSTER_TYPE_ID } from "../../../models/workflows/onboarding/roster.js";
import { WorkStudyInput } from "../../../models/workflows/work-study/input.js";
import { parseCurrentRunWorkbookReference, parseRunWorkbookReference } from "../../../models/dashboard/workbooks.js";
import { redactValue, type RedactedFieldSchema } from "../../../rules/redaction/redaction.js";
import type { z } from "zod";

type CanaryEvidenceField = z.input<typeof RedactedFieldSchema>;

const foldText = (text: string) => text.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();
const withoutSeparators = (text: string) => foldText(text).replace(/[^\p{L}\p{N}]+/gu, "");
const nameWords = (name: string) => foldText(name).match(/[\p{L}\p{N}]+/gu) ?? [];

function containsPrivateValue(value: unknown, privateValues: readonly string[]): boolean {
  if (typeof value === "string") {
    const normalized = withoutSeparators(value);
    return privateValues.some(secret => normalized.includes(secret));
  }
  return value !== null && typeof value === "object" && Object.values(value).some((child: unknown) =>
    containsPrivateValue(child, privateValues));
}

export function hasProtectedWorkbookReference(bindings: readonly ProtectedInputBinding[] = []): boolean {
  return bindings.some(binding => binding.name === "onboardingCanaryRosterRow");
}

function collectRosterValues(input: unknown, runInput: RunInputStorage | undefined, privateValues: string[], privateNameWords: Set<string>) {
  const { roster } = OnboardingCanonicalValueSchema.parse(input);
  const binding = roster.state === "resolved" ? roster.row.binding : roster.binding;
  privateValues.push(binding.workbookId, binding.referenceDigest);
  if (roster.state === "resolved") {
    const { sheetId, rowId } = roster.row.binding;
    const { legalName, livedName } = roster.row.references;
    privateValues.push(sheetId, rowId, legalName);
    if (livedName !== null) privateValues.push(livedName);
    for (const word of nameWords(`${legalName} ${livedName ?? ""}`)) privateNameWords.add(word);
  }
  for (const reference of runInput?.workbookReferences ?? []) {
    const { request, snapshot } = parseRunWorkbookReference(reference);
    if (request.typeId !== ONBOARDING_ROSTER_TYPE_ID || snapshot.libraryId !== binding.workbookId) continue;
    const selection = parseCurrentRunWorkbookReference(reference) === undefined ? historicalWorkbookSelection(reference) : undefined;
    if (selection !== undefined) privateValues.push(selection);
    if ("selectedRow" in request && request.selectedRow !== undefined) privateValues.push(request.selectedRow.sheetId, request.selectedRow.rowId);
  }
}

function requiredPrivateValue(input: unknown, inputPath: string, name: string) {
  const value: unknown = input !== null && typeof input === "object" ? Reflect.get(input, inputPath) : undefined;
  if (typeof value !== "string" || value.length === 0) throw new Error(`protected input ${name} is absent`);
  return value;
}

export function createCanaryEvidenceRedactor(runInput?: RunInputStorage): (field: CanaryEvidenceField) => CanaryEvidenceField {
  const privateValues: string[] = [];
  const privateNameWords = new Set<string>();
  for (const { name, inputPath } of runInput?.parsed.protectedBindings ?? []) {
    if (name !== "personLookupCanaryEid" && name !== "workStudyCanaryEid" && name !== "onboardingCanaryRosterRow" && name !== "onboardingCanaryI9Name") continue;
    const input = runInput?.parsed.value;
    const value = requiredPrivateValue(input, inputPath, name);
    if (name === "onboardingCanaryI9Name") {
      for (const word of nameWords(value)) privateNameWords.add(word);
      continue;
    }
    privateValues.push(value);
    if (name === "personLookupCanaryEid" || name === "workStudyCanaryEid") continue;
    collectRosterValues(input, runInput, privateValues, privateNameWords);
  }
  const normalizedValues = privateValues.map(withoutSeparators).filter(value => value.length > 0);
  const withNameParts = [...normalizedValues, ...privateNameWords];
  return field => {
    const values = field.classification === "safe-diagnostic" ? normalizedValues : withNameParts;
    return values.length > 0 && (containsPrivateValue(field.rawValue, values)
      || ("value" in field && containsPrivateValue(field.value, values)))
      ? { key: field.key, ...redactValue("direct-identifier", "drop", null) }
      : field;
  };
}

export function hasProtectedSubject(bindings: readonly ProtectedInputBinding[]): boolean {
  return bindings.some(({ inputPath }) => inputPath !== "timekeeperName");
}

export function protectedSubjectDisplay(bindings: readonly ProtectedInputBinding[],
  display: () => Readonly<{ title: string; subtitle?: string }>): Readonly<{ title: string; subtitle?: string }> {
  if (hasProtectedSubject(bindings)) return { title: "Protected test subject" };
  const proposed = display();
  return { title: proposed.title, ...(proposed.subtitle === undefined ? {} : { subtitle: proposed.subtitle }) };
}

const PROTECTED_SUBJECT_DISPLAY_CODE = ErrorCodeSchema.parse("PROTECTED_SUBJECT_DISPLAY_REFUSED");

export class ProtectedSubjectDisplayRefusedError extends Error {
  readonly code = PROTECTED_SUBJECT_DISPLAY_CODE;
  readonly disposition = "refused";
  readonly retryable = false;
  readonly wireText = "message";
  constructor() {
    super(projectFailureDisplay({ code: PROTECTED_SUBJECT_DISPLAY_CODE }).observation);
    this.name = "ProtectedSubjectDisplayRefusedError";
  }
}

export function protectedSubjectMatchKey(bindings: readonly ProtectedInputBinding[], canonicalInput: unknown): string {
  const base = `protected-input:${canonicalJsonStringify(bindings)}`;
  if (bindings.some(({ name }) => name === "workStudyCanaryEid")) {
    return `${base}:${WorkStudyInput.parse(canonicalInput).effectiveDate}`;
  }
  if (!bindings.some(({ inputPath }) => inputPath === "documentNumber")) return base;
  if (canonicalInput === null || typeof canonicalInput !== "object" || Array.isArray(canonicalInput))
    throw new Error("protected document input must be a canonical object");
  const reRead: unknown = Reflect.get(canonicalInput, "reRead");
  if (reRead === undefined) return base;
  if (reRead === null || typeof reRead !== "object" || Array.isArray(reRead))
    throw new Error("protected document reread must be a canonical object");
  const ordinal = PositiveIntSchema.safeParse(Reflect.get(reRead, "ordinal"));
  if (!ordinal.success) throw new Error("protected document reread ordinal is invalid");
  return `${base}#re-read-${String(ordinal.data)}`;
}

function refuseOverride(submission: unknown, paths: readonly string[]) {
  for (const inputPath of paths) {
    if (submission !== null && typeof submission === "object" && Object.hasOwn(submission, inputPath)) {
      throw new Error(`caller-supplied protected input ${inputPath} is refused`);
    }
  }
}

function refuseProtectedOverrides(submissions: readonly unknown[], declarations: NonNullable<AnyWorkflowDescriptor["protectedInputs"]>) {
  for (const submission of submissions) {
    for (const declaration of declarations) {
      refuseOverride(submission, protectedDeclarationPaths(declaration));
    }
  }
}

function assertRetainedBindings(inputBindings: readonly ProtectedInputBinding[], raw: JsonValue, retained: SchemaBoundCanonicalValue | undefined) {
  for (const binding of inputBindings) {
    if (binding.inputPath === "timekeeperName") continue;
    if (raw === null || typeof raw !== "object" || Array.isArray(raw) || !Object.hasOwn(raw, binding.inputPath))
      throw new Error(`protected input ${binding.name} is absent`);
    const priorValue = retained?.value;
    if (priorValue !== undefined && (priorValue === null || typeof priorValue !== "object" || Array.isArray(priorValue)
      || Reflect.get(raw, binding.inputPath) !== Reflect.get(priorValue, binding.inputPath)))
      throw new Error(`retained protected input ${binding.name} cannot change`);
  }
}

export function admitProtectedInput(
  descriptor: AnyWorkflowDescriptor,
  submissions: readonly unknown[],
  source?: ProtectedSecretSource,
  { retained, sourceBindings }: {
    retained?: readonly SchemaBoundCanonicalValue[];
    sourceBindings?: readonly ProtectedInputBinding[];
  } = {}
): readonly Readonly<{ raw: JsonValue; admitted: JsonValue; bindings: readonly ProtectedInputBinding[] }>[] {
  const declarations = descriptor.protectedInputs ?? [];
  refuseProtectedOverrides(submissions, declarations);
  let identity: ProfileIdentity | undefined;
  if (declarations.length > 0) {
    if (source === undefined) throw new Error("protected input timekeeperName profile is unavailable");
    identity = readProfileIdentity(source);
    if (!ProfileInitialsSchema.safeParse(identity.initials).success)
      throw new Error("protected input timekeeperInitials is refused: the profile's stored Timekeeper initials are not 1-8 letters A-Z");
  }
  if (retained !== undefined && retained.length !== submissions.length) throw new Error("retained input count mismatch");
  return submissions.map((submission, index) => {
    const parsedRaw = JsonValueSchema.safeParse(submission);
    if (!parsedRaw.success) {
      throw new Error(`start plan ${descriptor.id} entry ${String(index + 1)} is not strict JSON and cannot be retained`);
    }
    const raw = parsedRaw.data;
    const priorBindings = retained?.[index]?.protectedBindings;
    const inputBindings = ProtectedInputBindingsSchema.parse(priorBindings ?? sourceBindings ?? []);
    assertRetainedBindings(inputBindings, raw, retained?.[index]);
    if (declarations.length === 0) return { raw, admitted: raw,
      bindings: inputBindings.length > 0 ? inputBindings : protectedInputBindings(raw) };
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) throw new Error("protected workflow input requires an object");
    const admitted: Record<string, JsonValue> = Object.fromEntries(Object.entries(raw));
    const bindings: ProtectedInputBinding[] = inputBindings.filter(({ inputPath }) =>
      !declarations.some((declaration) => declaration.inputPath === inputPath));
    for (const declaration of declarations) {
      if (identity === undefined) throw new Error("protected input profile identity is absent");
      admitted[declaration.inputPath] = identity.displayName;
      admitted[PROFILE_INITIALS_INPUT_PATH] = identity.initials;
      bindings.push({ ...declaration, kind: "profile", profileId: identity.profileId, sessionEpoch: identity.sessionEpoch });
    }
    return { raw, admitted, bindings };
  });
}
