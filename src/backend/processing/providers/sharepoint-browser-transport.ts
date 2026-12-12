import type { SharePointBrowserTransferInput, SharePointBrowserTransferResult } from "../../../models/systems/sharepoint/workbook-download.js";

export async function sharePointBrowserTransport(input: SharePointBrowserTransferInput): Promise<SharePointBrowserTransferResult> {
  const chunks: string[] = [];
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let failed = false, tooLarge = false, cleanupFailed = false;
  const checks = { validate(response: Response) {
    if (response.status !== 200 || response.redirected || new URL(response.url).origin !== input.origin || new URL(response.url).href !== new URL(input.url).href) throw new Error("response");
    const length = response.headers.get("content-length");
    if (length !== null && (!/^\d+$/u.test(length) || !Number.isSafeInteger(Number(length)))) throw new Error("length");
    if (length !== null && Number(length) > input.limit) { tooLarge = true; throw new Error("limit"); }
    const media = (response.headers.get("content-type") ?? "").split(";", 1)[0].trim().toLowerCase();
    const allowed = input.kind === "json" ? ["application/json"] : input.kind === "xlsx"
      ? ["application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "application/octet-stream"]
      : ["text/csv", "application/csv", "text/plain", "application/vnd.ms-excel", "application/octet-stream"];
    if (!allowed.includes(media)) throw new Error("media");
  }, scope() { if (location.origin !== input.origin || new URL(input.url).origin !== input.origin) throw new Error("scope"); } };
  try {
    checks.scope();
    const response = await fetch(input.url, { credentials: "same-origin", mode: "same-origin", redirect: "error", cache: "no-store",
      headers: { Accept: input.kind === "json" ? "application/json;odata=nometadata" : "*/*" }, signal: input.controller.signal });
    reader = response.body?.getReader();
    if (reader === undefined) throw new Error("response");
    checks.validate(response);
    let pending = "", total = 0, prefix = "";
    const output = {
      append(value: Uint8Array) {
        for (const byte of value) {
          pending += String.fromCharCode(byte);
          if (pending.length === 64 * 1024) { chunks.push(btoa(pending)); pending = ""; }
        }
      },
    };
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      total += part.value.byteLength;
      if (total > input.limit) { tooLarge = true; throw new Error("limit"); }
      if (prefix.length < 512) prefix += new TextDecoder().decode(part.value.subarray(0, 512 - prefix.length));
      output.append(part.value);
    }
    if (total === 0 || /^\s*<(?:!doctype\s+html|html|form)(?:\s|>)/iu.test(prefix)) throw new Error("body");
    if (pending.length > 0) chunks.push(btoa(pending));
  } catch { failed = true; chunks.length = 0; } finally {
    if (reader !== undefined) {
      try { await reader.cancel(); } catch { cleanupFailed = true; }
      try { reader.releaseLock(); } catch { cleanupFailed = true; }
    }
  }
  return { chunks, failed, tooLarge, cleanupFailed };
}
