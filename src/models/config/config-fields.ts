import { z } from "zod";
import type { ProviderCapabilityId } from "../../rules/identity/ids.js";
import { deepFreeze } from "../../rules/validation/immutability.js";

export const ONBOARDING_DOCUMENTS_DIRECTORY_NAME = "onboarding";

const UrlSchema = z.url();

function isAbsolutePath(value: string): boolean {
  if (value.startsWith("/")) return true;
  if (/^[A-Za-z]:[\\/]/u.test(value)) return true;
  return value.startsWith("\\\\") && value.length > 2 && value[2] !== "\\" && value[2] !== "/";
}

export const AbsolutePathSchema = z.string().min(1).refine(isAbsolutePath, "path must be absolute");
export const FiscalYearKeySchema = z.string().regex(/^FY\d{4}$/, "fiscal-year key must be FY<year>");
export const UsDateSchema = z.string().regex(
  /^(?:0?[1-9]|1[0-2])\/(?:0?[1-9]|[12]\d|3[01])\/\d{4}$/,
  "date must be M/D/YYYY or MM/DD/YYYY",
);

export const KualiRoutesSchema = z.strictObject({ entry: UrlSchema });
export const NewKronosRoutesSchema = z.strictObject({ entry: UrlSchema });
export const CrmRoutesSchema = z.strictObject({
  entry: UrlSchema,
  onboardingSearch: UrlSchema,
  ucPathEntrySheet: UrlSchema,
  onboardingHistory: UrlSchema,
  idocsViewer: UrlSchema,
});
export const OnBaseRoutesSchema = z.strictObject({ entry: UrlSchema });
export const UcpathRoutesSchema = z.strictObject({

  login: UrlSchema,
  smartHr: UrlSchema,
  jobSummary: UrlSchema,
  personalData: UrlSchema,
  personProfile: UrlSchema,
});
export const I9RoutesSchema = z.strictObject({ entry: UrlSchema, app: UrlSchema });
export const OldKronosRoutesSchema = z.strictObject({ entry: UrlSchema });
export const ServiceNowRoutesSchema = z.strictObject({ entry: UrlSchema });
export const SharePointRoutesSchema = z.strictObject({ entry: UrlSchema });

export const CONFIG_ROUTE_SCHEMAS = {
  kuali: KualiRoutesSchema,
  newKronos: NewKronosRoutesSchema,
  crm: CrmRoutesSchema,
  onbase: OnBaseRoutesSchema,
  ucpath: UcpathRoutesSchema,
  i9: I9RoutesSchema,
  oldKronos: OldKronosRoutesSchema,
  servicenow: ServiceNowRoutesSchema,
  sharepoint: SharePointRoutesSchema,
} as const;

export const CONFIG_ROUTE_KEYS = {
  kuali: KualiRoutesSchema.keyof().options,
  newKronos: NewKronosRoutesSchema.keyof().options,
  crm: CrmRoutesSchema.keyof().options,
  onbase: OnBaseRoutesSchema.keyof().options,
  ucpath: UcpathRoutesSchema.keyof().options,
  i9: I9RoutesSchema.keyof().options,
  oldKronos: OldKronosRoutesSchema.keyof().options,
  servicenow: ServiceNowRoutesSchema.keyof().options,
  sharepoint: SharePointRoutesSchema.keyof().options,
} as const satisfies { readonly [Key in keyof typeof CONFIG_ROUTE_SCHEMAS]: readonly string[] };

export function endpoints<Shape extends z.ZodRawShape>(routes: z.ZodObject<Shape>) {
  return z.strictObject({ prod: routes });
}

export const AnnualDateEntrySchema = z.strictObject({
  jobEndDate: UsDateSchema,
  kronosDefaultEndDate: UsDateSchema.optional(),
  kronosDefaultStartDate: UsDateSchema.optional(),
});

export const ProviderInvocationConfigSchema = z.strictObject({ timeoutMs: z.number().int().positive() });
export const ProviderInvocationSettingsSchema = z.strictObject({
  geocodeCensus: ProviderInvocationConfigSchema,
  geocodeNominatim: ProviderInvocationConfigSchema,
}).default({ geocodeCensus: { timeoutMs: 15_000 }, geocodeNominatim: { timeoutMs: 15_000 } });

export const PROVIDER_CAPABILITY_CONFIG_KEYS = deepFreeze({
  "geocode.census": "geocodeCensus",
  "geocode.nominatim": "geocodeNominatim",
} as const satisfies Record<Exclude<ProviderCapabilityId, "ocr.extract" | "workbooks.library" | "ocr.approved-snapshot" | "ocr.review">, keyof z.output<typeof ProviderInvocationSettingsSchema>>);

export const ConfigPathsSchema = z.strictObject({
  reportsDir: AbsolutePathSchema,
  downloadsDir: AbsolutePathSchema,
  onboardingDocsDir: AbsolutePathSchema,
  i9CheckTrackerPath: AbsolutePathSchema,
  stateRoot: AbsolutePathSchema,
  artifactRoot: AbsolutePathSchema,

  browserProfileRoot: AbsolutePathSchema,
  duoCredential: AbsolutePathSchema,

  duoExtensionDir: AbsolutePathSchema,
});
