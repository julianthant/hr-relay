import { canonicalJsonStringify } from "../../rules/validation/canonical-json.js";
import { FingerprintSchema, type Fingerprint } from "../../rules/identity/ids.js";
import { sha256Hex } from "../../rules/validation/sha256.js";
import type { DetectedColumn } from "./mapping.js";

export function headerFingerprint(columns: readonly DetectedColumn[]): Fingerprint {
  const pairs = columns
    .map(({ normalizedHeader, occurrence }) => ({ header: normalizedHeader, occurrence }))
    .sort((left, right) =>
      left.header === right.header
        ? left.occurrence - right.occurrence
        : left.header.localeCompare(right.header));
  return FingerprintSchema.parse(sha256Hex(`hrauto:intake-header:v1\0${canonicalJsonStringify(pairs)}`));
}
