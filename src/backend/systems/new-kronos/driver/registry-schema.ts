import { z } from "zod";
import {
  BrowserSystemIdSchema,
  DateOnlySchema,
  ElementIdSchema,
  ObservationIdSchema,
  PageStateIdSchema,
  ScreenIdSchema,
} from "../../../../rules/identity/ids.js";
import {
  UiEffectSchema,
  UiEvidenceReferenceSchema,
  UiRoleSchema,
  UiSensitivitySchema,
  UiVerificationEvidenceManifestSchema,
  UiVerificationScenarioSchema,
  UiVerificationSchema,
} from "../../../../models/ui/contracts.js";
import { UiObservationAuthoritySchema, UiObservationValueTypeSchema } from "../../../../models/ui/driver.js";

const SelectorKeySchema = z.string().regex(/^[A-Za-z0-9]+(?:\.[A-Za-z0-9]+)*\(\)$/u);

const NewKronosLocatorContextSchema = z.enum(["search-panel", "page"]);

const NewKronosLocatorRecipeSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("role-exact-name"),
    context: NewKronosLocatorContextSchema,
    role: z.enum(["textbox", "button", "checkbox", "option", "menuitemradio"]),
    name: z.string().min(1),
    exact: z.literal(true),
  }),
  z.strictObject({
    kind: z.literal("dom-id"),
    context: NewKronosLocatorContextSchema,

    domId: z.string().regex(/^[A-Za-z_][\w-]*$/u),
  }),
  z.strictObject({
    kind: z.literal("css"),
    context: NewKronosLocatorContextSchema,

    selector: z.string().min(1).refine((value) => !value.includes(","), "css recipe may not union selectors"),
  }),
  z.strictObject({
    kind: z.literal("exact-text"),
    context: NewKronosLocatorContextSchema,
    text: z.string().min(1),
  }),
]);

const NewKronosStateEvidenceRuleSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("element"), element: ElementIdSchema }),

  z.strictObject({ kind: z.literal("route"), path: z.string().min(1) }),

  z.strictObject({ kind: z.literal("parsed-range-label"), element: ElementIdSchema }),
]);

const NewKronosObservationRecipeSchema = z.strictObject({
  kind: z.literal("element-text"),
  element: ElementIdSchema,

  trim: z.literal(true),
  valueType: UiObservationValueTypeSchema,
});

const ScreenDefinitionSchema = z.strictObject({
  id: ScreenIdSchema,
  system: BrowserSystemIdSchema,
  label: z.string().min(1),
  searchTerms: z.array(z.string().min(1)).min(1),
  sensitivity: UiSensitivitySchema,
  verification: UiVerificationSchema,
});

const ElementDefinitionSchema = z.strictObject({
  id: ElementIdSchema,
  system: BrowserSystemIdSchema,
  screen: ScreenIdSchema,
  label: z.string().min(1),
  searchTerms: z.array(z.string().min(1)).min(1),
  role: UiRoleSchema,
  effect: UiEffectSchema,
  sensitivity: UiSensitivitySchema,
  locator: NewKronosLocatorRecipeSchema,
  requiredStates: z.array(PageStateIdSchema),
  verification: UiVerificationSchema,
  selectorKey: SelectorKeySchema,
  supersedes: z.array(ElementIdSchema),
});

const PageStateDefinitionSchema = z.strictObject({
  id: PageStateIdSchema,
  system: BrowserSystemIdSchema,
  screen: ScreenIdSchema,
  label: z.string().min(1),
  searchTerms: z.array(z.string().min(1)).min(1),
  sensitivity: UiSensitivitySchema,
  evidence: z.array(NewKronosStateEvidenceRuleSchema).min(1),
  timeoutMs: z.number().int().positive(),
  verification: UiVerificationSchema,
});

const ObservationDefinitionSchema = z.strictObject({
  id: ObservationIdSchema,
  system: BrowserSystemIdSchema,
  screen: ScreenIdSchema,
  label: z.string().min(1),
  searchTerms: z.array(z.string().min(1)).min(1),
  sensitivity: UiSensitivitySchema,
  valueType: UiObservationValueTypeSchema,
  read: NewKronosObservationRecipeSchema,
  authoritativeFor: z.array(UiObservationAuthoritySchema).min(1),
  verification: UiVerificationSchema,
});

export const NewKronosUiRegistrySchema = z.strictObject({
  system: z.literal("new-kronos"),
  screens: z.array(ScreenDefinitionSchema).min(1),
  elements: z.array(ElementDefinitionSchema).min(1),
  states: z.array(PageStateDefinitionSchema).min(1),
  observations: z.array(ObservationDefinitionSchema).min(1),
  scenarios: z.array(UiVerificationScenarioSchema).min(1),
});

const NewKronosUiRegistryPortBindingSchema = z.strictObject({
  system: z.literal("new-kronos"),
  legacyKey: z.string().min(1),
  disposition: z.literal("ported"),
  semanticKind: z.literal("element"),
  canonicalId: ElementIdSchema,
  evidence: z.strictObject({
    verifiedAt: DateOnlySchema,
    fixtureEvidenceRef: UiEvidenceReferenceSchema,
    liveReadOnlyEvidenceRef: UiEvidenceReferenceSchema,
  }),
});

export const NewKronosUiEvidenceBindingInputSchema = z.strictObject({
  evidenceByRef: z.record(UiEvidenceReferenceSchema, UiVerificationEvidenceManifestSchema),
  portBindings: z.array(NewKronosUiRegistryPortBindingSchema),
});
