import { deepFreeze } from "../../rules/validation/immutability.js";
import type { SignInCheck, SignInPageOrigin, SignInPagePath, SignInStep } from "./failure.js";

export const SIGN_IN_STEPS = [
  "navigate-login-entry",
  "campus-discovery",
  "sso-form",
  "credential-fill",
  "sso-submit",
  "duo-clearance",
  "verify-landing",
] as const;
export const SIGN_IN_CHECKS = [
  "application-route",
  "positive-evidence",
  "sign-in-form-absent",
  "evidence-system",
] as const;
const A5_ORIGIN = "https://a5.ucsd.edu";
const DUO_PAGE_ORIGIN = "https://*.duosecurity.com";
const SAML_PROXY_ORIGIN = "https://samlproxy.ucop.edu";
const UCPATH_MAINTENANCE_ORIGIN = "https://ucpath-notifications.universityofcalifornia.edu";
const UCPATH_PORTAL_ORIGIN = "https://ucpath.universityofcalifornia.edu";
const UCPATH_CAMPUS_ORIGIN = "https://ucpath.ucsd.edu";
export const UCPATH_PUBLIC_ORIGIN = "https://ucphrprdpub.universityofcalifornia.edu";
const CRM_ORIGIN = "https://act-crm.my.site.com";
const CRM_CAMPUS_ORIGIN = "https://crm.ucsd.edu";
const IDOCS_ORIGIN = "https://act-idocs.ucsd.edu";
const KUALI_ORIGIN = "https://ucsd.kualibuild.com";
const NEW_KRONOS_ORIGIN = "https://ucsd-sso.prd.mykronos.com";
const OLD_KRONOS_ORIGIN = "https://ucsd.kronos.net";
const ONBASE_ORIGIN = "https://ucsd.hylandcloud.com";
const I9_ORIGIN = "https://i9complete.ucop.edu";
const I9_APP_ORIGIN = "https://wwwe.i9complete.com";
const SERVICENOW_ORIGIN = "https://support.ucsd.edu";
const SHAREPOINT_ORIGIN = "https://ucsdcloud.sharepoint.com";

const A5_TRITON_PATH = "/tritON/profile/SAML2/Redirect/SSO";
const A5_IDP_PATH = "/idp/profile/SAML2/Redirect/SSO";
const UCPATH_MAINTENANCE_PATH = "/ucpath-maintenance.html";
const ROOT_PATH = "/";
const PEOPLESOFT_CONTENT_PREFIX = "/psc/ucphrprd/EMPLOYEE/HRMS/";
const PEOPLESOFT_PORTAL_PREFIX = "/psp/ucphrprd/EMPLOYEE/HRMS/";
const CRM_SEARCH_PATH = "/hr/ONB_SearchOnboardings";
const CRM_ENTRY_PATH = "/hr/ONB_PPSEntrySheet";
const CRM_HISTORY_PATH = "/hr/ONB_ShowOnboardingHistory";
const CRM_CAMPUS_PATH = "/hr";
const KUALI_ENTRY_PATH = "/build/space/5e47518b90adda9474c14adb";
const NEW_KRONOS_PATH = "/wfd/home";
const OLD_KRONOS_PATH = "/wfcstatic/applications/navigator/html5/dist/container/index.html";
const ONBASE_PATH = "/251ids/NavPanel.aspx";
const SERVICENOW_PATH = "/esc";

type RegistryOrigin =
  | typeof A5_ORIGIN | typeof DUO_PAGE_ORIGIN | typeof SAML_PROXY_ORIGIN | typeof UCPATH_MAINTENANCE_ORIGIN
  | typeof UCPATH_PORTAL_ORIGIN | typeof UCPATH_CAMPUS_ORIGIN | typeof UCPATH_PUBLIC_ORIGIN | typeof CRM_ORIGIN
  | typeof CRM_CAMPUS_ORIGIN | typeof IDOCS_ORIGIN | typeof KUALI_ORIGIN | typeof NEW_KRONOS_ORIGIN
  | typeof OLD_KRONOS_ORIGIN | typeof ONBASE_ORIGIN | typeof I9_ORIGIN | typeof I9_APP_ORIGIN
  | typeof SERVICENOW_ORIGIN | typeof SHAREPOINT_ORIGIN;
type RegistryPath =
  | typeof A5_TRITON_PATH | typeof A5_IDP_PATH | typeof UCPATH_MAINTENANCE_PATH | typeof ROOT_PATH
  | typeof PEOPLESOFT_CONTENT_PREFIX | typeof PEOPLESOFT_PORTAL_PREFIX | typeof CRM_SEARCH_PATH | typeof CRM_ENTRY_PATH
  | typeof CRM_HISTORY_PATH | typeof CRM_CAMPUS_PATH | typeof KUALI_ENTRY_PATH | typeof NEW_KRONOS_PATH
  | typeof OLD_KRONOS_PATH | typeof ONBASE_PATH | typeof SERVICENOW_PATH;
type SignInPathRule = { readonly kind: "exact" | "prefix"; readonly value: RegistryPath };
type SignInPageListing = {
  readonly origin: RegistryOrigin;
  readonly duo?: boolean;
  readonly paths: readonly SignInPathRule[];
};

const exact = (value: RegistryPath): SignInPathRule => ({ kind: "exact", value });
const prefix = (value: RegistryPath): SignInPathRule => ({ kind: "prefix", value });

export const SIGN_IN_PAGE_LISTINGS: readonly SignInPageListing[] = deepFreeze([
  { origin: A5_ORIGIN, paths: [exact(A5_TRITON_PATH), exact(A5_IDP_PATH)] },
  { origin: DUO_PAGE_ORIGIN, duo: true, paths: [] },
  { origin: SAML_PROXY_ORIGIN, paths: [] },
  { origin: UCPATH_MAINTENANCE_ORIGIN, paths: [exact(UCPATH_MAINTENANCE_PATH)] },
  { origin: UCPATH_PORTAL_ORIGIN, paths: [exact(ROOT_PATH)] },
  { origin: UCPATH_CAMPUS_ORIGIN, paths: [exact(ROOT_PATH)] },
  { origin: UCPATH_PUBLIC_ORIGIN, paths: [prefix(PEOPLESOFT_CONTENT_PREFIX), prefix(PEOPLESOFT_PORTAL_PREFIX)] },
  { origin: CRM_ORIGIN, paths: [exact(CRM_SEARCH_PATH), exact(CRM_ENTRY_PATH), exact(CRM_HISTORY_PATH)] },
  { origin: CRM_CAMPUS_ORIGIN, paths: [exact(CRM_CAMPUS_PATH)] },
  { origin: IDOCS_ORIGIN, paths: [exact(ROOT_PATH)] },
  { origin: KUALI_ORIGIN, paths: [exact(KUALI_ENTRY_PATH)] },
  { origin: NEW_KRONOS_ORIGIN, paths: [exact(NEW_KRONOS_PATH)] },
  { origin: OLD_KRONOS_ORIGIN, paths: [exact(OLD_KRONOS_PATH)] },
  { origin: ONBASE_ORIGIN, paths: [exact(ONBASE_PATH)] },
  { origin: I9_ORIGIN, paths: [exact(ROOT_PATH)] },
  { origin: I9_APP_ORIGIN, paths: [exact(ROOT_PATH)] },
  { origin: SERVICENOW_ORIGIN, paths: [exact(SERVICENOW_PATH)] },
  { origin: SHAREPOINT_ORIGIN, paths: [exact(ROOT_PATH)] },
]);

export const SIGN_IN_PAGE_ORIGINS = deepFreeze([
  "unlisted", "not-read", "unreadable",
  A5_ORIGIN, DUO_PAGE_ORIGIN, SAML_PROXY_ORIGIN, UCPATH_MAINTENANCE_ORIGIN, UCPATH_PORTAL_ORIGIN, UCPATH_CAMPUS_ORIGIN,
  UCPATH_PUBLIC_ORIGIN, CRM_ORIGIN, CRM_CAMPUS_ORIGIN, IDOCS_ORIGIN, KUALI_ORIGIN, NEW_KRONOS_ORIGIN, OLD_KRONOS_ORIGIN,
  ONBASE_ORIGIN, I9_ORIGIN, I9_APP_ORIGIN, SERVICENOW_ORIGIN, SHAREPOINT_ORIGIN,
] as const);
export const SIGN_IN_PAGE_PATHS = deepFreeze([
  A5_TRITON_PATH, A5_IDP_PATH, UCPATH_MAINTENANCE_PATH, ROOT_PATH, PEOPLESOFT_CONTENT_PREFIX, PEOPLESOFT_PORTAL_PREFIX,
  CRM_SEARCH_PATH, CRM_ENTRY_PATH, CRM_HISTORY_PATH, CRM_CAMPUS_PATH, KUALI_ENTRY_PATH, NEW_KRONOS_PATH, OLD_KRONOS_PATH,
  ONBASE_PATH, SERVICENOW_PATH,
] as const);
function duoHost(hostname: string): boolean {
  return hostname === "duosecurity.com" || hostname.endsWith(".duosecurity.com");
}

function listedPath(listing: SignInPageListing, pathname: string): RegistryPath | undefined {
  return listing.paths.find(path => path.kind === "prefix" ? pathname.startsWith(path.value) : pathname === path.value)?.value;
}

export function signInPage(observedUrl: string): { pageOrigin: SignInPageOrigin; pagePath?: SignInPagePath } {
  if (observedUrl === "") return { pageOrigin: "not-read" };
  const url = URL.parse(observedUrl);
  if (url === null) return { pageOrigin: "unreadable" };
  if (url.protocol === "https:" && url.port === "" && duoHost(url.hostname)) return { pageOrigin: DUO_PAGE_ORIGIN };
  const listing = SIGN_IN_PAGE_LISTINGS.find(candidate => candidate.origin === url.origin);
  if (listing === undefined) return { pageOrigin: "unlisted" };
  const path = listedPath(listing, url.pathname);
  if (path === undefined) return { pageOrigin: listing.origin };
  return { pageOrigin: listing.origin, pagePath: path };
}

export const CRM_SIGN_IN_STEP_SENTENCES = Object.freeze({
  "navigate-login-entry": "Relay could not open the CRM sign-in page.",
  "campus-discovery": "Relay could not verify the campus sign-in route for CRM.",
  "sso-form": "Relay could not verify the UCSD sign-in form for CRM.",
  "credential-fill": "Relay could not enter the stored credentials into the verified CRM sign-in form.",
  "sso-submit": "Relay could not submit the verified UCSD sign-in form for CRM.",
  "duo-clearance": "Relay could not verify that CRM sign-in finished after credential submission.",
  "verify-landing": "Relay could not verify the signed-in CRM page.",
} satisfies Record<SignInStep, string>);

export const CRM_LANDING_CHECK_SENTENCES = Object.freeze({
  "application-route": "Relay could not verify that CRM reached a stable signed-in page.",
  "positive-evidence": "Relay could not verify a CRM session cookie after sign-in.",
  "sign-in-form-absent": "Relay could not confirm that the CRM sign-in form cleared.",
  "evidence-system": CRM_SIGN_IN_STEP_SENTENCES["verify-landing"],
} satisfies Record<SignInCheck, string>);
