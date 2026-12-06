import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { request, type IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { describe, it } from "vitest";
import { RuntimeAdmission } from "../../../../src/backend/storage/admission/admission.js";
import { createContentAddressedArtifactWriter } from "../../../../src/backend/storage/artifacts/content-addressed-artifact-writer.js";
import { createServerVerifiedArtifactReader } from "../../../../src/backend/storage/artifacts/server-verified-artifact-reader.js";
import { startDashboardHttpServer, type DashboardHttpServer } from "../../../../src/backend/transports/http/http-server.js";
import { verifiedByteResponse } from "../../../../src/backend/transports/http/routes/verified-byte-response.js";
import { type ActorId } from "../../../../src/rules/identity/ids.js";

type TestDashboardEnv = { Variables: { requestActorId: ActorId } };

function getResponse(port: number, path: string): Promise<IncomingMessage> {
  const response = Promise.withResolvers<IncomingMessage>();
  const client = request({ hostname: "127.0.0.1", port, method: "GET", path });
  client.once("response", (incoming) => {
    incoming.on("error", () => undefined);
    response.resolve(incoming);
  });
  client.on("error", response.reject);
  client.end();
  return response.promise;
}

describe("dashboard HTTP request ownership", () => {
  it("waits for a real verified-byte lease to close during server shutdown", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "hrauto-http-verified-shutdown-"));
    let leaseClosed = false;
    const cancelStarted = Promise.withResolvers<void>();
    const releaseCancel = Promise.withResolvers<void>();
    let server: DashboardHttpServer | undefined;
    let cleanup: Promise<unknown> | undefined;
    try {
      const artifacts = createContentAddressedArtifactWriter({
        admission: RuntimeAdmission.issue.syntheticRoots(join(workspace, ".tracker/data"), join(workspace, ".tracker/data/artifacts")),
      });
      const ref = await artifacts.put(Buffer.alloc(2 * 1024 * 1024, 0x4b), {
        mediaType: "application/octet-stream",
      });
      const reader = createServerVerifiedArtifactReader({
        admission: RuntimeAdmission.issue.syntheticRoots(join(workspace, ".tracker/data"), join(workspace, ".tracker/data/artifacts")),
        observeLeaseClosed() {
          leaseClosed = true;
        },
      });
      const app = new Hono<TestDashboardEnv>();
      app.get("/verified-shutdown", async (context) => {
        const actualLease = await reader.prepare(ref, context.req.raw.signal);
        return verifiedByteResponse({
          lease: Object.freeze({
            ref: actualLease.ref,
            async takeBody() {
              const actualReader = (await actualLease.takeBody()).getReader();
              return new ReadableStream<Uint8Array>({
                async pull(controller) {
                  const chunk = await actualReader.read();
                  if (chunk.done) controller.close();
                  else controller.enqueue(chunk.value);
                },
                async cancel(reason) {
                  cancelStarted.resolve();
                  await releaseCancel.promise;
                  await actualReader.cancel(reason);
                },
              });
            },
            dispose: () => actualLease.dispose(),
          }),
          method: context.req.method,
          range: context.req.header("range"),
          profile: "generic",
        });
      });
      server = await startDashboardHttpServer({ app, port: 0 });
      const response = await getResponse(server.port, "/verified-shutdown");
      response.pause();

      let closeSettled = false;
      const closing = server.close().then(() => {
        closeSettled = true;
      });
      cleanup = Promise.allSettled([closing]);
      await cancelStarted.promise;
      await Promise.resolve();
      assert.equal(closeSettled, false, "server.close must remain pending while lease cancellation is pending");
      assert.equal(leaseClosed, false);
      releaseCancel.resolve();
      await closing;
      assert.equal(leaseClosed, true, "server.close must await the selected verified-byte lease disposal");
    } finally {
      releaseCancel.resolve();
      try {
        await (cleanup ?? server?.close());
      } finally {
        await rm(workspace, { recursive: true, force: true });
      }
    }
  });

  it("propagates a real verified-byte route disconnect and settles its lease", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "hrauto-http-verified-route-"));
    const leaseClosed = Promise.withResolvers<void>();
    const transferReported = Promise.withResolvers<Error>();
    let routedRequest: Request | undefined;
    let server: DashboardHttpServer | undefined;
    let closing: Promise<void> | undefined;
    try {
      const artifacts = createContentAddressedArtifactWriter({
        admission: RuntimeAdmission.issue.syntheticRoots(join(workspace, ".tracker/data"), join(workspace, ".tracker/data/artifacts")),
      });
      const ref = await artifacts.put(Buffer.alloc(2 * 1024 * 1024, 0x5a), {
        mediaType: "application/octet-stream",
      });
      const reader = createServerVerifiedArtifactReader({
        admission: RuntimeAdmission.issue.syntheticRoots(join(workspace, ".tracker/data"), join(workspace, ".tracker/data/artifacts")),
        observeLeaseClosed: leaseClosed.resolve,
      });
      const app = new Hono<TestDashboardEnv>();
      app.get("/artifacts/v1/:artifactId", async (context) => {
        routedRequest = context.req.raw;
        assert.equal(context.req.param("artifactId"), ref.id);
        return verifiedByteResponse({
          lease: await reader.prepare(ref, context.req.raw.signal),
          method: context.req.method,
          range: context.req.header("range"),
          profile: "generic",
        });
      });
      server = await startDashboardHttpServer({ app, port: 0, onTransferError: transferReported.resolve });
      const response = await getResponse(server.port, `/artifacts/v1/${ref.id}`);
      response.pause();
      response.destroy();

      await leaseClosed.promise;
      const transferError = await transferReported.promise;
      assert.match(transferError.message, /^dashboard response closed (while waiting for drain|before body write|before finish)$/u);
      assert.equal(routedRequest?.signal.aborted, true);
      await new Promise<void>((resolve) => setImmediate(resolve));
      closing = server.close();
      await closing;
    } finally {
      try {
        if (closing === undefined) await server?.close();
      } finally {
        await rm(workspace, { recursive: true, force: true });
      }
    }
  });
});
