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
  UiRoleSchema,
  UiSensitivitySchema,
  UiEvidenceReferenceSchema,
  UiVerificationEvidenceManifestSchema,
  UiVerificationScenarioSchema,
  UiVerificationSchema,
} from "../../../../models/ui/contracts.js";
import { UiObservationAuthoritySchema, UiObservationValueTypeSchema } from "../../../../models/ui/driver.js";

const SelectorKeySchema = z.string().regex(/^[A-Za-z0-9]+(?:\.[A-Za-z0-9]+)*\(\)$/);
const UiPortContextSchema = z.enum([
  "search-results-view-toggle",
  "employment-instances-view-toggle",
  "smart-hr-wizard-details",
  "ss-smart-hr-search",
]);

const LocatorRecipeSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("role"),
    role: z.enum(["textbox", "link", "button"]),
    name: z.string().min(1),
    exact: z.boolean(),
  }),
  z.strictObject({ kind: z.literal("css"), selector: z.string().min(1) }),
  z.strictObject({
    kind: z.literal("view-toggle"),
    headerSelector: z.string().min(1),
  }),
  z.strictObject({
    kind: z.literal("indexed-css"),
    selectorPrefix: z.string().min(1),
    selectorSuffix: z.string().min(1),
  }),
  z.strictObject({
    kind: z.literal("css-fallback"),
    selectors: z.array(z.string().min(1)).min(2),
  }),
]);

const StateEvidenceRuleSchema = z.strictObject({
  kind: z.literal("visible"),
  element: ElementIdSchema,
});

const ObservationRecipeSchema = z.strictObject({
  kind: z.literal("element-text"),
  element: ElementIdSchema,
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
  valueType: z.enum([...UiObservationValueTypeSchema.options, "rows", "none"]),
  scope: z.enum(["page", "content-frame"]),
  locator: LocatorRecipeSchema,
  requiredStates: z.array(PageStateIdSchema),
  verification: UiVerificationSchema,
  selectorKey: SelectorKeySchema,
  portContext: UiPortContextSchema.optional(),
  supersedes: z.array(ElementIdSchema),
});

const PageStateDefinitionSchema = z.strictObject({
  id: PageStateIdSchema,
  system: BrowserSystemIdSchema,
  screen: ScreenIdSchema,
  label: z.string().min(1),
  searchTerms: z.array(z.string().min(1)).min(1),
  sensitivity: UiSensitivitySchema,
  evidence: z.array(StateEvidenceRuleSchema).min(1),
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
  read: ObservationRecipeSchema,
  authoritativeFor: z.array(UiObservationAuthoritySchema).min(1),
  verification: UiVerificationSchema,
});

const DriverRootRecipeSchema = z.strictObject({
  kind: z.literal("content-frame"),
  selector: z.literal("#main_target_win0"),
  verification: UiVerificationSchema,
  selectorKey: SelectorKeySchema,
});

export const UiRegistrySchema = z.strictObject({
  system: BrowserSystemIdSchema,
  root: DriverRootRecipeSchema,
  screens: z.array(ScreenDefinitionSchema).min(1),
  elements: z.array(ElementDefinitionSchema).min(1),
  states: z.array(PageStateDefinitionSchema).min(1),
  observations: z.array(ObservationDefinitionSchema).min(1),
  scenarios: z.array(UiVerificationScenarioSchema).min(1),
});

const UiRegistryPortBindingSchema = z.union([
  z.strictObject({
    system: BrowserSystemIdSchema,
    legacyKey: z.string().min(1),
    disposition: z.literal("ported"),
    semanticKind: z.literal("element"),
    canonicalId: ElementIdSchema,
    evidence: z.strictObject({
      verifiedAt: DateOnlySchema,
      fixtureEvidenceRef: UiEvidenceReferenceSchema,
      liveReadOnlyEvidenceRef: UiEvidenceReferenceSchema,
    }),
  }),
  z.strictObject({
    system: BrowserSystemIdSchema,
    legacyKey: z.string().min(1),
    disposition: z.literal("ported"),
    semanticKind: z.literal("element"),
    canonicalBindings: z.array(z.strictObject({
      context: UiPortContextSchema,
      canonicalId: ElementIdSchema,
    })).min(2),
    evidence: z.strictObject({
      verifiedAt: DateOnlySchema,
      fixtureEvidenceRef: UiEvidenceReferenceSchema,
      liveReadOnlyEvidenceRef: UiEvidenceReferenceSchema,
    }),
  }),
  z.strictObject({
    system: BrowserSystemIdSchema,
    legacyKey: z.string().min(1),
    disposition: z.literal("driver-internal"),
    semanticKind: z.literal("driver-internal"),
  }),
]);

export const UiEvidenceBindingInputSchema = z.strictObject({
  evidenceByRef: z.record(UiEvidenceReferenceSchema, UiVerificationEvidenceManifestSchema),
  portBindings: z.array(UiRegistryPortBindingSchema),
});
