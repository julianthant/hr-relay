import type { SharePointBrowserTransferInput, SharePointBrowserTransferResult } from "../../../models/systems/sharepoint/workbook-download.js";

export async function sharePointBrowserTransport(input: SharePointBrowserTransferInput): Promise<SharePointBrowserTransferResult> {
  const chunks: string[] = [];
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let refusal: Readonly<{ state: "transfer-refused" }> | undefined;
  const cleanupFailures: ("reader-cancel" | "reader-release")[] = [];
  let tooLarge = false;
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
    for (let part = await reader.read(); !part.done; part = await reader.read()) {
      total += part.value.byteLength;
      if (total > input.limit) { tooLarge = true; throw new Error("limit"); }
      if (prefix.length < 512) prefix += new TextDecoder().decode(part.value.subarray(0, 512 - prefix.length));
      output.append(part.value);
    }
    if (total === 0 || /^\s*<(?:!doctype\s+html|html|form)(?:\s|>)/iu.test(prefix)) throw new Error("body");
    if (pending.length > 0) chunks.push(btoa(pending));
  } catch { refusal = { state: "transfer-refused" }; } finally {
    if (reader !== undefined) {
      try { await reader.cancel(); } catch { cleanupFailures.push("reader-cancel"); }
      try { reader.releaseLock(); } catch { cleanupFailures.push("reader-release"); }
    }
  }
  return { chunks: refusal === undefined ? chunks : [], failed: refusal !== undefined, tooLarge, cleanupFailed: cleanupFailures.length !== 0 };
}
