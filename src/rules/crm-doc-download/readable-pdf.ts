import { CrmDownloadIssue } from "../../models/systems/crm/documents.js";
import { completeCrmPdf } from "./documents.js";

export async function assertReadableCrmPdf(bytes: Uint8Array, signal: AbortSignal) {
  signal.throwIfAborted();
  const { pdf } = await import("pdf-to-img");
  try {
    if (!completeCrmPdf(bytes)) throw new Error("Incomplete PDF");
    await using document = await pdf(new Uint8Array(bytes), { scale: 0.25, docInitParams: { stopAtErrors: true, verbosity: 0 } });
    if (document.length < 1) throw new Error("Missing PDF pages");
    for (let page = 1; page <= document.length; page++) {
      signal.throwIfAborted();
      if ((await document.getPage(page)).length === 0) throw new Error("Unreadable PDF page");
    }
  } catch {
    signal.throwIfAborted();
    throw new CrmDownloadIssue("pdf", "CRM PDF pages are unreadable");
  }
}
