import type { RowReject } from "../../models/intake/manifest.js";
import { FingerprintSchema, RowRejectIdSchema, type RowRejectId } from "../identity/ids.js";
import { canonicalJsonStringify } from "../validation/canonical-json.js";
import { sha256Hex } from "../validation/sha256.js";

/** A rejection's identity is a function of what it is about, so revalidating a corrected file does not mint a second id. */
export function deriveRowRejectId(args: {
  sourceSha256: string;
  sourceRow: number;
  kind: RowReject["kind"];
  /** The target field, input path, or item id the rejection is about. */
  subject: string;
}): RowRejectId {
  const digest = sha256Hex(
    `hrauto:intake-reject:v1\0${args.sourceSha256}\0${String(args.sourceRow)}\0${args.kind}\0${args.subject}`,
  );
  const variant = "89ab"[Number.parseInt(digest[16], 16) % 4];
  return RowRejectIdSchema.parse([
    digest.slice(0, 8),
    digest.slice(8, 12),
    `5${digest.slice(13, 16)}`,
    `${variant}${digest.slice(17, 20)}`,
    digest.slice(20, 32),
  ].join("-"));
}

export function intakeInputHash(parsedInput: unknown) {
  return FingerprintSchema.parse(sha256Hex(`hrauto:intake-input:v1\0${canonicalJsonStringify(parsedInput)}`));
}
