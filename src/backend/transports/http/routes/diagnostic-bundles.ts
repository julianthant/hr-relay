import { z } from "zod";
import { ArtifactIdSchema, DiagnosticBundleIdSchema } from "../../../../rules/identity/ids.js";
import type { TrustRouteDeps } from "./trust-types.js";
import {
  readDiagnosticBundle,
  readDiagnosticBundleAttachment,
} from "../../../runs/queries/diagnostic-bundle.js";
import { SectionUnavailableError } from "../../../runs/commands/refusals.js";

import { verifiedByteResponse } from "./verified-byte-response.js";
import type { DashboardApp } from "./api-types.js";

const BundlePathSchema = z.strictObject({ bundleId: DiagnosticBundleIdSchema });
const BundleAttachmentPathSchema = BundlePathSchema.extend({ artifactId: ArtifactIdSchema });

export function registerBundleRoutes(app: DashboardApp, deps: TrustRouteDeps): void {
  app.use("/api/v1/diagnostic-bundles/*", async (c, next) => {
    await next();
    c.header("cache-control", "no-store");
    c.header("x-content-type-options", "nosniff");
  });

  app.get("/api/v1/diagnostic-bundles/:bundleId/manifest", async (c) => {
    const { bundleId } = BundlePathSchema.parse(c.req.param());
    if (deps.diagnosticBundles === undefined) {
      throw new SectionUnavailableError("diagnostic bundle readback is not available: no diagnostic bundle authority is composed");
    }
    const bundle = await readDiagnosticBundle(
      deps.diagnosticBundles,
      bundleId,
      undefined,
      c.req.raw.signal,
    );
    return new Response(bundle.manifest, {
      status: 200,
      headers: {
        "content-type": "application/json; charset=utf-8",
        "content-disposition": `attachment; filename="${bundle.wire.bundleId}.json"`,
        "cache-control": "no-store",
      },
    });
  });

  app.get("/api/v1/diagnostic-bundles/:bundleId/attachments/:artifactId", async (c) => {
    const { bundleId, artifactId } = BundleAttachmentPathSchema.parse(c.req.param());
    if (deps.diagnosticBundles === undefined) {
      throw new SectionUnavailableError(
        "diagnostic attachment readback is not available: no diagnostic attachment authority is composed",
      );
    }
    const attachment = await readDiagnosticBundleAttachment(
      deps.diagnosticBundles,
      bundleId,
      artifactId,
      c.req.raw.signal,
    );
    return verifiedByteResponse({
      lease: attachment.lease,
      method: c.req.method,
      range: c.req.header("range"),
      profile: "bundle",
    });
  });
}
