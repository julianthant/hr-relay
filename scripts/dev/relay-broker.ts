import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, linkSync } from "node:fs";
import { createConnection, createServer, type Socket } from "node:net";
import { dirname, join } from "node:path";
import { z } from "zod";
import { noSymlinkAncestry, readPrivateFile, removeExactPath, sameDirectory, statDirectory } from "../../src/backend/storage/configuration/credential-safe-file.js";
import { createPrivateDirectory, writePrivateStage } from "../../src/backend/storage/private-path.js";
import { observeProcessIdentity, ProcessStartIdentitySchema } from "../../src/backend/storage/admission/process-identity.js";
import { DashboardStoppedSchema } from "../../src/models/runtime/dashboard-control.js";
import { publishWindowsPrivateFile } from "../../src/backend/storage/windows-private-path.js";
import { hasUnprovedSourceClosure } from "../../src/backend/storage/source-closure.js";
import { RelayPublicFailure, relayFailureReason } from "./relay-backend.js";

const TokenSchema = z.string().regex(/^[a-f0-9]{64}$/u);
const BrokerSchema = z.strictObject({ port: z.number().int().positive().max(65535), token: TokenSchema,
  pid: z.number().int().positive(), identity: ProcessStartIdentitySchema });
const RequestSchema = z.strictObject({ action: z.enum(["stop", "open"]), nonce: TokenSchema, proof: TokenSchema });
const ResponseSchema = z.union([DashboardStoppedSchema, z.strictObject({ type: z.literal("relay-window-opened") }),
  z.strictObject({ type: z.literal("relay-launcher-failed"), reason: z.string().min(1).max(1024) })]);
const ReplySchema = z.strictObject({ nonce: TokenSchema, proof: TokenSchema, result: ResponseSchema });
type StopResult = z.infer<typeof ResponseSchema>;

function proof(token: string, message: readonly unknown[]): string {
  return createHmac("sha256", Buffer.from(token, "hex")).update(JSON.stringify(message)).digest("hex");
}

function equalProof(left: string, right: string): boolean { return timingSafeEqual(Buffer.from(left, "hex"), Buffer.from(right, "hex")); }

function readBroker(directory: string) {
  if (!noSymlinkAncestry(directory, new Map())) return undefined;
  statDirectory(directory, "launcher", 0o700);
  const file = readPrivateFile(join(directory, "broker.json"), { label: "launcher", maxBytes: 4096,
    allowedLinkCounts: process.platform === "win32" ? [1] : [1, 2] });
  if (file === undefined) return undefined;
  try { return { ...file, value: BrokerSchema.parse(JSON.parse(file.bytes.toString("utf8"))) }; }
  catch (error) { throw new Error("relay-launcher-control-invalid", { cause: error }); }
}

const LIVE_WAIT_MS = 5000;

function sameOwner(pid: number, identity: z.infer<typeof ProcessStartIdentitySchema>): boolean {
  const observed = observeProcessIdentity(pid);
  return observed.state === "alive" && observed.identity.platform === identity.platform && observed.identity.startToken === identity.startToken;
}

export async function openLiveRelay(directory: string): Promise<void> {
  const deadline = Date.now() + LIVE_WAIT_MS;
  for (;;) {
    const broker = readBroker(directory);
    if (broker !== undefined && sameOwner(broker.value.pid, broker.value.identity)) {
      const response = await requestBroker(directory, "open");
      if (response.type !== "relay-window-opened") throw new Error("relay-window-not-ready");
      return;
    }
    if (Date.now() > deadline) throw new Error("relay-launcher-not-ready");
    await new Promise(resolve => { setTimeout(resolve, 50); });
  }
}

function publishBroker(directory: string, bytes: Buffer): void {
  if (!publishExclusive(directory, "broker.json", bytes)) throw new Error("relay-launcher-publication-failed");
}

function publishExclusive(directory: string, name: string, bytes: Buffer): boolean {
  const stage = join(directory, `broker.${randomBytes(16).toString("hex")}.stage`);
  writePrivateStage(stage, bytes);
  const staged = readPrivateFile(stage, { label: "launcher", maxBytes: 4096 });
  if (staged === undefined) throw new Error("relay-launcher-control-unpublished");
  let releaseStage = true;
  try {
    const target = join(directory, name);
    if (process.platform === "win32") {
      return publishWindows(target);
    }
    return linkBroker(stage, target);
  } finally { if (releaseStage) removeExactPath(stage, staged.identity, true, "relay-launcher-control-changed"); }

  function publishWindows(target: string) {
    try {
      publishWindowsPrivateFile(stage, target);
    } catch (error) {
      releaseStage = !hasUnprovedSourceClosure(error);
      if (releaseStage && existsSync(target)) return false;
      throw new Error("relay-launcher-publication-failed", { cause: error });
    }
    return true;
  }
}

function linkBroker(stage: string, target: string) {
  try { linkSync(stage, target); }
  catch (error) { if (error instanceof Error && "code" in error && error.code === "EEXIST") return false; throw error; }
  return true;
}

function removeBroker(directory: string, original: NonNullable<ReturnType<typeof readBroker>>): void {
  const current = readBroker(directory);
  if (current === undefined || !sameDirectory(current.identity, original.identity) || !current.bytes.equals(original.bytes)) throw new Error("relay-launcher-control-changed");
  removeExactPath(join(directory, "broker.json"), original.identity, false, "relay-launcher-control-changed");
}

function readFrame(socket: Socket, receive: (value: unknown) => void): void {
  let bytes = Buffer.alloc(0);
  socket.on("data", (chunk: Buffer) => {
    bytes = Buffer.concat([bytes, chunk]);
    if (bytes.length > 4096) { socket.destroy(new Error("relay-control-frame-too-large")); return; }
    const end = bytes.indexOf(10);
    if (end === -1) return;
    socket.removeAllListeners("data");
    if (end !== bytes.length - 1) { socket.destroy(new Error("relay-control-frame-invalid")); return; }
    try { receive(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, end)))); }
    catch (error) { socket.destroy(error instanceof Error ? error : new Error("relay-control-frame-invalid")); }
  });
}

export async function reopenRelay(directory: string): Promise<boolean> {
  const broker = readBroker(directory);
  if (broker === undefined || !sameOwner(broker.value.pid, broker.value.identity)) return false;
  const response = await requestBroker(directory, "open");
  if (response.type !== "relay-window-opened") throw new Error("relay-window-not-ready");
  return true;
}

export async function requestBroker(directory: string, action: "stop" | "open"): Promise<StopResult> {
  const broker = readBroker(directory);
  if (broker === undefined) throw new Error("relay-launcher-not-running");
  if (!sameOwner(broker.value.pid, broker.value.identity)) throw new Error("relay-launcher-owner-gone");
  const nonce = randomBytes(32).toString("hex");
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host: "127.0.0.1", port: broker.value.port });
    let received = false;
    socket.once("error", reject);
    socket.once("close", () => { if (!received) reject(new Error("relay-stop-closure-unproved")); });
    socket.once("connect", () => { socket.write(`${JSON.stringify({ action, nonce, proof: proof(broker.value.token, ["relay-control", action, nonce]) })}\n`); });
    readFrame(socket, value => {
      const reply = ReplySchema.parse(value);
      if (reply.nonce !== nonce || !equalProof(reply.proof, proof(broker.value.token, ["relay-result", action, nonce, reply.result]))) throw new Error("relay-stop-response-unauthenticated");
      received = true;
      const response = reply.result;
      if (response.type === "relay-launcher-failed") reject(new RelayPublicFailure(response.reason));
      else resolve(response);
      socket.end();
    });
  });
}

type Control = {
  stop(): void;
  reopen(): Promise<void>;
  failures: unknown[];
  writeError(message: string): void;
};

type Broker = { token: string; control: Control; outcome: Promise<StopResult>; sockets: Set<Socket> };

function acceptSocket(broker: Broker, socket: Socket) {
  const { sockets } = broker;
  sockets.add(socket);
  socket.on("close", () => { sockets.delete(socket); });
  socket.on("error", () => { socket.destroy(); });
  socket.setTimeout(5000, () => { socket.destroy(new Error("relay-control-request-timeout")); });
  readFrame(socket, value => handleRequest(broker, socket, value));
}

function handleRequest({ token, control, outcome }: Broker, socket: Socket, value: unknown) {
  const destroy = () => { socket.destroy(); };
  const request = RequestSchema.safeParse(value);
  if (!request.success || !equalProof(request.data.proof, proof(token, ["relay-control", request.data.action, request.data.nonce]))) {
    socket.destroy(new Error("relay-control-refused")); return;
  }
  socket.setTimeout(0);
  const { action, nonce } = request.data;
  if (action === "stop") control.stop();
  const response: Promise<StopResult> = action === "stop" ? outcome : control.reopen().then(() => ({ type: "relay-window-opened" as const }), error => {
    const reason = relayFailureReason(error);
    control.writeError(reason);
    return { type: "relay-launcher-failed" as const, reason };
  });
  void response.then(result => { socket.end(`${JSON.stringify({ nonce, result, proof: proof(token, ["relay-result", action, nonce, result]) })}\n`, destroy); });
}

function brokerServer(token: string, control: Control, outcome: Promise<StopResult>) {
  const sockets = new Set<Socket>();
  const broker = { token, control, outcome, sockets };
  const server = createServer(socket => acceptSocket(broker, socket));
  server.maxConnections = 16;
  return { sockets, server };
}

export async function withBroker(directory: string, control: Control, run: (finish: (result: StopResult) => void) => Promise<number>) {
  if (!noSymlinkAncestry(dirname(directory), new Map())) createPrivateDirectory(dirname(directory), { recursive: true, mode: 0o700 });
  createPrivateDirectory(directory, { recursive: true, mode: 0o700 });
  statDirectory(directory, "launcher", 0o700);
  const stale = readBroker(directory);
  if (stale !== undefined) removeBroker(directory, stale);
  const self = observeProcessIdentity(process.pid);
  if (self.state !== "alive") throw new Error("relay-launcher-identity-unavailable");
  const token = randomBytes(32).toString("hex");
  const { promise: outcome, resolve: complete } = Promise.withResolvers<StopResult>();
  const { server, sockets } = brokerServer(token, control, outcome);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen({ host: "127.0.0.1", port: 0, exclusive: true }, resolve);
  });
  server.on("error", error => {
    control.failures.push(error);
    control.stop();
  });
  let owned: ReturnType<typeof readBroker>;
  try {
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("relay-launcher-listener-unproved");
    publishBroker(directory, Buffer.from(JSON.stringify(BrokerSchema.parse({
      port: address.port, token, pid: process.pid, identity: self.identity,
    }))));
    owned = readBroker(directory);
    if (owned === undefined) throw new Error("relay-launcher-control-unpublished");
    return await run(result => {
      if (owned === undefined) throw new Error("relay-launcher-control-unpublished");
      removeBroker(directory, owned);
      owned = undefined;
      complete(result);
    });
  } finally {
    try { if (owned !== undefined) removeBroker(directory, owned); }
    finally {
      complete({ type: "relay-launcher-failed", reason: "The launcher operation failed before a verified backend stop." });
      await Promise.resolve();
      closePending(sockets);
      await new Promise<void>((resolve, reject) => { server.close(error => { if (error) reject(error); else resolve(); }); });
    }
  }
}

function closePending(sockets: Set<Socket>) {
  for (const socket of sockets) if (!socket.writableEnded) socket.destroy();
}
