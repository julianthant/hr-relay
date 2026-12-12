import { registerBundleRoutes } from "./diagnostic-bundles.js";
import { z } from "zod";
import { ArtifactIdSchema, RunIdSchema } from "../../../../rules/identity/ids.js";
import { rawRouteQuery, RunSectionQuerySchema } from "./request-parameters.js";
import type { TrustRouteDeps } from "./trust-types.js";

import { readRunSectionBody } from "../../../runs/queries/run-detail.js";
import {
  prepareLiveDiagnosticArtifactLease,
} from "../../../runs/queries/diagnostic-bundle.js";
import {
  IndexedArtifactBytesMissingError,
} from "../../../runs/queries/artifact-bytes.js";

import { DiagnosticBundleBytesMissingError, SectionUnavailableError } from "../../../runs/commands/refusals.js";

import { verifiedByteResponse } from "./verified-byte-response.js";
import type { DashboardApp } from "./api-types.js";
import { RunDetailSectionSchema } from "../../../../models/dashboard/primitives.js";

const ArtifactPathSchema = z.strictObject({ artifactId: ArtifactIdSchema });
const SectionPathSchema = z.strictObject({ runId: RunIdSchema, section: RunDetailSectionSchema.or(z.literal("explain")) });

export function registerTrustRoutes(app: DashboardApp, deps: TrustRouteDeps): void {
  registerBundleRoutes(app, deps);
  app.get("/artifacts/v1/:artifactId", async (c) => {
    const { artifactId } = ArtifactPathSchema.parse(c.req.param());
    if (deps.diagnosticBundles === undefined) {
      throw new SectionUnavailableError(
        "diagnostic artifact readback is not available: no diagnostic attachment authority is composed",
      );
    }
    const artifact = await liveArtifact(deps.diagnosticBundles, artifactId, c.req.raw.signal);
    return verifiedByteResponse({
      lease: artifact.lease,
      method: c.req.method,
      range: c.req.header("range"),
      profile: "generic",
    });
  });

  app.get("/api/v1/runs/:runId/:section", async (c) => {
    const { runId, section } = SectionPathSchema.parse(c.req.param());
    const { cursor } = RunSectionQuerySchema.parse(rawRouteQuery(c.req.url));
    if (section === "explain") {
      c.header("cache-control", "no-store");
      if (cursor !== undefined || deps.explainReleaseLookup === undefined) throw new SectionUnavailableError("Release Person Lookup evidence is unavailable.");
      return c.json(deps.explainReleaseLookup(runId));
    }
    return c.body(await readRunSectionBody(
      deps.runDetail,
      runId,
      section,
      { cursor, signal: c.req.raw.signal, tab: c.req.header("x-relay-tab") },
    ), 200, { "Content-Type": "application/json" });
  });
}

async function liveArtifact(bundles: NonNullable<TrustRouteDeps["diagnosticBundles"]>,
  artifactId: ReturnType<typeof ArtifactIdSchema.parse>, signal: AbortSignal) {
  try {
    return await prepareLiveDiagnosticArtifactLease(
      {
        runReader: bundles.runReader,
        authority: bundles.authority,
        artifactReader: bundles.artifactReader,
      },
      artifactId,
      signal,
    );
  } catch (error: unknown) {
    if (error instanceof IndexedArtifactBytesMissingError) {
      throw new DiagnosticBundleBytesMissingError(error.message, { cause: error });
    }
    throw error;
  }
}
