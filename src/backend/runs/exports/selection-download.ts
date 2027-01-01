import { createHash } from "node:crypto";
import { sha256Hex } from "../../../rules/validation/sha256.js";

export function selectionDownload(body: string | Buffer, filename: string, mediaType: string, token: string): Response {
  const bytes = typeof body === "string" ? Buffer.from(body, "utf8") : body;
  return new Response(Uint8Array.from(bytes),{headers:{
    "content-type":mediaType,"content-disposition":`attachment; filename="${filename}"`,
    "content-length":String(bytes.length),etag:`"${createHash("sha256").update(bytes).digest("hex")}"`,
    "x-selection-digest":sha256Hex(token),"cache-control":"no-store",
  }});
}
