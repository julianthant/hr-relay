import { z } from "zod";
import { BrowserSystemIdSchema, DateOnlySchema, ElementIdSchema, ObservationIdSchema, PageStateIdSchema, ScreenIdSchema } from "../../../../rules/identity/ids.js";
import { UiEffectSchema, UiEvidenceReferenceSchema, UiRoleSchema, UiSensitivitySchema, UiVerificationEvidenceManifestSchema, UiVerificationScenarioSchema, UiVerificationSchema } from "../../../../models/ui/contracts.js";
import { CRM_ONBOARDING_RECORD_FIELD_VALUE } from "../../../../models/ui/crm-onboarding.js";
import { UiObservationAuthoritySchema } from "../../../../models/ui/driver.js";

const SelectorKeySchema = z.string().regex(/^[A-Za-z0-9]+(?:\.[A-Za-z0-9]+)*\(\)$/u);

const CrmLocatorRecipeSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("css"), selector: z.string().min(1) }),
  z.strictObject({
    kind: z.literal("row-cells"),
    rowElement: ElementIdSchema,
    selector: z.literal(":scope > td"),
  }),
  z.strictObject({
    kind: z.literal("row-name-link"),
    rowElement: ElementIdSchema,
    selector: z.literal(":scope > td:first-child a"),
  }),
  z.strictObject({
    kind: z.literal("label-following-cell"),
    labelCell: z.literal("th"),
    valueSelector: z.literal("xpath=following-sibling::td[1]"),
  }),
]);

const CrmStateEvidenceRuleSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("url-path"),
    path: z.enum([
      "/hr/ONB_SearchOnboardings",
      "/hr/ONB_ViewOnboarding",
      "/hr/ONB_ShowOnboardingHistory",
    ]),
  }),
  z.strictObject({
    kind: z.literal("heading"),
    name: z.enum(["Search Results", "No search results were found."]),
    exact: z.literal(true),
  }),
  z.strictObject({ kind: z.literal("element"), element: ElementIdSchema }),
]);

const CrmObservationRecipeSchema = z.strictObject({
  kind: z.literal("labeled-field"),
  element: z.literal(CRM_ONBOARDING_RECORD_FIELD_VALUE),
  label: z.literal("UCPath Employee ID"),
  valueType: z.literal("eid"),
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
  locator: CrmLocatorRecipeSchema,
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
  evidence: z.array(CrmStateEvidenceRuleSchema).min(1),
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
  valueType: z.literal("eid"),
  read: CrmObservationRecipeSchema,
  authoritativeFor: z.array(UiObservationAuthoritySchema).min(1),
  verification: UiVerificationSchema,
});

export const CrmUiRegistrySchema = z.strictObject({
  system: z.literal("crm"),
  screens: z.array(ScreenDefinitionSchema).min(1),
  elements: z.array(ElementDefinitionSchema).min(1),
  states: z.array(PageStateDefinitionSchema).min(1),
  observations: z.array(ObservationDefinitionSchema).min(1),
  scenarios: z.array(UiVerificationScenarioSchema).min(1),
});

const CrmUiRegistryPortBindingSchema = z.strictObject({
  system: z.literal("crm"),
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

export const CrmUiEvidenceBindingInputSchema = z.strictObject({
  evidenceByRef: z.record(UiEvidenceReferenceSchema, UiVerificationEvidenceManifestSchema),
  portBindings: z.array(CrmUiRegistryPortBindingSchema),
});
