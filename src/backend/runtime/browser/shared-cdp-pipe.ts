import type { ConnectOverCDPTransport } from "playwright";
import { z } from "zod";
import { JsonValueSchema, type JsonObject, type JsonValue } from "../../../rules/validation/canonical-json.js";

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
  /** Browser sessions the worker opened for page CDP sessions; filtered like the root. */
  readonly browserSessions: Set<string>;
  readonly pending: Set<Promise<void>>;
  readonly detached: Set<string>;
  revoke?: Promise<"detached" | "browser-lost">;
  retiring?: true;
}

interface RoutedCommand {
  readonly sessionId?: string | undefined;
  readonly method: string;
  readonly params?: Command["params"];
}

const MAX_BROWSER_SESSIONS = 4;
/**
 * The dashboard's own Playwright session only opens, sizes and closes tabs, and prints what it receives under its protocol
 * diagnostics. Events that carry page data (requests, headers, cookies, bodies, console output) never reach that session.
 */
const HOST_WITHHELD = /^(?:Audits|Fetch|Log|Network)\.|^Runtime\.(?:consoleAPICalled|exceptionThrown)$/u;
// Network cookie and cache commands act on the whole browser context; only the page-scoped cookie read is kept, and filtered.
const CONTEXT_WIDE_NETWORK = new Set(["Network.clearBrowserCache", "Network.clearBrowserCookies", "Network.deleteCookies",
  "Network.getAllCookies", "Network.setCookie", "Network.setCookies"]);
const COOKIE_READS = new Set(["Storage.getCookies", "Network.getCookies"]);
const Cookies = z.array(z.record(z.string(), JsonValueSchema));
// The fields that name a stored cookie, so a replacement with a past expiry removes exactly that cookie.
const COOKIE_KEY = ["name", "domain", "path", "secure", "httpOnly", "sameSite", "partitionKey"] as const;

function ownsTarget(scope: Scope, target: unknown): boolean {
  return typeof target === "string" && (target === scope.targetId || [...scope.sessions.values()].includes(target));
}

type RootRule = (scope: Scope, command: Command, via: string) => RoutedCommand | undefined;
const owned: RootRule = (scope, command, via) => ownsTarget(scope, command.params?.targetId) ? { ...command, sessionId: via } : undefined;
const plain: RootRule = (_scope, command, via) => ({ sessionId: via, method: command.method });
const ROOT_RULES: Readonly<Record<string, RootRule>> = {
  "Target.setAutoAttach": (scope, command, via) => via !== scope.root || command.params?.autoAttach !== true ? undefined
    : { sessionId: via, method: "Target.autoAttachRelated",
      params: { targetId: scope.targetId, waitForDebuggerOnStart: command.params.waitForDebuggerOnStart === true } },
  "Target.getTargetInfo": (scope, command, via) => {
    const target = command.params?.targetId;
    return target === undefined || ownsTarget(scope, target) ? { sessionId: via, method: command.method, params: { targetId: target ?? scope.targetId } } : undefined;
  },
  "Target.attachToTarget": owned,
  "Browser.getWindowForTarget": owned,
  "Target.detachFromTarget": (scope, command, via) => {
    const session = command.params?.sessionId;
    return typeof session === "string" && scope.sessions.has(session) ? { ...command, sessionId: via } : undefined;
  },
  "Browser.getVersion": plain,
  "Storage.getCookies": plain,
};

function rootCommand(scope: Scope, command: Command, via: string): RoutedCommand {
  const routed = Object.hasOwn(ROOT_RULES, command.method) ? ROOT_RULES[command.method]?.(scope, command, via) : undefined;
  if (routed === undefined) throw new Error("Shared browser refused an unscoped CDP command");
  return routed;
}

function scopedCommand(scope: Scope, command: Command): RoutedCommand {
  if (command.sessionId === undefined) return rootCommand(scope, command, scope.root);
  if (scope.browserSessions.has(command.sessionId)) return rootCommand(scope, command, command.sessionId);
  if (!scope.sessions.has(command.sessionId)) throw new Error("Shared browser CDP session is unavailable");
  if (command.method === "Target.setAutoAttach") return command;
  if (command.method === "Target.detachFromTarget" && typeof command.params?.sessionId === "string"
    && scope.sessions.has(command.params.sessionId)) return command;
  if (!/^(Accessibility|Audits|CSS|DOM|DOMDebugger|DOMSnapshot|Debugger|Emulation|Fetch|Input|Inspector|Log|Network|Overlay|Page|Performance|Runtime)\./u.test(command.method)) {
    throw new Error("Shared browser refused a browser-wide CDP command");
  }
  if (CONTEXT_WIDE_NETWORK.has(command.method)) throw new Error("Shared browser refused a browser-wide CDP command");
  return command;
}

function visibleCookies(cookieHost: string, cookies: unknown) {
  const parsed = Cookies.safeParse(cookies);
  if (!parsed.success) throw new Error("Shared browser returned invalid cookie data");
  return parsed.data.filter(cookie => {
    if (typeof cookie.domain !== "string") return false;
    const domain = cookie.domain.replace(/^\./u, "");
    return cookieHost === domain || cookieHost.endsWith("." + domain);
  });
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
      catch (error) {
        this.#pending.delete(id);
        reject(error instanceof Error ? error : new Error("Shared browser CDP send failed", { cause: error }));
      }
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
    if (scope === undefined) {
      if (message.method === undefined || !HOST_WITHHELD.test(message.method)) this.host.onmessage?.(value);
      return;
    }
    if (message.method === "Target.attachedToTarget") this.#observeAttach(scope, message);
    else if (message.method === "Target.detachedFromTarget") {
      this.#observeDetach(scope, Session.parse(message.params).sessionId);
      this.#deliver(scope, message);
    }
    else this.#deliver(scope, message);
  }

  #deliver(scope: Scope, message: Message): void {
    if (scope.retiring === true) return;
    if (message.sessionId !== scope.root) scope.deliver(message);
    else {
      const { sessionId: _root, ...fromRoot } = message;
      scope.deliver(fromRoot);
    }
  }

  #observeAttach(scope: Scope, message: Message): void {
    const attached = Attached.parse(message.params), target = attached.targetInfo;
    const viaBrowser = message.sessionId === scope.root || scope.browserSessions.has(message.sessionId ?? "");
    if (viaBrowser && target.targetId !== scope.targetId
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

  async #openBrowserSession(scope: Scope): Promise<Message> {
    if (scope.browserSessions.size >= MAX_BROWSER_SESSIONS) throw new Error("Shared browser CDP session limit reached");
    const { sessionId } = Session.parse((await this.#request({ method: "Target.attachToBrowserTarget" })).result);
    scope.browserSessions.add(sessionId);
    this.#ownedSessions.set(sessionId, scope);
    return { result: { sessionId } };
  }

  async #dispatch(scope: Scope, command: Command): Promise<void> {
    const address = command.sessionId === undefined ? { id: command.id } : { id: command.id, sessionId: command.sessionId };
    try {
      const response = command.sessionId === undefined && command.method === "Target.attachToBrowserTarget"
        ? await this.#openBrowserSession(scope) : await this.#request(scopedCommand(scope, command));
      if (COOKIE_READS.has(command.method) && response.result !== undefined) {
        response.result = { cookies: visibleCookies(scope.cookieHost(), response.result.cookies) };
      }
      const { sessionId: _nativeSession, ...reply } = response;
      this.#deliver(scope, { ...reply, ...address });
    } catch (error) {
      this.#deliver(scope, { ...address,
        error: { message: error instanceof Error ? error.message : "Shared browser CDP command failed" } });
    }
  }

  /** A pipe that closed, also under a pending reply, took every session with it: the caller settles on the native close proof. */
  async #detach(sessionId: string): Promise<"detached" | "browser-lost"> {
    if (this.#closed) return "browser-lost";
    let response: Message;
    try { response = await this.#request({ method: "Target.detachFromTarget", params: { sessionId } }); }
    catch (error) { if (!this.#closed) throw error; return "browser-lost"; }
    if (response.error !== undefined) throw new Error("Shared browser CDP detachment was unproved");
    return "detached";
  }

  async #revoke(scope: Scope): Promise<"detached" | "browser-lost"> {
    await Promise.all(scope.pending);
    let outcome: "detached" | "browser-lost" = "detached";
    for (const sessionId of [...scope.browserSessions, scope.root]) {
      if (scope.detached.has(sessionId)) continue;
      if (await this.#detach(sessionId) === "browser-lost") { outcome = "browser-lost"; break; }
      scope.detached.add(sessionId);
    }
    this.#scopes.delete(scope.root);
    for (const session of [scope.root, ...scope.browserSessions, ...scope.sessions.keys()]) this.#ownedSessions.delete(session);
    return outcome;
  }

  /** Removes the matching cookies over private request ids, whose replies never reach the dashboard's Playwright session or its diagnostics. */
  async deleteCookies(domain: RegExp): Promise<void> {
    const matching = async () => {
      const { result, error } = await this.#request({ method: "Storage.getCookies" });
      if (error !== undefined) throw new Error("Shared browser cookie read failed");
      return Cookies.parse(result?.cookies).filter(cookie => typeof cookie.domain === "string" && domain.test(cookie.domain));
    };
    const found = await matching();
    if (found.length === 0) return;
    const expired = found.map((cookie): JsonObject => {
      const named: Record<string, JsonValue> = { value: "", expires: 1 };
      for (const key of COOKIE_KEY) { const value = cookie[key]; if (value !== undefined) named[key] = value; }
      return named;
    });
    const { error } = await this.#request({ method: "Storage.setCookies", params: { cookies: expired } });
    if (error !== undefined || (await matching()).length !== 0) throw new Error("Shared browser cookie removal is unproved");
  }

  async attach(input: Readonly<{ targetId: string; cookieHost(): string; deliver(message: object): void; disconnected(): void }>) {
    const response = await this.#request({ method: "Target.attachToBrowserTarget" });
    const { sessionId: root } = Session.parse(response.result);
    const scope: Scope = { ...input, root, sessions: new Map(), browserSessions: new Set(), pending: new Set(), detached: new Set() };
    this.#scopes.set(root, scope);
    this.#ownedSessions.set(root, scope);
    return Object.freeze({
      send: (command: Command): void => {
        if (scope.retiring === true || this.#closed) throw new Error("Shared browser CDP attachment closed");
        const task = this.#dispatch(scope, command);
        scope.pending.add(task);
        void task.then(() => scope.pending.delete(task), () => scope.pending.delete(task));
      },
      close: (): Promise<"detached" | "browser-lost"> => {
        scope.retiring = true;
        return scope.revoke ??= Promise.resolve().then(() => this.#revoke(scope))
          .then(undefined, (error: unknown) => { delete scope.revoke; throw error; });
      },
    });
  }

}
export function createSharedCdpPipe(upstream: ConnectOverCDPTransport) {
  return new SharedCdpPipe(upstream);
}
