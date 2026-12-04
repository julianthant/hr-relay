import type { ConnectOverCDPTransport } from "playwright";
import { z } from "zod";
import { JsonValueSchema } from "../../../rules/validation/canonical-json.js";

const parameters = z.record(z.string(), JsonValueSchema);
export const WorkerCdpCommandSchema = z.strictObject({
  id: z.number().int().positive().max(2 ** 31 - 1),
  method: z.string().min(1).max(120),
  params: parameters.optional(),
  sessionId: z.string().min(1).max(64).optional(),
});
type Command = z.infer<typeof WorkerCdpCommandSchema>;
export function workerCdpCommand(message: object): Command {
  return WorkerCdpCommandSchema.parse(JSON.parse(JSON.stringify(message)));
}
const NativeMessage = z.object({
  id: z.number().int().optional(),
  method: z.string().optional(),
  params: parameters.optional(),
  sessionId: z.string().optional(),
  result: parameters.optional(),
  error: z.object({ message: z.string() }).optional(),
});
type Message = z.infer<typeof NativeMessage>;
const Session = z.object({ sessionId: z.string().min(1) });
const Attached = Session.extend({ targetInfo: z.object({
  targetId: z.string().min(1), type: z.string(), openerId: z.string().optional(), url: z.string(),
}), waitingForDebugger: z.boolean() });

interface Scope {
  readonly root: string;
  readonly targetId: string;
  readonly deliver: (message: object) => void;
  readonly disconnected: () => void;
  readonly cookieHost: () => string;
  readonly sessions: Map<string, string>;
  readonly pending: Set<Promise<void>>;
  revoke?: Promise<void>;
}

interface RoutedCommand {
  readonly sessionId?: string | undefined;
  readonly method: string;
  readonly params?: Command["params"];
}

function rootCommand(scope: Scope, command: Command): RoutedCommand {
  const sessionId = scope.root;
  const target = command.params?.targetId;
  const ownsTarget = target === scope.targetId || [...scope.sessions.values()].includes(String(target));
  switch (command.method) {
    case "Target.setAutoAttach":
      if (command.params?.autoAttach !== true) break;
      return { sessionId, method: "Target.autoAttachRelated",
        params: { targetId: scope.targetId, waitForDebuggerOnStart: command.params.waitForDebuggerOnStart === true } };
    case "Target.getTargetInfo":
      if (target !== undefined && !ownsTarget) break;
      return { sessionId, method: command.method, params: { targetId: target ?? scope.targetId } };
    case "Target.attachToTarget":
    case "Browser.getWindowForTarget":
      if (ownsTarget) return { ...command, sessionId };
      break;
    case "Target.detachFromTarget":
      if (typeof command.params?.sessionId === "string" && scope.sessions.has(command.params.sessionId)) return { ...command, sessionId };
      break;
    case "Browser.getVersion":
    case "Storage.getCookies": return { sessionId, method: command.method };
  }
  throw new Error("Shared browser refused an unscoped CDP command");
}

function scopedCommand(scope: Scope, command: Command): RoutedCommand {
  if (command.sessionId === undefined) return rootCommand(scope, command);
  if (!scope.sessions.has(command.sessionId)) throw new Error("Shared browser CDP session is unavailable");
  if (command.method === "Target.setAutoAttach") return command;
  if (command.method === "Target.detachFromTarget" && typeof command.params?.sessionId === "string"
    && scope.sessions.has(command.params.sessionId)) return command;
  if (!/^(Accessibility|Audits|CSS|DOM|DOMDebugger|DOMSnapshot|Debugger|Emulation|Fetch|Input|Inspector|Log|Network|Overlay|Page|Performance|Runtime)\./u.test(command.method)) {
    throw new Error("Shared browser refused a browser-wide CDP command");
  }
  return command;
}

class SharedCdpPipe {
  readonly host: ConnectOverCDPTransport;
  readonly #upstream: ConnectOverCDPTransport;
  readonly #scopes = new Map<string, Scope>();
  readonly #ownedSessions = new Map<string, Scope>();
  readonly #pending = new Map<number, Readonly<{ resolve: (message: Message) => void; reject: (error: Error) => void }>>();
  #sequence = 0;
  #closed = false;

  constructor(upstream: ConnectOverCDPTransport) {
    this.#upstream = upstream;
    this.host = { send: message => upstream.send(message), close: () => upstream.close() };
    upstream.onmessage = value => this.#receive(value);
    upstream.onclose = reason => this.#disconnect(reason);
  }

  #disconnect(reason?: string): void {
    if (this.#closed) return;
    this.#closed = true;
    for (const entry of this.#pending.values()) entry.reject(new Error("Shared browser CDP pipe closed"));
    this.#pending.clear();
    for (const scope of this.#scopes.values()) scope.disconnected();
    this.host.onclose?.(reason);
  }

  #request(command: RoutedCommand): Promise<Message> {
    if (this.#closed) return Promise.reject(new Error("Shared browser CDP pipe closed"));
    const id = --this.#sequence;
    if (id <= -(2 ** 31)) return Promise.reject(new Error("Shared browser CDP request sequence exhausted"));
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve, reject });
      try { this.#upstream.send({ ...command, id }); }
      catch (error) { this.#pending.delete(id); reject(error); }
    });
  }

  #receive(value: object): void {
    const message = NativeMessage.parse(value);
    if (message.id !== undefined && message.id < 0) {
      const response = this.#pending.get(message.id);
      this.#pending.delete(message.id);
      response?.resolve(message);
      return;
    }
    const sessionId = message.sessionId;
    const scope = sessionId === undefined ? undefined : this.#ownedSessions.get(sessionId);
    if (scope === undefined) { this.host.onmessage?.(value); return; }
    if (message.method === "Target.attachedToTarget") this.#observeAttach(scope, message);
    else if (message.method === "Target.detachedFromTarget") {
      this.#observeDetach(scope, Session.parse(message.params).sessionId);
      this.#deliver(scope, message);
    }
    else this.#deliver(scope, message);
  }

  #deliver(scope: Scope, message: Message): void {
    if (scope.revoke !== undefined) return;
    if (message.sessionId !== scope.root) scope.deliver(message);
    else {
      const { sessionId: _root, ...fromRoot } = message;
      scope.deliver(fromRoot);
    }
  }

  #observeAttach(scope: Scope, message: Message): void {
    const attached = Attached.parse(message.params), target = attached.targetInfo;
    if (message.sessionId === scope.root && target.targetId !== scope.targetId
      && (target.openerId === undefined || ![...scope.sessions.values()].includes(target.openerId))) {
      void this.#refuseAttach(scope, attached).catch(() => scope.disconnected());
      return;
    }
    scope.sessions.set(attached.sessionId, target.targetId);
    this.#ownedSessions.set(attached.sessionId, scope);
    this.#deliver(scope, message);
  }

  async #refuseAttach(scope: Scope, attached: z.infer<typeof Attached>): Promise<void> {
    if (attached.waitingForDebugger) {
      await this.#request({ sessionId: attached.sessionId, method: "Runtime.runIfWaitingForDebugger" });
    }
    await this.#request({ sessionId: scope.root, method: "Target.detachFromTarget", params: { sessionId: attached.sessionId } });
  }

  #observeDetach(scope: Scope, sessionId: string): void {
    this.#ownedSessions.delete(sessionId);
    scope.sessions.delete(sessionId);
  }

  async #dispatch(scope: Scope, command: Command): Promise<void> {
    const address = command.sessionId === undefined ? { id: command.id } : { id: command.id, sessionId: command.sessionId };
    try {
      const response = await this.#request(scopedCommand(scope, command));
      if (command.method === "Storage.getCookies" && response.result !== undefined) {
        const cookieHost = scope.cookieHost(), cookies = response.result.cookies;
        if (!Array.isArray(cookies)) throw new Error("Shared browser returned invalid cookie data");
        response.result = { cookies: cookies.filter(cookie => {
          if (cookie === null || typeof cookie !== "object" || Array.isArray(cookie) || typeof cookie.domain !== "string") return false;
          const domain = cookie.domain.replace(/^\./u, "");
          return cookieHost === domain || cookieHost.endsWith("." + domain);
        }) };
      }
      const { sessionId: _nativeSession, ...reply } = response;
      this.#deliver(scope, { ...reply, ...address });
    } catch (error) {
      this.#deliver(scope, { ...address,
        error: { message: error instanceof Error ? error.message : "Shared browser CDP command failed" } });
    }
  }

  async #revoke(scope: Scope): Promise<void> {
    await Promise.all(scope.pending);
    if (!this.#closed) {
      const response = await this.#request({ method: "Target.detachFromTarget", params: { sessionId: scope.root } });
      if (response.error !== undefined) throw new Error("Shared browser CDP detachment was unproved");
    }
    this.#scopes.delete(scope.root);
    this.#ownedSessions.delete(scope.root);
    for (const session of scope.sessions.keys()) this.#ownedSessions.delete(session);
  }

  async attach(input: Readonly<{ targetId: string; cookieHost(): string; deliver(message: object): void; disconnected(): void }>) {
    const response = await this.#request({ method: "Target.attachToBrowserTarget" });
    const { sessionId: root } = Session.parse(response.result);
    const scope: Scope = { ...input, root, sessions: new Map(), pending: new Set() };
    this.#scopes.set(root, scope);
    this.#ownedSessions.set(root, scope);
    return Object.freeze({
      send: (command: Command): void => {
        if (scope.revoke !== undefined || this.#closed) throw new Error("Shared browser CDP attachment closed");
        const task = this.#dispatch(scope, command);
        scope.pending.add(task);
        void task.then(() => scope.pending.delete(task), () => scope.pending.delete(task));
      },
      close: (): Promise<void> => scope.revoke ??= Promise.resolve().then(() => this.#revoke(scope)),
    });
  }

}
export function createSharedCdpPipe(upstream: ConnectOverCDPTransport) {
  return new SharedCdpPipe(upstream);
}
