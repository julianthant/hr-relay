import assert from "node:assert/strict";
import { request } from "node:http";
import { afterAll, afterEach, describe, it } from "vitest";
import { createProfileFixtureSet } from "../../../../support/helpers/admission-fixture.js";
import { createDiagnosticCaptureService } from "../../../../../src/backend/logs/diagnostics/diagnostic-capture.js";
import { startDashboardHttpServer } from "../../../../../src/backend/transports/http/http-server.js";
import type { ArtifactRef } from "../../../../../src/models/artifacts/artifacts.js";
import { fixtureDescriptor } from "../../../../support/fixtures/descriptor-fixtures.js";
import { RUN_ID, sequentialIdFactory } from "../../../../support/fixtures/phase1f-run-fixtures.js";
import { personLookupQueuedRun } from "../../../../support/helpers/phase1f-executor-harness.js";
import { HASH_B, captureDiagnosticBundle, disposeHttpRouteHarness, harness as createHarness } from "../../../../support/helpers/backend/http-route-harness.js";

const profiles = createProfileFixtureSet();
afterEach(disposeHttpRouteHarness);
afterAll(() => profiles.close());
function harness(options?: Parameters<typeof createHarness>[0]) {
  return createHarness({ ...options, profileFixture: profiles.create });
}

describe("BFF spine flow (start plan -> kernel -> spans -> projection)", () => {

  it("cancels the actual generic verified-byte route lease when its socket disconnects", async () => {
    const leaseClosed = Promise.withResolvers<void>();
    const transferErrors: Error[] = [];
    const h = await harness({ observeArtifactLeaseClosed: leaseClosed.resolve });
    const bytes = Buffer.alloc(2 * 1024 * 1024, 0x5a);
    h.database.authority.runs.enqueue(personLookupQueuedRun({ runId: RUN_ID }));
    const bundle = await createDiagnosticCaptureService({
      authority: h.database.authority,
      artifacts: h.artifacts,
      clock: h.clock,
      ids: sequentialIdFactory("f"),
    }).capture({
      trigger: "operator-request",
      runId: RUN_ID,
      requestedBy: "local-operator",
      configFingerprint: HASH_B,
      descriptorFingerprint: fixtureDescriptor.contractFingerprint,
      fields: [],
      attachments: [{
        kind: "screenshot",
        mediaType: "image/png",
        width: 1024, height: 512,
        bytes,
        sensitivity: "redacted",
      }],
    });
    const attachment = bundle.attachments[0];
    if (attachment === undefined) throw new Error("the diagnostic fixture did not write its attachment");
    const server = await startDashboardHttpServer({
      app: h.app,
      port: 0,
      onTransferError: (error) => transferErrors.push(error),
    });
    try {
      await new Promise<void>((resolve, reject) => {
        const client = request({
          hostname: "127.0.0.1",
          port: server.port,
          method: "GET",
          path: `/artifacts/v1/${attachment.artifactId}`,
        }, (response) => {
          response.once("error", () => undefined);
          response.pause();
          response.destroy();
          resolve();
        });
        client.once("error", reject);
        client.end();
      });

      await leaseClosed.promise;
      assert.ok(h.artifactSourceReads.length > 1);
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.ok(transferErrors.length <= 1, "one disconnected transfer may report at most one local error");
      for (const error of transferErrors) assert.match(error.message, /closed|disconnected/u);
    } finally {
      await server.close();
    }
  });

  it("aborts the actual generic route's preparation before headers when its socket disconnects", async () => {
    const routedSignal = Promise.withResolvers<AbortSignal>();
    const signalAborted = Promise.withResolvers<AbortSignal>();
    const transferErrors: Error[] = [];
    const h = await harness({
      diagnosticBundles: (real) => ({
        ...real,
        artifactReader: Object.freeze({
          verify: (ref: ArtifactRef, signal?: AbortSignal) => real.artifactReader.verify(ref, signal),
          async prepare(ref: ArtifactRef, signal?: AbortSignal) {
            if (signal === undefined) {
              const error = new Error("the real generic route omitted its request signal");
              routedSignal.reject(error);
              throw error;
            }
            routedSignal.resolve(signal);
            await new Promise<void>((resolve) => signal.addEventListener("abort", () => {
              signalAborted.resolve(signal);
              resolve();
            }, { once: true }));
            signal.throwIfAborted();
            return real.artifactReader.prepare(ref, signal);
          },
        }),
      }),
    });
    const bundle = await captureDiagnosticBundle(h);
    const attachment = bundle.attachments[0];
    if (attachment === undefined) throw new Error("the diagnostic fixture did not write its attachment");
    const server = await startDashboardHttpServer({
      app: h.app,
      port: 0,
      onTransferError: (error) => transferErrors.push(error),
    });
    let serverClosed = false;
    try {
      const clientClosed = Promise.withResolvers<void>();
      const client = request({
        hostname: "127.0.0.1",
        port: server.port,
        method: "GET",
        path: `/artifacts/v1/${attachment.artifactId}`,
      });
      client.once("error", () => undefined);
      client.once("close", clientClosed.resolve);
      client.end();
      const signal = await routedSignal.promise;
      assert.equal(signal.aborted, false);
      client.destroy();

      const observedSignal = await signalAborted.promise;
      await clientClosed.promise;
      assert.equal(observedSignal, signal);
      assert.equal(signal.aborted, true);
      assert.match(String(signal.reason), /disconnected before response handoff/u);
      await server.close();
      serverClosed = true;
      assert.deepEqual(
        transferErrors,
        [],
        "an expected pre-handoff client abort must not be mislabeled as a response-transfer failure",
      );
    } finally {
      if (!serverClosed) await server.close();
    }
  });
});
