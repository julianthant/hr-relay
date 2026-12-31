import { z } from "zod";
import type { JsonObject, JsonValue } from "../../rules/validation/canonical-json.js";
import { EID_PATTERN, type IsoInstant } from "../../rules/identity/ids.js";
import type { RuntimeScope } from "./graph.js";
import { US_DATE_PATTERN, usDateCalendarCheck, scalarFacts, type StepOmissionFieldSchema, type StepOmissionForm } from "./omission-facts.js";
import type { StartRowOff, StepOmissionEntrySchema, OmittedStepResultArmSchema } from "./omission-entries.js";

export type StepOmissionEntry = z.infer<typeof StepOmissionEntrySchema>;
export type OmittedStepResultArm = z.infer<typeof OmittedStepResultArmSchema>;

export type StepOmissionField = z.infer<typeof StepOmissionFieldSchema>;

export {
  StepOmissionFieldSchema, StepOmissionFormSchema, type StepOmissionForm,
  parseTypedDate, stepOmissionFieldFactSchema,
} from "./omission-facts.js";
export {
  StepLockReasonSchema, type StepLockReason, StartRowLockReasonSchema, type StartRowLockReason,
  StartRowKindSchema, type StartRowKind, StartRowOffSchema, type StartRowOff, StartRowMemberSchema,
  type StartRowMember, StartRowTargetSchema, type StartRowTarget, StartRowDeclarationSchema,
  type StartRowDeclaration, StepOmissionEntrySchema, StepOmissionsSchema,
  type StepOmissions, delegatedStepOmissions, OmittedStepResultArmSchema,
} from "./omission-entries.js";
export {
  stepOmissionFactsSchema, typedStepFactsSchema, planStepOmissions, stepOmissionPlaceholderFacts, stepOmissionCascade,
} from "./omission-plan.js";

export const { "us-date": UsDateFactSchema, "iso-date": IsoDateFactSchema, eid: EidFactSchema } = scalarFacts;

export type StepOmissionInput = Readonly<{ submissions: readonly unknown[] }> | Readonly<{ canonicalInput: unknown }>;

export function stepManualFiniteFacts(field: StepOmissionField): readonly JsonValue[] | undefined {
  if (field.kind === "boolean") return [true, false];
  if (field.kind === "enum") return field.values;
  return undefined;
}

type TextFacts = Readonly<{ min: number; max?: number; pattern?: RegExp; format?: "date" }>;

function textFacts(field: StepOmissionField): TextFacts | undefined {
  switch (field.kind) {
    case "text": return { min: 1 };
    case "us-date": return { min: 10, max: 10, pattern: US_DATE_PATTERN };
    case "iso-date": return { min: 10, max: 10, format: "date" };
    case "eid": return { min: 8, max: 8, pattern: EID_PATTERN };
    default: return undefined;
  }
}

function impliedStringFormat(facts: TextFacts, format: string, pattern: RegExp | undefined): boolean {
  if (format === "regex") return pattern !== undefined && facts.pattern !== undefined
    && pattern.source === facts.pattern.source && pattern.flags === facts.pattern.flags;
  return format === facts.format;
}

function impliedStringCheck(facts: TextFacts, check: z.core.$ZodCheckDef): boolean {
  switch (check.check) {
    case "min_length": return (check as z.core.$ZodCheckMinLengthDef).minimum <= facts.min;
    case "max_length": return facts.max !== undefined && (check as z.core.$ZodCheckMaxLengthDef).maximum >= facts.max;
    case "length_equals": return facts.max === facts.min && (check as z.core.$ZodCheckLengthEqualsDef).length === facts.min;
    case "string_format": {
      const format = check as z.core.$ZodCheckStringFormatDef;
      return impliedStringFormat(facts, format.format, format.pattern);
    }
    default: return false;
  }
}

function stringLeafTakes(facts: TextFacts, leaf: z.core.$ZodString): boolean {
  const def: z.core.$ZodStringDef & Partial<z.core.$ZodCheckStringFormatDef> = leaf._zod.def;
  if (def.check === "string_format" && def.format !== undefined && !impliedStringFormat(facts, def.format, def.pattern)) return false;
  return (def.checks ?? []).every((check) =>
    (facts.pattern === US_DATE_PATTERN && check === usDateCalendarCheck) || impliedStringCheck(facts, check._zod.def));
}

function integerLeafTakes(min: number | undefined, leaf: z.core.$ZodNumber): boolean {
  const def: z.core.$ZodNumberDef & Partial<z.core.$ZodCheckNumberFormatDef> = leaf._zod.def;
  if (def.check === "number_format" && def.format !== "safeint") return false;
  return (def.checks ?? []).every(({ _zod: { def: check } }) => {
    if (check.check === "number_format") return (check as z.core.$ZodCheckNumberFormatDef).format === "safeint";
    if (check.check !== "greater_than") return false;
    const bound = check as z.core.$ZodCheckGreaterThanDef;
    return min !== undefined && typeof bound.value === "number" && (bound.inclusive ? min >= bound.value : min > bound.value);
  });
}

export function stepManualFieldFitsLeaf(field: StepOmissionField, leaf: z.core.$ZodType): boolean {
  const own = leaf instanceof z.core.$ZodString || leaf instanceof z.core.$ZodNumber || leaf instanceof z.core.$ZodArray;
  if (!own && (leaf._zod.def.checks ?? []).length > 0) return false;
  return acceptsWrappedFact(field, leaf);
}

function acceptsWrappedFact(field: StepOmissionField, leaf: z.core.$ZodType): boolean {
  if (leaf instanceof z.core.$ZodOptional || leaf instanceof z.core.$ZodNullable || leaf instanceof z.core.$ZodReadonly
    || leaf instanceof z.core.$ZodNonOptional || leaf instanceof z.core.$ZodDefault) {
    return stepManualFieldFitsLeaf(field, leaf._zod.def.innerType);
  }
  if (leaf instanceof z.core.$ZodUnion) {
    if (leaf._zod.def.inclusive === false) return false;
    const [first] = leaf._zod.def.options;
    return first !== undefined && stepManualFieldFitsLeaf(field, first);
  }
  return acceptsScalarOrList(field, leaf);
}

function acceptsScalarOrList(field: StepOmissionField, leaf: z.core.$ZodType): boolean {
  if (leaf instanceof z.core.$ZodUnknown || leaf instanceof z.core.$ZodAny) return true;
  if (field.kind === "integer") return leaf instanceof z.core.$ZodNumber && integerLeafTakes(field.min, leaf);
  if (field.kind === "text-list") {
    return leaf instanceof z.core.$ZodArray
      && (leaf._zod.def.checks ?? []).every(({ _zod: { def: check } }) => check.check === "min_length" && (check as z.core.$ZodCheckMinLengthDef).minimum === 0)
      && stepManualFieldFitsLeaf({ key: field.key, label: field.label, kind: "text" }, leaf._zod.def.element);
  }
  const facts = textFacts(field);
  return facts !== undefined && leaf instanceof z.core.$ZodString && stringLeafTakes(facts, leaf);
}

export interface StepOmissionProduceContext {
  readonly facts: JsonObject;
  readonly scope: RuntimeScope;
  readonly assertedAt: IsoInstant;
}

export interface StepManualIssue {
  readonly field: string;
  readonly message: string;
}

export interface StepManualDeclaration {
  readonly off?: StartRowOff;
  readonly stop?: string;
  readonly ownStartOnly?: true;
  readonly form: StepOmissionForm;
  readonly produces: Readonly<Record<string, (context: StepOmissionProduceContext) => unknown>>;
  readonly skips?: readonly string[];
  readonly refine?: (facts: JsonObject, submission: JsonValue | undefined) => readonly StepManualIssue[];
  readonly bindInput?: (input: JsonValue, facts: JsonObject) => JsonValue;
  readonly withholdsBoundInput?: (input: JsonValue) => boolean;
  readonly allowsChildFanOut?: true;
  readonly skipsGatesAndTransactions?: true;
  readonly orderOnlyReaders?: readonly string[];
  readonly alsoSkips?: readonly string[];
  readonly keeps?: readonly string[];
}

export interface StepOmissionSpec extends StepManualDeclaration {
  readonly step: string;
}

export function orderOnlyOmission(specs: readonly StepOmissionSpec[], omitted: readonly StepOmissionEntry[] | undefined, reader: string, dependency: string): boolean {
  return specs.some((spec) => spec.orderOnlyReaders?.includes(reader) === true && spec.skips?.includes(dependency) === true
    && (omitted ?? []).some((entry) => entry.workflow === undefined && entry.step === spec.step));
}

export interface StepOmissionGraphView {
  readonly nodes: readonly Readonly<{ id: string; kind: string; dependsOn: readonly string[] }>[];
  readonly timeline: readonly Readonly<{ key: string; nodes: readonly Readonly<{ id: string }>[] }>[];
  readonly stepOmissions: readonly StepOmissionSpec[];
}

export interface StepOmissionRefusal {
  readonly code: "unknown-step" | "step-not-omittable" | "facts-invalid" | "dependency-omitted";
  readonly step: string;
  readonly message: string;
}

export interface StepOmissionPlan {
  readonly asserted: ReadonlyMap<string, Readonly<{ step: string; facts: JsonObject; produce: (context: StepOmissionProduceContext) => unknown }>>;
  readonly omitted: ReadonlyMap<string, string>;
  readonly manual: ReadonlyMap<string, string>;
  readonly stopped: ReadonlySet<string>;
  readonly refusals: readonly StepOmissionRefusal[];
}

export type StepOmissionCascadeRow =
  | Readonly<{ state: "omittable"; forces: readonly string[] }>
  | Readonly<{ state: "blocked"; by: string; forces: readonly string[] }>;
