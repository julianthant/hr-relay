import { OcrCommandResultWireSchema } from "../../models/dashboard/run-detail.js";
import { StartCommandResultWireSchema, startCommandFingerprint, type StartCommandResultWire } from "../../models/dashboard/start-command-result.js";
import type { RunHistoryTarget } from "../../models/dashboard/run-history.js";
import { WorkerCommandResultWireSchema, type WorkerCommandResultWire } from "../../models/dashboard/worker-command-result.js";
import { ERROR_CATALOG } from "../../models/failures/error-catalog.js";
import { OcrSourceUploadSchema } from "../../models/ocr/review.js";
import type { StartCommandRequestSchema } from "../../rules/commands/commands.js";
import { PositiveIntSchema, RunIdSchema } from "../../rules/identity/ids.js";
import { DashboardClientError, schemaError } from "./errors.js";
import type { ProfileSession } from "./profile-session.js";
import { parseOrThrow } from "./queries/query-parse.js";
import type { DashboardTransport } from "./transport.js";

type OcrSourceUpload = ReturnType<typeof OcrSourceUploadSchema.parse>;
type SourceFile = Readonly<{ fileName: string; bytes: Uint8Array }>;

export interface ResourceClient {
  fetchAuthenticatedResource(url: string, signal: AbortSignal): Promise<Readonly<{ url: string; release(): void }>>;
  uploadOcrSource(request: SourceFile, signal?: AbortSignal): Promise<OcrSourceUpload>;
  ocrSourcePageUrl(runId: string, revision: number, sourcePage: number): string;
  ocrCommandResult(runId: string, commandId: string, signal?: AbortSignal): Promise<ReturnType<typeof OcrCommandResultWireSchema.parse>>;
  workerCommandResult(commandId: string, signal?: AbortSignal): Promise<WorkerCommandResultWire>;
  startCommandResult(command: ReturnType<typeof StartCommandRequestSchema.parse>, dryRun: boolean, signal: AbortSignal, profile?: RunHistoryTarget): Promise<StartCommandResultWire>;
}

function resourcePath(origin: string, url: string): string {
  const target = new URL(url, origin);
  if (target.origin !== origin || target.username || target.password || !/^\/(?:api\/v1|artifacts)\//u.test(target.pathname)) throw schemaError("GET resource", "invalid dashboard resource");
  return target.pathname + target.search;
}

function imageType(headers: Headers): string {
  const mediaType = headers.get("content-type")?.split(";", 1)[0]?.toLowerCase();
  return mediaType !== undefined && /^image\/(?:png|jpeg|gif|webp)$/u.test(mediaType) ? mediaType : "application/octet-stream";
}

async function uploadOcrSource(transport: DashboardTransport, request: SourceFile, signal?: AbortSignal): Promise<OcrSourceUpload> {
  const source = OcrSourceUploadSchema.parse(await transport.requestJson("/api/v1/ocr/files", {
    method: "POST", headers: { "content-type": "application/pdf", "x-relay-file-name": encodeURIComponent(request.fileName) }, body: new Uint8Array(request.bytes).buffer,
    ...(signal === undefined ? {} : { signal }),
  }));
  const hash = await crypto.subtle.digest("SHA-256", new Uint8Array(request.bytes).buffer);
  const digest = Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, "0")).join("");
  if (source.artifact.bytes !== request.bytes.byteLength || source.artifact.sha256 !== digest) throw new DashboardClientError({ kind: "schema", code: "OCR_SOURCE_REFUSED", message: ERROR_CATALOG.OCR_SOURCE_REFUSED.text });
  return source;
}

export function createResourceClient(transport: DashboardTransport, session: ProfileSession, origin: string): ResourceClient {
  return {
    async fetchAuthenticatedResource(url, signal) {
      const path = resourcePath(origin, url), ownerCurrent = session.captureOwner();
      const { bytes, headers } = await transport.requestBinary(path, { signal, headers: { accept: "*/*" } });
      signal.throwIfAborted();
      if (!ownerCurrent()) throw schemaError("GET resource", "resource session changed");
      const objectUrl = URL.createObjectURL(new Blob([bytes], { type: imageType(headers) }));
      return { url: objectUrl, release: () => URL.revokeObjectURL(objectUrl) };
    },
    async ocrCommandResult(runId, commandId, signal) {
      const result = OcrCommandResultWireSchema.parse(await transport.requestJson(`/api/v1/runs/${encodeURIComponent(RunIdSchema.parse(runId))}/ocr/commands/${encodeURIComponent(commandId)}`,
        signal === undefined ? undefined : { signal }));
      if (result.state === "recorded" && (result.request.commandId !== commandId || result.request.target.runId !== runId)) throw new DashboardClientError({ kind: "schema", code: "OCR_REVIEW_REFUSED", message: ERROR_CATALOG.OCR_REVIEW_REFUSED.text });
      return result;
    },
    async workerCommandResult(commandId, signal) {
      const path = `/api/v1/worker-commands/${encodeURIComponent(commandId)}`;
      const result = parseOrThrow(WorkerCommandResultWireSchema, `GET ${path}`, await transport.requestJson(path, signal === undefined ? undefined : { signal }));
      if (result.state === "recorded" && result.request.commandId !== commandId) throw schemaError(`GET ${path}`, "worker command result identity mismatch");
      return result;
    },
    async startCommandResult(command, dryRun, signal, profile) {
      const active = session.current();
      if (profile?.profileId !== active?.profileId || profile?.epoch !== active?.epoch) throw schemaError("GET Start result", "result session mismatch");
      const ownerCurrent = session.captureOwner();
      const query = new URLSearchParams({ commandFingerprint: startCommandFingerprint(command), dryRun: String(dryRun) });
      const path = `/api/v1/run-commands/${encodeURIComponent(command.commandId)}/start-result?${query}`;
      const result = parseOrThrow(StartCommandResultWireSchema, "GET Start result", await transport.requestJson(path, { signal, cache: "no-store" }));
      signal.throwIfAborted();
      if (!ownerCurrent()) throw schemaError("GET Start result", "result session changed");
      return result;
    },
    uploadOcrSource: (request, signal) => uploadOcrSource(transport, request, signal),
    ocrSourcePageUrl: (runId, revision, sourcePage) =>
      transport.resolveUrl(`/api/v1/runs/${encodeURIComponent(RunIdSchema.parse(runId))}/ocr/pages/${PositiveIntSchema.parse(sourcePage)}?revision=${PositiveIntSchema.parse(revision)}`),
  };
}
