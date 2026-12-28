import assert from "node:assert/strict";
import { request, type IncomingMessage } from "node:http";
import { createServer } from "node:net";
import { Hono } from "hono";
import { afterEach, describe, it } from "vitest";
import { startDashboardHttpServer, type DashboardHttpServer } from "../../../../src/backend/transports/http/http-server.js";
import { type DashboardApp } from "../../../../src/backend/transports/http/routes/api.js";
import { type ActorId } from "../../../../src/rules/identity/ids.js";

type TestDashboardEnv = { Variables: { requestActorId: ActorId } };

const openServers = new Set<DashboardHttpServer>();

async function closeOpenServers(): Promise<void> {
  const servers = [...openServers];
  openServers.clear();
  const settled = await Promise.allSettled(servers.map((server) => server.close()));
  const failures: unknown[] = [];
  for (const result of settled) {
    if (result.status === "rejected") failures.push(result.reason);
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new AggregateError(failures, "dashboard HTTP test cleanup failed");
}

async function startServer(
  app: DashboardApp,
  onTransferError?: (error: Error) => void,
): Promise<DashboardHttpServer> {
  const server = await startDashboardHttpServer({
    app,
    port: 0,
    ...(onTransferError === undefined ? {} : { onTransferError }),
  });
  openServers.add(server);
  return server;
}

async function closeServer(server: DashboardHttpServer): Promise<void> {
  try {
    await server.close();
  } finally {
    openServers.delete(server);
  }
}

interface LoopbackGet {
  readonly response: Promise<IncomingMessage>;
  readonly clientErrors: Error[];
}

function loopbackGet(port: number, path: string): LoopbackGet {
  const response = Promise.withResolvers<IncomingMessage>();
  const clientErrors: Error[] = [];
  const client = request({
    hostname: "127.0.0.1",
    port,
    method: "GET",
    path,
  });
  client.once("response", response.resolve);
  client.on("error", (error) => {
    clientErrors.push(error);
    response.reject(error);
  });
  client.end();
  return { response: response.promise, clientErrors };
}

function errorTree(error: unknown): readonly unknown[] {
  if (error instanceof AggregateError) {
    return [error, ...error.errors.flatMap((nested) => errorTree(nested))];
  }
  return [error];
}

describe("dashboard HTTP request ownership", () => {
  afterEach(closeOpenServers);

  it("preserves an occupied-port refusal and can bind the port after its owner closes", async () => {
    const owner = createServer();
    await new Promise<void>((resolve, reject) => {
      owner.once("error", reject);
      owner.listen(0, "127.0.0.1", resolve);
    });
    const address = owner.address();
    assert.ok(address !== null && typeof address !== "string");
    const port = address.port;
    try {
      await assert.rejects(startDashboardHttpServer({ app: new Hono<TestDashboardEnv>(), port }), (error: unknown) =>
        typeof error === "object" && error !== null && "code" in error && error.code === "EADDRINUSE");
    } finally {
      await new Promise<void>((resolve, reject) => owner.close((error) => error === undefined ? resolve() : reject(error)));
    }
    const recovered = await startDashboardHttpServer({ app: new Hono<TestDashboardEnv>(), port });
    openServers.add(recovered);
    await closeServer(recovered);
  });

  it("answers a refused request before the outer or mounted app and passes the body of an admitted one", async () => {
    const reached: string[] = [];
    const outer = new Hono<TestDashboardEnv>(), mounted = new Hono<TestDashboardEnv>();
    outer.post("*", async c => {
    reached.push(`outer ${await c.req.text()}`);
    return c.body(null, 204);
  });
    mounted.post("*", async c => {
    reached.push(`mounted ${await c.req.text()}`);
    return c.body(null, 204);
  });
    const server = await startDashboardHttpServer({ app: outer, port: 0,
      refuse: async request => await request.clone().text() === "refused" ? new Response("nothing ran", { status: 403 }) : undefined });
    openServers.add(server);
    server.mount(mounted, request => new URL(request.url).pathname === "/mounted");
    const send = async (path: string, body: string) => {
      const reply = await fetch(`http://127.0.0.1:${String(server.port)}${path}`, { method: "POST", body });
      return [reply.status, await reply.text()];
    };
    assert.deepEqual([await send("/outer", "refused"), await send("/mounted", "refused")], [[403, "nothing ran"], [403, "nothing ran"]]);
    assert.deepEqual(reached, []);
    assert.deepEqual([await send("/outer", "one"), await send("/mounted", "two")], [[204, ""], [204, ""]]);
    assert.deepEqual(reached, ["outer one", "mounted two"]);
    await closeServer(server);
  });

  it("adapts a Node request body to the exact web request bytes", async () => {
    const expected = Buffer.from([0x00, 0x01, 0x7f, 0x80, 0xfe, 0xff, 0x44]);
    const received = Promise.withResolvers<Uint8Array>();
    const app = new Hono<TestDashboardEnv>();
    app.post("/body", async (context) => {
      received.resolve(new Uint8Array(await context.req.arrayBuffer()));
      return new Response(null, { status: 204 });
    });
    const server = await startServer(app);
    const response = Promise.withResolvers<IncomingMessage>();
    const client = request({
      hostname: "127.0.0.1",
      port: server.port,
      method: "POST",
      path: "/body",
      headers: { "content-length": String(expected.byteLength) },
    });
    client.once("response", response.resolve);
    client.end(expected);

    const actualResponse = await response.promise;
    actualResponse.resume();
    await new Promise<void>((resolve) => actualResponse.once("end", resolve));
    await closeServer(server);

    assert.equal(actualResponse.statusCode, 204);
    assert.deepEqual(Buffer.from(await received.promise), expected);
  });

  it("aborts the exact routed Request and settles route cleanup when the client disconnects before headers", async () => {
    const routeStarted = Promise.withResolvers<Request>();
    const signalAborted = Promise.withResolvers<AbortSignal>();
    const cleanupSettled = Promise.withResolvers<void>();
    const events: string[] = [];
    const app = new Hono<TestDashboardEnv>();
    app.get("/awaiting", async (context) => {
      const routedRequest = context.req.raw;
      events.push("route-started");
      routeStarted.resolve(routedRequest);
      try {
        await new Promise<void>((resolve) => {
          routedRequest.signal.addEventListener("abort", () => {
            events.push("signal-aborted");
            signalAborted.resolve(routedRequest.signal);
            resolve();
          }, { once: true });
        });
      } finally {
        events.push("cleanup-settled");
        cleanupSettled.resolve();
      }
      return new Response(null, { status: 204 });
    });

    const server = await startServer(app);
    const responses: IncomingMessage[] = [];
    const clientErrors: Error[] = [];
    const clientClosed = Promise.withResolvers<void>();
    const client = request({
      hostname: "127.0.0.1",
      port: server.port,
      method: "GET",
      path: "/awaiting",
    });
    client.on("response", (response) => {
      responses.push(response);
      response.resume();
    });
    client.on("error", (error) => {
      clientErrors.push(error);
    });
    client.once("close", clientClosed.resolve);
    client.end();

    const routedRequest = await routeStarted.promise;
    assert.equal(routedRequest.signal.aborted, false);
    client.destroy();

    const observedSignal = await signalAborted.promise;
    await cleanupSettled.promise;
    await clientClosed.promise;
    assert.equal(observedSignal, routedRequest.signal, "the socket must abort the Request delivered to Hono");
    assert.equal(routedRequest.signal.aborted, true);
    assert.match(String(routedRequest.signal.reason), /disconnected before response handoff/);
    assert.deepEqual(events, ["route-started", "signal-aborted", "cleanup-settled"]);
    assert.equal(responses.length, 0, "a disconnected pre-handoff request must not receive headers");
  });

  it("cancels a backpressured body and reports cancellation failure without an unhandled rejection", async () => {
    const routedRequest = Promise.withResolvers<Request>();
    const cancelStarted = Promise.withResolvers<unknown>();
    const releaseCancel = Promise.withResolvers<void>();
    const cancelSettled = Promise.withResolvers<void>();
    const transferReported = Promise.withResolvers<Error>();
    const transferErrors: Error[] = [];
    const unhandledRejections: unknown[] = [];
    const cancelFailure = new Error("owned body cancellation failed");
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(1024 * 1024).fill(0x5a));
      },
      async cancel(reason) {
        cancelStarted.resolve(reason);
        await releaseCancel.promise;
        cancelSettled.resolve();
        throw cancelFailure;
      },
    });
    const app = new Hono<TestDashboardEnv>();
    app.get("/backpressure", (context) => {
      routedRequest.resolve(context.req.raw);
      return new Response(body, { headers: { "content-type": "application/octet-stream" } });
    });
    const server = await startServer(app, (error) => {
      transferErrors.push(error);
      transferReported.resolve(error);
    });
    const onUnhandledRejection = (reason: unknown): void => {
      unhandledRejections.push(reason);
    };
    process.prependListener("unhandledRejection", onUnhandledRejection);

    try {
      const connection = loopbackGet(server.port, "/backpressure");
      const response = await connection.response;
      response.on("error", (error) => {
        connection.clientErrors.push(error);
      });
      response.pause();
      const requestAtRoute = await routedRequest.promise;
      response.destroy();

      const cancelReason = await cancelStarted.promise;
      assert.equal(requestAtRoute.signal.aborted, true);
      assert.equal(requestAtRoute.signal.reason, cancelReason, "Request abort and body cancel must share one cause");
      releaseCancel.resolve();
      await cancelSettled.promise;
      const reportedError = await transferReported.promise;
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(transferErrors.length, 1, "one failed transfer has one local report");
      assert.ok(errorTree(reportedError).includes(cancelFailure), "the reported outcome must retain cleanup failure identity");
      assert.deepEqual(unhandledRejections, [], "body cancellation rejection must remain owned");
      await assert.rejects(closeServer(server), error => error === reportedError);
    } finally {
      releaseCancel.resolve();
      if (openServers.has(server)) await Promise.allSettled([closeServer(server)]);
      process.removeListener("unhandledRejection", onUnhandledRejection);
    }
  });

  it("waits for owned body cancellation to settle before server.close resolves", async () => {
    const cancelStarted = Promise.withResolvers<void>();
    const releaseCancel = Promise.withResolvers<void>();
    const cancelSettled = Promise.withResolvers<void>();
    const transferErrors: Error[] = [];
    const events: string[] = [];
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(1024 * 1024).fill(0x33));
      },
      async cancel() {
        events.push("body-cancel-started");
        cancelStarted.resolve();
        await releaseCancel.promise;
        events.push("body-cancel-settled");
        cancelSettled.resolve();
      },
    });
    const app = new Hono<TestDashboardEnv>();
    app.get("/owned-body", () => new Response(body));
    const server = await startServer(app, (error) => {
      transferErrors.push(error);
    });
    const connection = loopbackGet(server.port, "/owned-body");
    const response = await connection.response;
    response.on("error", (error) => {
      connection.clientErrors.push(error);
    });
    response.pause();
    events.push("response-owned");

    events.push("close-called");
    const closeSettled = closeServer(server).then(() => {
      events.push("close-settled");
    });
    const cleanup = Promise.allSettled([closeSettled]);
    try {
      await cancelStarted.promise;
      await Promise.resolve();
      assert.deepEqual(events, ["response-owned", "close-called", "body-cancel-started"]);

      releaseCancel.resolve();
      await cancelSettled.promise;
      await closeSettled;
      assert.deepEqual(events, [
        "response-owned",
        "close-called",
        "body-cancel-started",
        "body-cancel-settled",
        "close-settled",
      ]);
      assert.deepEqual(transferErrors, []);
    } finally {
      releaseCancel.resolve();
      await cleanup;
    }
  });

  it("does not hang when a body read finishes after its response already closed", async () => {
    const pullStarted = Promise.withResolvers<void>();
    const releasePull = Promise.withResolvers<void>();
    const app = new Hono<TestDashboardEnv>();
    app.get("/late-body-finish", () => new Response(new ReadableStream<Uint8Array>({
      async pull(controller) {
        pullStarted.resolve();
        await releasePull.promise;
        controller.close();
      },
    })));
    const server = await startServer(app);
    const clientClosed = Promise.withResolvers<void>();
    const client = request({
      hostname: "127.0.0.1",
      port: server.port,
      method: "GET",
      path: "/late-body-finish",
    });
    client.on("error", () => undefined);
    client.once("close", clientClosed.resolve);
    client.end();

    let closeSettled = false;
    let cleanup: Promise<unknown> | undefined;
    try {
      await pullStarted.promise;
      client.destroy();
      await clientClosed.promise;
      releasePull.resolve();
      await new Promise<void>((resolve) => setImmediate(resolve));
      openServers.delete(server);
      const closing = server.close().then(() => {
        closeSettled = true;
      });
      cleanup = Promise.allSettled([closing]);
      for (let turn = 0; turn < 4; turn += 1) {
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      assert.equal(closeSettled, true, "a destroyed response must not retain an endResponse listener forever");
      await closing;
    } finally {
      releasePull.resolve();
      client.destroy();
      if (closeSettled) await cleanup;
    }
  });

  it("destroys the response and retains a throwing local transfer observer until close", async () => {
    const transferFailure = new Error("owned response body failed");
    const observerFailure = new Error("local transfer observer failed");
    const observed = Promise.withResolvers<Error>();
    const app = new Hono<TestDashboardEnv>();
    app.get("/transfer-failure", () => new Response(new ReadableStream<Uint8Array>({
      pull() {
        throw transferFailure;
      },
    })));
    const server = await startServer(app, (error) => {
      observed.resolve(error);
      throw observerFailure;
    });

    const connection = loopbackGet(server.port, "/transfer-failure");
    const clientSettled = connection.response.then((response) => new Promise<void>((resolve) => {
      response.on("error", () => resolve());
      response.on("end", resolve);
      response.resume();
    })).catch((error: unknown) => {
      if (error instanceof Error) connection.clientErrors.push(error);
    });
    const actualObserved = await observed.promise;
    await clientSettled;
    assert.ok(errorTree(actualObserved).includes(transferFailure));

    await assert.rejects(
      closeServer(server),
      (error: unknown) => {
        const tree = errorTree(error);
        assert.ok(tree.includes(transferFailure));
        assert.ok(tree.includes(observerFailure));
        assert.equal(error instanceof AggregateError ? error.cause : undefined, actualObserved);
        return true;
      },
    );
  });

  it("retains an unobserved transfer failure until close refuses success", async () => {
    const transferFailure = new Error("owned response body failed without an observer");
    const app = new Hono<TestDashboardEnv>();
    app.get("/unobserved-transfer-failure", () => new Response(new ReadableStream<Uint8Array>({
      pull() {
        throw transferFailure;
      },
    })));
    const server = await startServer(app);

    const connection = loopbackGet(server.port, "/unobserved-transfer-failure");
    await connection.response.then((response) => new Promise<void>((resolve) => {
      response.on("error", () => resolve());
      response.on("end", resolve);
      response.resume();
    })).catch((error: unknown) => {
      if (error instanceof Error) connection.clientErrors.push(error);
    });
    await new Promise<void>((resolve) => setImmediate(resolve));

    await assert.rejects(closeServer(server), (error: unknown) => {
      const tree = errorTree(error);
      assert.ok(tree.includes(transferFailure));
      assert.match(error instanceof Error ? error.message : String(error), /no local observer/u);
      return true;
    });
  });

  it("retains every completed transfer-observer failure until close", async () => {
    const transferFailures = [
      new Error("first completed transfer failed"),
      new Error("second completed transfer failed"),
    ];
    const observerFailures = [
      new Error("first transfer observer failed"),
      new Error("second transfer observer failed"),
    ];
    const observedTwice = Promise.withResolvers<void>();
    let observedCount = 0;
    const app = new Hono<TestDashboardEnv>();
    app.get("/failed/:index", (context) => {
      const index = Number(context.req.param("index"));
      return new Response(new ReadableStream<Uint8Array>({
        pull() {
          throw transferFailures[index];
        },
      }));
    });
    const server = await startServer(app, () => {
      const failure = observerFailures[observedCount];
      observedCount += 1;
      if (observedCount === 2) observedTwice.resolve();
      if (failure === undefined) throw new Error("unexpected third transfer-observer failure");
      throw failure;
    });

    for (const index of [0, 1]) {
      const connection = loopbackGet(server.port, `/failed/${String(index)}`);
      await connection.response.then((response) => new Promise<void>((resolve) => {
        response.on("error", () => resolve());
        response.on("end", resolve);
        response.resume();
      })).catch((error: unknown) => {
        if (error instanceof Error) connection.clientErrors.push(error);
      });
    }
    await observedTwice.promise;
    await new Promise<void>((resolve) => setImmediate(resolve));

    await assert.rejects(closeServer(server), (error: unknown) => {
      const tree = errorTree(error);
      for (const failure of [...transferFailures, ...observerFailures]) {
        assert.ok(tree.includes(failure), `shutdown must retain ${failure.message}`);
      }
      return true;
    });
  });

  it("does not finish a body when the read fails before the first byte", async () => {
    const transferFailure = new Error("owned response body failed before the first byte");
    const observed: Error[] = [];
    const app = new Hono<TestDashboardEnv>();
    app.get("/body-read-error", () => new Response(new ReadableStream<Uint8Array>({
      pull() {
        throw transferFailure;
      },
    }), { status: 200, headers: { "content-type": "application/octet-stream" } }));
    const server = await startServer(app, (error) => {
      observed.push(error);
    });

    const received: Buffer[] = [];
    const completed: string[] = [];
    const clientErrors: NodeJS.ErrnoException[] = [];
    const settled = Promise.withResolvers<void>();
    const client = request({
      hostname: "127.0.0.1",
      port: server.port,
      method: "GET",
      path: "/body-read-error",
    });
    client.on("response", (response) => {
      response.on("data", (chunk: Buffer) => received.push(chunk));
      response.on("end", () => {
        if (response.complete) completed.push(Buffer.concat(received).toString("utf8"));
        settled.resolve();
      });
      response.on("aborted", () => settled.resolve());
      response.resume();
    });
    client.on("error", (error: NodeJS.ErrnoException) => {
      clientErrors.push(error);
      settled.resolve();
    });
    client.end();

    await settled.promise;
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(completed, [], "a body read error must not complete a response");
    assert.equal(Buffer.concat(received).includes(transferFailure.message), false);
    assert.equal(clientErrors.length, 1);
    assert.equal(clientErrors[0]?.code, "ECONNRESET");
    assert.deepEqual(observed, [transferFailure]);
    await closeServer(server);
  });

  it("streams ordinary success bytes exactly and closes without a transfer error", async () => {
    const expected = Buffer.from([0x00, 0x01, 0x7f, 0x80, 0xfe, 0xff, 0x44]);
    const transferErrors: Error[] = [];
    const app = new Hono<TestDashboardEnv>();
    app.get("/success", () => new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(Uint8Array.from(expected.subarray(0, 3)));
        controller.enqueue(Uint8Array.from(expected.subarray(3)));
        controller.close();
      },
    }), { headers: { "content-type": "application/octet-stream" } }));
    const server = await startServer(app, (error) => {
      transferErrors.push(error);
    });

    const connection = loopbackGet(server.port, "/success");
    const response = await connection.response;
    const chunks: Uint8Array[] = [];
    for await (const chunk of response as AsyncIterable<Uint8Array>) {
      chunks.push(chunk);
    }
    await closeServer(server);

    assert.equal(response.statusCode, 200);
    assert.deepEqual(Buffer.concat(chunks), expected);
    assert.deepEqual(connection.clientErrors, []);
    assert.deepEqual(transferErrors, []);
  });
});
