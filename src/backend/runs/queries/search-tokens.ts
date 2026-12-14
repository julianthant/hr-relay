import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { FingerprintSchema, IsoInstantSchema, NonNegativeIntSchema, RunIdSchema } from "../../../rules/identity/ids.js";
import { ReadLaneReadError } from "../../storage/sqlite/dashboard-read-host.js";
import { CROSS_DATE_SEARCH_MAX_MATCH_RANK, CROSS_DATE_SEARCH_ORDER, CrossDateSearchQuerySchema, type CrossDateSearchQuery } from "../../../models/dashboard/search.js";

export const CrossDateSearchSelectionQuerySchema = CrossDateSearchQuerySchema.omit({ cursor: true });

const CrossDateSearchCursorPayloadSchema = z.strictObject({
  version: z.literal(1),
  queryHash: FingerprintSchema,
  sourceIdentity: FingerprintSchema,
  authorityGeneration: NonNegativeIntSchema,
  expiresAt: IsoInstantSchema,
  generatedAt: IsoInstantSchema,
  order: z.literal(CROSS_DATE_SEARCH_ORDER),
  after: z.strictObject({
    matchRank: z.number().int().min(0).max(CROSS_DATE_SEARCH_MAX_MATCH_RANK),
    enqueuedAt: IsoInstantSchema,
    runId: RunIdSchema,
  }),
  served: z.strictObject({
    generation: NonNegativeIntSchema,
    pages: z.number().int().positive(),
    digest: FingerprintSchema,
  }),
});
export type CrossDateSearchCursorPayload = z.infer<typeof CrossDateSearchCursorPayloadSchema>;
const CrossDateSearchSnapshotTokenPayloadSchema = z.strictObject({
  version: z.literal(1),
  queryHash: FingerprintSchema,
  sourceIdentity: FingerprintSchema,
  authorityGeneration: NonNegativeIntSchema,
  expiresAt: IsoInstantSchema,
  generatedAt: IsoInstantSchema,
  order: z.literal(CROSS_DATE_SEARCH_ORDER),
});
export type CrossDateSearchSnapshotTokenPayload = z.infer<typeof CrossDateSearchSnapshotTokenPayloadSchema>;
export const CursorSigningKeySchema = z.instanceof(Uint8Array).refine(
  (key) => key.byteLength === 32,
  "search cursor signing key must contain exactly 32 random bytes",
);

const SearchSelectionIssueSchema = z.strictObject({
  code: z.literal("custom"), path: z.tuple([z.enum(["cursor", "snapshotToken"])]), message: z.string().min(1),
});
const SEARCH_SELECTION_REFUSAL = "search-selection-refusal:";

function searchSelectionRefusal(field: "cursor" | "snapshotToken", message: string): never {
  const refusal = z.string().superRefine((_value, context) => {
    context.addIssue({ code: "custom", path: [field], message });
  }).safeParse(field);
  if (refusal.success) throw new Error("search selection refusal schema accepted its deliberate issue");
  throw refusal.error;
}

export function cursorRefusal(message: string): never {
  return searchSelectionRefusal("cursor", message);
}

export function snapshotTokenRefusal(message: string): never {
  return searchSelectionRefusal("snapshotToken", message);
}

export function withSearchSelectionRefusals<Result>(read: () => Result): Result {
  try { return read(); }
  catch (error) {
    if (error instanceof z.ZodError && error.issues.length === 1) {
      const issue = SearchSelectionIssueSchema.safeParse(error.issues[0]);
      if (issue.success) throw new Error(SEARCH_SELECTION_REFUSAL + JSON.stringify(issue.data), { cause: error });
    }
    throw error;
  }
}

export function rethrowSearchLaneError(error: unknown): never {
  if (error instanceof ReadLaneReadError && error.message.startsWith(SEARCH_SELECTION_REFUSAL)) {
    const issue = SearchSelectionIssueSchema.parse(JSON.parse(error.message.slice(SEARCH_SELECTION_REFUSAL.length)));
    return searchSelectionRefusal(issue.path[0], issue.message);
  }
  throw error;
}

export function queryHashOf(query: CrossDateSearchQuery): z.infer<typeof FingerprintSchema> {
  return FingerprintSchema.parse(createHash("sha256").update(canonicalJsonStringify({
    q: query.q,
    scope: query.scope,
    facets: query.facets,
    limit: query.limit,
  })).digest("hex"));
}

function signedTokenDigest(domain: string, encodedPayload: string, signingKey: Uint8Array): string {
  return createHmac("sha256", signingKey)
    .update(domain)
    .update(encodedPayload)
    .digest("hex");
}

export const CURSOR_ENVELOPE = {
  field: "cursor",
  label: "search cursor",
  prefix: "sc1",
  domain: "cross-date-search-cursor:v1\0",
  payloadSchema: CrossDateSearchCursorPayloadSchema,
  contract: "cursor",
  nonCanonicalEncoding: "is not valid base64url",
} as const;

export const SNAPSHOT_TOKEN_ENVELOPE = {
  field: "snapshotToken",
  label: "search snapshot token",
  prefix: "ss1",
  domain: "cross-date-search-snapshot:v1\0",
  payloadSchema: CrossDateSearchSnapshotTokenPayloadSchema,
  contract: "token",
  nonCanonicalEncoding: "is not canonical base64url",
} as const;

type SearchTokenBinding = {
  readonly queryHash: z.infer<typeof FingerprintSchema>;
  readonly sourceIdentity: z.infer<typeof FingerprintSchema>;
};

interface SearchTokenEnvelope<Payload extends SearchTokenBinding> {
  readonly field: "cursor" | "snapshotToken";
  readonly label: string;
  readonly prefix: string;
  readonly domain: string;
  readonly payloadSchema: z.ZodType<Payload>;
  readonly contract: string;
  readonly nonCanonicalEncoding: string;
}

export function encodeSearchToken<Payload extends SearchTokenBinding>(
  envelope: SearchTokenEnvelope<Payload>,
  payload: NoInfer<Payload>,
  signingKey: Uint8Array,
): string {
  const encoded = Buffer.from(canonicalJsonStringify(payload), "utf8").toString("base64url");
  return `${envelope.prefix}.${encoded}.${signedTokenDigest(envelope.domain, encoded, signingKey)}`;
}

export function verifySearchToken<Payload extends SearchTokenBinding>(
  raw: string,
  envelope: SearchTokenEnvelope<Payload>,
  signingKey: Uint8Array,
  binding: SearchTokenBinding,
): Payload {
  const refuse = (reason: string): never => searchSelectionRefusal(envelope.field, `${envelope.label} ${reason}`);
  const parts = raw.split(".");
  if (parts.length !== 3 || parts[0] !== envelope.prefix) {
    return refuse("is malformed or uses an unsupported version");
  }
  const encoded = parts[1];
  const suppliedDigest = parts[2];
  if (encoded === undefined || suppliedDigest === undefined || !/^[0-9a-f]{64}$/.test(suppliedDigest)) {
    return refuse("is malformed");
  }
  const expectedDigest = signedTokenDigest(envelope.domain, encoded, signingKey);
  if (!timingSafeEqual(Buffer.from(suppliedDigest, "hex"), Buffer.from(expectedDigest, "hex"))) {
    return refuse("signature belongs to a different BFF process or was modified");
  }
  const untrusted = decodeSearchPayload(encoded, envelope.nonCanonicalEncoding, refuse);
  const parsed = envelope.payloadSchema.safeParse(untrusted);
  if (!parsed.success) {
    return refuse(`payload does not match the strict ${envelope.contract} contract`);
  }
  if (parsed.data.sourceIdentity !== binding.sourceIdentity) {
    return refuse("belongs to a foreign authority source");
  }
  if (parsed.data.queryHash !== binding.queryHash) {
    return refuse("belongs to a different query");
  }
  return parsed.data;
}

function decodeSearchPayload(encoded: string, nonCanonicalEncoding: string, refuse: (reason: string) => never): unknown {
  let decoded: string;
  let canonicalEncoding: string;
  try {
    const bytes = Buffer.from(encoded, "base64url");
    canonicalEncoding = bytes.toString("base64url");
    decoded = bytes.toString("utf8");
  } catch {
    return refuse("payload is not valid base64url");
  }
  if (canonicalEncoding !== encoded) {
    return refuse(`payload ${nonCanonicalEncoding}`);
  }
  let untrusted: unknown;
  try {
    untrusted = JSON.parse(decoded);
  } catch {
    return refuse("payload is not valid JSON");
  }
  return untrusted;
}
