import { canonicalJsonStringify } from "./canonical-json.js";
import { sha256Hex } from "./sha256.js";

export function assistantDraftDigest(conversationId: string, { draft, composer }: Readonly<{ draft: string; composer: string }>): string | undefined {
  if (draft === "" && composer === "") return undefined;
  return sha256Hex(canonicalJsonStringify({ conversationId, draft, composer }));
}
