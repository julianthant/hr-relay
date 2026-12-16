import type { SharePointBrowserTransferResult, SharePointBrowserTransport } from "../../../../models/systems/sharepoint/workbook-download.js";
import type { JSHandle } from "playwright";
import { z } from "zod";
import { resolveSystemLoginUrl } from "../../../../models/config/instance.js";
import { CatalogedError } from "../../../../models/failures/cataloged-error.js";
import { assertDuoCeremonyLeaseToken } from "../../../../workflow-kit/duo-ceremony-lease.js";
import { defineVerifiedLoginRecipe } from "../../browser-shared/authenticated-application.js";
import { BrowserLoginError, type AuthenticationProbe, type SystemLoginContext } from "../../browser-shared/login-contract.js";
import { submitPinnedUcsdSsoCredentials, waitForAuthenticatedLanding, waitForSsoForm } from "../../browser-shared/ucsd-sso.js";

type DownloadCode = "SHAREPOINT_LINK_UNSUPPORTED" | "SHAREPOINT_DOWNLOAD_FAILED" | "SHAREPOINT_DOWNLOAD_TOO_LARGE";
export class SharePointDownloadError extends CatalogedError<DownloadCode> {
  constructor(code: DownloadCode) {
    super(code, { disposition: code === "SHAREPOINT_LINK_UNSUPPORTED" ? "invalid" : "refused", retryable: false, wireText: "catalog" });
    this.name = "SharePointDownloadError";
  }
}

export interface SharePointWorkbookTarget {
  readonly origin: string;
  readonly siteUrl: string;
  readonly serverRelativePath: string;
  readonly metadataUrl: string;
}
const targets = new WeakSet<object>();
const MAX_FILE_BYTES = 20 * 1024 * 1024;
const MAX_JSON_BYTES = 64 * 1024;
const LOGIN_CONTROLS = 'input[type="password"], input[name="loginfmt"], #ssousername, input[name="urn:mace:ucsd.edu:sso:username"], input[name="username"], #i0116, #idSIButton9';
const SSO_PATHS = new Set(["/tritON/profile/SAML2/Redirect/SSO", "/idp/profile/SAML2/Redirect/SSO"]);
const odataRecord = <Shape extends z.ZodRawShape>(shape: Shape) => {
  const record = z.strictObject(shape);
  return z.union([record, z.strictObject({ d: record }).transform(envelope => envelope.d)]);
};
const CurrentUserSchema = odataRecord({ Id: z.int().positive(), LoginName: z.string() });
const FileMetadataSchema = odataRecord({
  UniqueId: z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu),
  Name: z.string(),
  Length: z.union([z.string(), z.number()]),
});
const extension = (name: string): "xlsx" | "csv" | undefined => /\.xlsx$/iu.test(name) ? "xlsx" : /\.csv$/iu.test(name) ? "csv" : undefined;

function cleanUrl(raw: string): URL {
  const url = URL.parse(raw);
  const spelling = /^https:\/\/([^/]+)(\/.*)?$/u.exec(raw);
  if (url === null || url.protocol !== "https:" || url.username !== "" || url.password !== "" || url.port !== ""
    || spelling === null || spelling[1].includes(":") || (spelling[2] ?? "/") !== url.pathname
    || url.hash !== "" || url.search !== "" || raw.includes("#") || raw.includes("?")) throw new SharePointDownloadError("SHAREPOINT_LINK_UNSUPPORTED");
  return url;
}

function validateWorkbookPath(path: string, url: URL) {
  const segments = path.split("/");
  if (!extension(path) || [...path].some(character => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127 || character === "\\")
    || segments.some(segment => segment === "." || segment === "..")
    || /%2f|%5c/iu.test(url.pathname) || path.includes("//") || /^\/(?::[^/]+:|guestaccess|_layouts|_api)(?:\/|$)/iu.test(path)
    || segments.some(segment => /^(?:_layouts|_api)$/iu.test(segment))) throw new SharePointDownloadError("SHAREPOINT_LINK_UNSUPPORTED");
}

export function parseSharePointWorkbookLink(link: string, configuredEntry: string): Readonly<SharePointWorkbookTarget> {
  const configured = cleanUrl(configuredEntry), url = cleanUrl(link);
  if (!/^[a-z0-9-]+\.sharepoint\.com$/u.test(configured.hostname) || url.origin !== configured.origin) throw new SharePointDownloadError("SHAREPOINT_LINK_UNSUPPORTED");
  let path: string, configuredPath: string;
  try { path = decodeURIComponent(url.pathname); configuredPath = decodeURIComponent(configured.pathname); }
  catch { throw new SharePointDownloadError("SHAREPOINT_LINK_UNSUPPORTED"); }
  validateWorkbookPath(path, url);
  const site = /^\/(?:sites|teams)\/[^/]+(?=\/)/u.exec(path)?.[0];
  const configuredSite = configuredPath.replace(/\/$/u, "");
  if (configuredSite !== "" && !/^\/(?:sites|teams)\/[^/]+$/u.test(configuredSite)) throw new SharePointDownloadError("SHAREPOINT_LINK_UNSUPPORTED");
  const sitePath = site ?? configuredSite;
  if (sitePath !== "" && !path.startsWith(`${sitePath}/`)) throw new SharePointDownloadError("SHAREPOINT_LINK_UNSUPPORTED");
  const siteUrl = `${url.origin}${sitePath.split("/").map(segment => encodeURIComponent(segment)).join("/")}`;
  const alias = encodeURIComponent(`'${path.replaceAll("'", "''")}'`).replaceAll("'", "%27");
  const target = Object.freeze({ origin: url.origin, siteUrl, serverRelativePath: path,
    metadataUrl: `${siteUrl}/_api/web/GetFileByServerRelativePath(decodedUrl=@path)?@path=${alias}&$select=UniqueId,Name,Length` });
  targets.add(target);
  return target;
}

function current(context: SystemLoginContext): void {
  context.assertCurrent();
  context.signal.throwIfAborted();
}
function signInFailed(options?: ErrorOptions): BrowserLoginError {
  return new BrowserLoginError("sharepoint", "verify-landing", "SharePoint authentication could not be proved", { observedUrl: "", options });
}

function transferResult(failures: unknown[], cleanupFailures: SharePointDownloadError[], bytes: Buffer | undefined) {
  if (cleanupFailures.length !== 0 || failures.length > 1) throw new AggregateError([...failures, ...cleanupFailures], "SharePoint transfer and resource cleanup failed");
  if (failures.length === 1) throw failures[0];
  if (bytes === undefined) throw new SharePointDownloadError("SHAREPOINT_DOWNLOAD_FAILED");
  return bytes;
}

function receivedBytes(context: SystemLoginContext, result: SharePointBrowserTransferResult,
  failures: unknown[], timedOut: boolean) {
  if (result.failed) failures.push(new SharePointDownloadError(result.tooLarge ? "SHAREPOINT_DOWNLOAD_TOO_LARGE" : "SHAREPOINT_DOWNLOAD_FAILED"));
  if (failures.length === 0 && !result.cleanupFailed) {
    if (timedOut) throw new SharePointDownloadError("SHAREPOINT_DOWNLOAD_FAILED");
    current(context);
    return Buffer.concat(result.chunks.map(chunk => Buffer.from(chunk, "base64")));
  }
  return undefined;
}

async function transfer(context: SystemLoginContext, target: SharePointWorkbookTarget,
  { url, kind, transport }: { url: string; kind: "json" | "xlsx" | "csv"; transport: SharePointBrowserTransport }): Promise<Buffer> {
  current(context);
  let controller: JSHandle<AbortController> | undefined;
  let aborting: Promise<"aborted" | "failed"> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  const cleanupFailures: SharePointDownloadError[] = [];
  let browserCleanupFailed = false;
  const failures: unknown[] = [];
  let bytes: Buffer | undefined;
  const abort = () => {
    if (controller !== undefined && aborting === undefined) aborting = controller.evaluate(value => value.abort())
      .then(() => "aborted" as const, () => "failed" as const);
  };
  try {
    controller = await context.page.evaluateHandle(() => new AbortController());
    context.signal.addEventListener("abort", abort, { once: true });
    if (context.signal.aborted) abort();
    current(context);
    const remaining = context.acquisitionRemainingMs?.() ?? context.config.timeouts.sessionAcquireMs;
    timer = setTimeout(() => { timedOut = true; abort(); }, Math.max(1, Math.min(remaining, context.config.timeouts.sessionAcquireMs)));
    const result = await context.page.evaluate(transport, { controller, origin: target.origin, url, kind, limit: kind === "json" ? MAX_JSON_BYTES : MAX_FILE_BYTES });
    browserCleanupFailed = result.cleanupFailed;
    current(context);
    bytes = receivedBytes(context, result, failures, timedOut);
  } catch {
    try { current(context); failures.push(new SharePointDownloadError("SHAREPOINT_DOWNLOAD_FAILED")); }
    catch (error) { failures.push(error); }
    abort();
  } finally {
    clearTimeout(timer);
    context.signal.removeEventListener("abort", abort);
    if (browserCleanupFailed) cleanupFailures.push(new SharePointDownloadError("SHAREPOINT_DOWNLOAD_FAILED"));
    if (await aborting === "failed") cleanupFailures.push(new SharePointDownloadError("SHAREPOINT_DOWNLOAD_FAILED"));
    try { await controller?.dispose(); } catch { cleanupFailures.push(new SharePointDownloadError("SHAREPOINT_DOWNLOAD_FAILED")); }
  }
  return transferResult(failures, cleanupFailures, bytes);
}

function expectedIdentity(userId: string): string {
  const value = userId.toLowerCase();
  if (/^[a-z0-9._-]+$/u.test(value)) return `${value}@ucsd.edu`;
  if (/^[a-z0-9._-]+@ucsd\.edu$/u.test(value)) return value;
  throw signInFailed();
}

async function verify(context: SystemLoginContext, target: SharePointWorkbookTarget, expected: string, transport: SharePointBrowserTransport): Promise<AuthenticationProbe> {
  current(context);
  const observedUrl = context.page.url();
  if (URL.parse(observedUrl)?.origin !== target.origin) return { authenticated: false, observedUrl, reason: "SharePoint origin is absent", check: "application-route" };
  try {
    if (await context.page.locator(LOGIN_CONTROLS).count() !== 0) return { authenticated: false, observedUrl, reason: "Sign-in controls are present", check: "sign-in-form-absent" };
    const bytes = await transfer(context, target, { url: `${target.siteUrl}/_api/web/currentuser?$select=Id,LoginName`, kind: "json", transport });
    const user = CurrentUserSchema.safeParse(JSON.parse(bytes.toString("utf8")));
    if (!user.success) throw signInFailed({ cause: user.error });
    const record = user.data;
    const login = record.LoginName.toLowerCase();
    if (login !== expected && login !== `i:0#.f|membership|${expected}`) throw signInFailed();
    current(context);
    if (URL.parse(context.page.url())?.origin !== target.origin || await context.page.locator(LOGIN_CONTROLS).count() !== 0) throw signInFailed();
    return { authenticated: true, evidence: { system: "sharepoint", url: target.origin,
      positive: "SharePoint current-user identity matches the configured account", negative: "Sign-in controls are absent" } };
  } catch (error) {
    if (error instanceof AggregateError) throw error;
    current(context);
    throw signInFailed({ cause: error });
  }
}

function onSso(raw: string): boolean {
  const url = URL.parse(raw);
  return url !== null && url.origin === "https://a5.ucsd.edu" && SSO_PATHS.has(url.pathname) && url.username === "" && url.password === "" && url.hash === "";
}

async function startMicrosoftSignIn(context: SystemLoginContext, expected: string) {
  const { page, config } = context;
  if (await page.locator('input[name="loginfmt"]').count() !== 1) throw signInFailed();
  current(context);
  if (URL.parse(page.url())?.origin !== "https://login.microsoftonline.com") throw signInFailed();
  await page.locator('input[name="loginfmt"]').fill(expected, { timeout: config.timeouts.navigationMs });
  current(context);
  if (URL.parse(page.url())?.origin !== "https://login.microsoftonline.com") throw signInFailed();
  await page.locator('#idSIButton9').click({ timeout: config.timeouts.navigationMs });
  await page.waitForURL(url => onSso(url.href), { timeout: config.timeouts.navigationMs });
}

function workbookLogin(context: SystemLoginContext, target: SharePointWorkbookTarget, expected: string,
  verifier: () => Promise<AuthenticationProbe>) {
  return defineVerifiedLoginRecipe({
    system: "sharepoint", verify: verifier,
    navigate: async () => {
      current(context);
      await context.page.goto(target.siteUrl, { waitUntil: "domcontentloaded", timeout: context.config.timeouts.navigationMs });
      current(context);
    },
    ceremony: async (_context, token) => {
      current(context);
      assertDuoCeremonyLeaseToken(token, { system: "sharepoint" });
      const { page, config } = context;
      if (URL.parse(page.url())?.origin === "https://login.microsoftonline.com") {
        await startMicrosoftSignIn(context, expected);
      }
      if (!onSso(page.url())) throw signInFailed();
      await waitForSsoForm("sharepoint", context, token);
      if (!onSso(page.url())) throw signInFailed();
      const path = new URL(page.url()).pathname;
      if (path !== "/tritON/profile/SAML2/Redirect/SSO" && path !== "/idp/profile/SAML2/Redirect/SSO") throw signInFailed();
      await submitPinnedUcsdSsoCredentials(page, async () => {
        current(context);
        assertDuoCeremonyLeaseToken(token, { system: "sharepoint" });
        return context.credentials;
      }, () => { current(context); assertDuoCeremonyLeaseToken(token, { system: "sharepoint" }); }, { timeout: config.timeouts.navigationMs, path });
      await waitForAuthenticatedLanding("sharepoint", context, token,
        { landed: raw => URL.parse(raw)?.origin === target.origin || URL.parse(raw)?.origin === "https://login.microsoftonline.com", timeoutMs: config.timeouts.duoApprovalSeconds * 1000 });
      current(context);
      if (URL.parse(page.url())?.origin === "https://login.microsoftonline.com") {
        if (await page.getByText("Stay signed in?", { exact: true }).count() !== 1 || await page.locator('#idBtn_Back').count() !== 1) throw signInFailed();
        current(context);
        if (URL.parse(page.url())?.origin !== "https://login.microsoftonline.com") throw signInFailed();
        await page.locator('#idBtn_Back').click({ timeout: config.timeouts.navigationMs });
        await page.waitForURL(url => url.origin === target.origin, { timeout: config.timeouts.navigationMs });
      }
    },
  });
}

function workbookMetadata(metadataBytes: Buffer, target: SharePointWorkbookTarget) {
  let value: unknown;
  try { value = JSON.parse(metadataBytes.toString("utf8")); } catch { throw new SharePointDownloadError("SHAREPOINT_DOWNLOAD_FAILED"); }
  const parsed = FileMetadataSchema.safeParse(value);
  if (!parsed.success) throw new SharePointDownloadError("SHAREPOINT_DOWNLOAD_FAILED");
  const metadata = parsed.data;
  if (metadata.Name !== target.serverRelativePath.split("/").at(-1) || !extension(metadata.Name)
    || !/^\d+$/u.test(String(metadata.Length))) throw new SharePointDownloadError("SHAREPOINT_DOWNLOAD_FAILED");
  const length = Number(metadata.Length);
  if (!Number.isSafeInteger(length) || length <= 0) throw new SharePointDownloadError("SHAREPOINT_DOWNLOAD_FAILED");
  if (length > MAX_FILE_BYTES) throw new SharePointDownloadError("SHAREPOINT_DOWNLOAD_TOO_LARGE");
  return { metadata, length };
}

export async function downloadSharePointWorkbook(context: SystemLoginContext, target: SharePointWorkbookTarget, transport: SharePointBrowserTransport): Promise<Readonly<{ name: string; bytes: ArrayBuffer }>> {
  current(context);
  if (!targets.has(target)) throw new SharePointDownloadError("SHAREPOINT_LINK_UNSUPPORTED");
  const configured = resolveSystemLoginUrl(context.config, "sharepoint", context.instance, context.label);
  const checked = parseSharePointWorkbookLink(`${target.origin}${target.serverRelativePath.split("/").map(segment => encodeURIComponent(segment)).join("/")}`, configured);
  if (checked.metadataUrl !== target.metadataUrl) throw new SharePointDownloadError("SHAREPOINT_LINK_UNSUPPORTED");
  const expected = expectedIdentity(context.credentials.userId);
  const verifier = () => verify(context, target, expected, transport);
  const recipe = workbookLogin(context, target, expected, verifier);
  try { await recipe(context); }
  catch (error) {
    if (error instanceof AggregateError) throw error;
    current(context);
    throw signInFailed({ cause: error });
  }
  const metadataBytes = await transfer(context, target, { url: target.metadataUrl, kind: "json", transport });
  const { metadata, length } = workbookMetadata(metadataBytes, target);
  const proof = await verifier();
  if (!proof.authenticated) throw signInFailed();
  context.recordEvidence(proof.evidence);
  const bytes = await transfer(context, target, { url: `${target.siteUrl}/_api/web/GetFileById('${metadata.UniqueId}')/$value`, kind: extension(metadata.Name)!, transport });
  if (bytes.byteLength !== length) throw new SharePointDownloadError("SHAREPOINT_DOWNLOAD_FAILED");
  return { name: metadata.Name, bytes: Uint8Array.from(bytes).buffer };
}
