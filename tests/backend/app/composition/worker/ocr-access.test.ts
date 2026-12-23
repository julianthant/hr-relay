import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { ChatGptAccountError, createChatGptAccountService } from "../../../../../src/backend/accounts/chatgpt-account-service.js";
import { attachWorkerOcrMode, composeWorkerOcr, createWorkerOcrModeReader } from "../../../../../src/backend/app/composition/worker/ocr-access.js";
import { CHATGPT_OCR_MODEL } from "../../../../../src/backend/processing/providers/chatgpt-ocr-adapter.js";
import { createIpcRouter, type IpcEndpoint } from "../../../../../src/backend/runtime/workers/worker-ipc-router.js";
import { AuthoritySourceClosureUnprovedError } from "../../../../../src/backend/storage/source-closure.js";
import type { AssistantAccessView } from "../../../../../src/models/dashboard/chatgpt-account.js";
import { OCR_EXTRACTION_REQUEST_HASH } from "../../../../../src/models/processing/ocr/extract-form-page.js";
import { manualClock } from "../../../../../src/rules/time/clock.js";

const key = "synthetic-worker-ocr-bearer";
const clock = manualClock(new Date("2026-10-12T12:00:00.000Z"));
const page = Buffer.from("synthetic image");
const sha256 = createHash("sha256").update(page).digest("hex");
const request = { capability: "ocr.extract" as const, payload: { schemaHash: OCR_EXTRACTION_REQUEST_HASH, value: {
  formType: "oath", sourcePage: 1, instruction: "Read this synthetic page", page: { id: randomUUID(), sha256, bytes: page.length, mediaType: "image/png" },
} } };
const options = () => ({ signal: new AbortController().signal, requestId: randomUUID(), deadlineMonotonicMs: clock.monotonicMs() + 120_000 });
let directory: string, keyFile: string;

beforeEach(() => {
  directory = mkdtempSync(join(realpathSync(tmpdir()), "relay-worker-ocr-key-"));
  keyFile = join(directory, "openai-api-key.env");
  writeFileSync(keyFile, `OPENAI_API_KEY=${key}\n`, { mode: 0o600 });
});
afterEach(() => rmSync(directory, { recursive: true, force: true }));

function workerDependencies() {
  const subscription = {
    withOcrOperation: vi.fn(async () => { throw new ChatGptAccountError("CHATGPT_ACCOUNT_EXPIRED"); }),
    close: vi.fn(async () => {}),
  };
  return { subscription, deps: { clock, assertCurrent() {}, artifacts: { open: async () => Readable.from([page]) },
    createSubscription: vi.fn(() => subscription) } };
}

function endpoint() {
  let receive: Parameters<IpcEndpoint["on"]>[1] | undefined;
  const router = createIpcRouter({ on: (_event, listener) => { receive = listener; },
    off: () => { receive = undefined; }, disconnect() {} }, error => { throw error; });
  return { router, deliver: (message: unknown) => receive?.(message, undefined) };
}

it("uses the production subscription even with a usable key file and asks for no copy mode", async () => {
  const { subscription, deps } = workerDependencies();
  const readMode = vi.fn(async () => "api-key" as const);
  const readKeyFile = vi.fn(() => keyFile);
  const worker = composeWorkerOcr({ ...deps, profile: "production", readMode, keyOptions: { get keyFile() { return readKeyFile(); } } });
  const result = await worker.adapter.invoke(request, options());
  expect(result.response.state).toBe("unavailable");
  expect(deps.createSubscription).toHaveBeenCalledWith(createChatGptAccountService);
  expect(subscription.withOcrOperation).toHaveBeenCalledOnce();
  expect(readMode).not.toHaveBeenCalled();
  expect(readKeyFile).not.toHaveBeenCalled();
  await worker.close();
  expect(subscription.close).toHaveBeenCalledOnce();
});

it("asks the dashboard for the current mode on each copy OCR operation and keeps the key off IPC", async () => {
  const { subscription, deps } = workerDependencies();
  const parent = endpoint(), child = endpoint(), messages: unknown[] = [];
  const sentTo = (target: ReturnType<typeof endpoint>) => (message: unknown, done: (error: Error | null) => void) => {
    messages.push(message);
    target.deliver(message);
    done(null);
  };
  let mode: AssistantAccessView["mode"] = "subscription";
  attachWorkerOcrMode(parent.router, sentTo(child), () => mode);
  const readMode = createWorkerOcrModeReader(child.router, sentTo(parent));
  const fetchApi = vi.fn<typeof fetch>(async (_input, init) => {
    expect(new Headers(init?.headers).get("Authorization") === `Bearer ${key}`).toBe(true);
    return Response.json({ id: "copy-ocr", model: CHATGPT_OCR_MODEL, status: "completed", output: [
      { type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: JSON.stringify({
        formType: "oath", sourcePage: 1, sourceSha256: sha256, readAt: clock.now().toISOString(),
        source: { kind: "provider", providerId: "chatgpt-subscription", modelId: CHATGPT_OCR_MODEL }, pageKind: "blank", record: null,
      }) }] },
    ] });
  });
  const readKeyFile = vi.fn(() => keyFile);
  const worker = composeWorkerOcr({ ...deps, profile: "staging", readMode, keyOptions: { get keyFile() { return readKeyFile(); }, fetch: fetchApi } });
  try {
    expect((await worker.adapter.invoke(request, options())).response.state).toBe("unavailable");
    expect(readKeyFile).not.toHaveBeenCalled();
    mode = "api-key";
    const result = await worker.adapter.invoke(request, options());
    expect(result.response.state).toBe("produced");
    expect(JSON.stringify(result)).not.toContain(key);
    mode = "subscription";
    expect((await worker.adapter.invoke(request, options())).response.state).toBe("unavailable");
    expect(fetchApi).toHaveBeenCalledOnce();
    expect(subscription.withOcrOperation).toHaveBeenCalledTimes(2);
    expect(messages).toHaveLength(6);
    const requestSchema = z.strictObject({ kind: z.literal("ocr-access-request"), requestId: z.uuid() });
    for (const [index, choice] of ["subscription", "api-key", "subscription"].entries()) {
      const { requestId } = requestSchema.parse(messages[index * 2]);
      expect(messages[index * 2 + 1]).toEqual({ kind: "ocr-access-reply", requestId, mode: choice });
    }
    expect(JSON.stringify(messages)).not.toContain(key);
  } finally { await worker.close(); parent.router.close(); child.router.close(); }
});

it("reads a replaced key for the next copy OCR operation and stops when it is removed", async () => {
  const { subscription, deps } = workerDependencies();
  const seen: (string | null)[] = [];
  const fetchApi = vi.fn<typeof fetch>(async (_input, init) => {
    seen.push(new Headers(init?.headers).get("Authorization"));
    return Response.json({}, { status: 401 });
  });
  const worker = composeWorkerOcr({ ...deps, profile: "development", readMode: async () => "api-key", keyOptions: { keyFile, fetch: fetchApi } });
  try {
    await worker.adapter.invoke(request, options());
    writeFileSync(keyFile, "OPENAI_API_KEY=synthetic-replaced-ocr-bearer\n");
    await worker.adapter.invoke(request, options());
    rmSync(keyFile);
    expect((await worker.adapter.invoke(request, options())).response.state).toBe("unavailable");
    expect(seen).toEqual([`Bearer ${key}`, "Bearer synthetic-replaced-ocr-bearer"]);
    expect(subscription.withOcrOperation).not.toHaveBeenCalled();
  } finally { await worker.close(); }
});

it("refuses copy OCR on a lost IPC request before opening the key or using the subscription", async () => {
  const { subscription, deps } = workerDependencies();
  const child = endpoint();
  const readMode = createWorkerOcrModeReader(child.router, (_message, done) => { done(new Error("pipe closed")); });
  const readKeyFile = vi.fn(() => keyFile);
  const worker = composeWorkerOcr({ ...deps, profile: "development", readMode, keyOptions: { get keyFile() { return readKeyFile(); } } });
  try {
    expect((await worker.adapter.invoke(request, options())).response.state).toBe("unavailable");
    expect(subscription.withOcrOperation).not.toHaveBeenCalled();
    expect(readKeyFile).not.toHaveBeenCalled();
  } finally { await worker.close(); child.router.close(); }
});

it("holds worker OCR when it cannot prove closure of the private key source", async () => {
  const { subscription, deps } = workerDependencies();
  let mode: AssistantAccessView["mode"] = "api-key";
  const closure = new AuthoritySourceClosureUnprovedError([new Error("synthetic key source closure failure")]);
  const readKeyFile = vi.fn((): string => { throw closure; });
  const worker = composeWorkerOcr({ ...deps, profile: "development", readMode: async () => mode,
    keyOptions: { get keyFile() { return readKeyFile(); } } });
  expect((await worker.adapter.invoke(request, options())).response.state).toBe("unavailable");
  mode = "subscription";
  expect((await worker.adapter.invoke(request, options())).response.state).toBe("unavailable");
  expect(subscription.withOcrOperation).not.toHaveBeenCalled();
  expect(readKeyFile).toHaveBeenCalledOnce();
  await expect(worker.close()).rejects.toBe(closure);
});
