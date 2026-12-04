import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createAssistantApiKeyAccount } from "../../../src/backend/accounts/assistant-api-key-account.js";
import { ChatGptAccountError } from "../../../src/backend/accounts/chatgpt-account-service.js";

const key = "synthetic-assistant-bearer-fixture";
const model = "gpt-fixture";
const request = { model, reasoning: { effort: "medium" as const }, input: [{ role: "user" as const, content: "Say hello" }], tools: [] };
let directory: string, keyFile: string;

beforeEach(() => {
  directory = mkdtempSync(join(realpathSync(tmpdir()), "relay-assistant-key-"));
  keyFile = join(directory, "openai-api-key.env");
  writeFileSync(keyFile, `OPENAI_API_KEY=${key}\n`, { mode: 0o600 });
});
afterEach(() => rmSync(directory, { recursive: true, force: true }));

it("lists and infers through the public API using the private file's bearer only in the request header", async () => {
  const received: Array<{ path: string | undefined; method: string | undefined; authenticated: boolean; body: string }> = [];
  let redirectTo: string | undefined;
  const server = createServer(async (incoming, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of incoming) {
      if (!Buffer.isBuffer(chunk)) throw new TypeError("fake API server received a non-Buffer chunk");
      chunks.push(chunk);
    }
    received.push({ path: incoming.url, method: incoming.method, authenticated: incoming.headers.authorization === `Bearer ${key}`, body: Buffer.concat(chunks).toString("utf8") });
    if (redirectTo !== undefined && incoming.url === "/v1/models") {
      response.writeHead(307, { Location: redirectTo }).end();
      return;
    }
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify(incoming.url === "/v1/models" ? { data: [{ id: model }] } : {
      id: "resp_fixture", model, status: "completed", usage: { input_tokens: 2, output_tokens: 1, total_tokens: 3 },
      output: [{ type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Hello" }] }],
    }));
  });
  let redirected = false;
  const otherHost = createServer((_incoming, response) => { redirected = true; response.end(); });
  await new Promise<void>(resolve => { otherHost.listen(0, "localhost", resolve); });
  await new Promise<void>(resolve => { server.listen(0, "127.0.0.1", resolve); });
  try {
    const address = server.address();
    const otherAddress = otherHost.address();
    if (address === null || typeof address === "string") throw new Error("fake API server has no TCP address");
    if (otherAddress === null || typeof otherAddress === "string") throw new Error("redirect server has no TCP address");
    const account = createAssistantApiKeyAccount({ keyFile, fetch: (url, options) => {
      const target = new URL(url instanceof Request ? url.url : url);
      expect(target.origin).toBe("https://api.openai.com");
      return fetch(`http://127.0.0.1:${address.port}${target.pathname}`, options);
    } });
    expect(account).toBeDefined();
    if (account === undefined) throw new Error("fixture key was refused");
    const { catalog, authority } = await account.listAssistantModels();
    expect(catalog.models.map(entry => entry.slug)).toEqual([model]);
    expect(account.revalidateAuthority(authority)).toBe(true);
    expect(account.readAssistantModels()).toEqual(catalog);
    const reply = await account.inferAssistant(request);
    expect(reply).toMatchObject({ responseId: "resp_fixture", usage: { state: "measured", inputTokens: 2, outputTokens: 1, totalTokens: 3 },
      output: [{ content: [{ text: "Hello" }] }] });
    expect(received.map(({ path, method, authenticated }) => ({ path, method, authenticated }))).toEqual([
      { path: "/v1/models", method: "GET", authenticated: true }, { path: "/v1/responses", method: "POST", authenticated: true },
    ]);
    expect(JSON.parse(received[1]?.body ?? "null")).toMatchObject({ ...request, store: false, parallel_tool_calls: false });
    expect(JSON.stringify({ reply, catalog, authority, received })).not.toContain(key);
    redirectTo = `http://localhost:${otherAddress.port}/unexpected`;
    await (await fetch(redirectTo)).text();
    expect(redirected).toBe(true);
    redirected = false;
    await expect(account.listAssistantModels()).rejects.toMatchObject({ code: "CHATGPT_MODELS_UNAVAILABLE" });
    expect(redirected).toBe(false);
  } finally {
    await Promise.all([server, otherHost].map(listener => new Promise<void>((resolve, reject) => {
      listener.close(error => { if (error) reject(error); else resolve(); });
    })));
  }
});

it("refuses a key file readable by the group and keeps echoed credentials out of errors", async () => {
  chmodSync(keyFile, 0o640);
  expect(createAssistantApiKeyAccount({ keyFile })).toBeUndefined();
  chmodSync(keyFile, 0o600);
  const account = createAssistantApiKeyAccount({ keyFile, fetch: async () => Response.json({ data: [{ id: key }] }) });
  if (account === undefined) throw new Error("fixture key was refused");
  const failure = await account.listAssistantModels().catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(ChatGptAccountError);
  if (!(failure instanceof ChatGptAccountError)) throw new Error("expected a typed credential-safe error");
  expect(failure.code).toBe("CHATGPT_MODELS_UNAVAILABLE");
  expect(failure.cause).toBeUndefined();
  expect(failure.message.includes(key)).toBe(false);
});

it("refuses an OCR completion containing a JSON-escaped copy of the key and consumes the operation once", async () => {
  let posts = 0;
  const account = createAssistantApiKeyAccount({ keyFile, fetch: async () => {
    posts++;
    return Response.json({ id: "escaped-ocr-response", model, status: "completed", output: [
      { type: "message", role: "assistant", status: "completed", content: [
        { type: "output_text", text: '{"answer":"\\u0073' + key.slice(1) + '"}' },
      ] },
    ] });
  } });
  if (account === undefined) throw new Error("fixture key was refused");
  await account.withOcrOperation(async operation => {
    const input = { model, instruction: "Return the extraction", input: { kind: "pdf" as const, filename: "page.pdf", base64: "cGFnZQ==" } };
    const refusal = await operation.extractText(input).catch((error: unknown) => error);
    expect(refusal).toMatchObject({ code: "CHATGPT_OCR_INVALID" });
    expect(String(refusal)).not.toContain(key);
    await expect(operation.extractText(input)).rejects.toMatchObject({ code: "CHATGPT_OCR_CANCELLED" });
  });
  expect(posts).toBe(1);
});
