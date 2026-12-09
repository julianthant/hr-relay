import { z } from "zod";
import { DEFAULT_DISPLAY, type Config } from "./schema.js";

export const HOST_PRIMARY_DISPLAY_ENV = "HRAUTO_HOST_PRIMARY_DISPLAY";

const HostDisplayDimensionSchema = z.number().int().positive().max(65_535);

export const HostConfigFactsSchema = z.strictObject({
  primaryDisplay: z.strictObject({
    screenWidth: HostDisplayDimensionSchema,
    screenHeight: HostDisplayDimensionSchema,
  }).nullable(),
});
export type HostConfigFacts = z.infer<typeof HostConfigFactsSchema>;

export function hostConfigFacts(environment: NodeJS.ProcessEnv): HostConfigFacts {
  const published = readPublishedValue(environment);
  return HostConfigFactsSchema.parse({
    primaryDisplay: published === undefined || published === "none" ? null : hostDisplayDefault(environment),
  });
}

export const HostPrimaryDisplayObservationSchema = z.discriminatedUnion("state", [
  z.strictObject({
    state: z.literal("detected"),
    screenWidth: HostDisplayDimensionSchema,
    screenHeight: HostDisplayDimensionSchema,
    source: z.enum(["system_profiler", "powershell", "xrandr"]),
  }),
  z.strictObject({
    state: z.literal("unavailable"),
    reason: z.enum(["unsupported-platform", "no-display", "probe-missing"]),
  }),
]);
export type HostPrimaryDisplayObservation = z.infer<typeof HostPrimaryDisplayObservationSchema>;
const HostPrimaryDisplayValueSchema = z.union([
  z.literal("none"),
  z.string().regex(/^[1-9]\d{0,4}x[1-9]\d{0,4}$/u),
]);
export const HostDisplayProbeSchema = z.custom<() => HostPrimaryDisplayObservation>(
  (value) => typeof value === "function",
);
export type HostDisplayProbe = z.infer<typeof HostDisplayProbeSchema>;

export function encodeHostPrimaryDisplay(observation: HostPrimaryDisplayObservation): string {
  const parsed = HostPrimaryDisplayObservationSchema.parse(observation);
  return parsed.state === "detected"
    ? `${String(parsed.screenWidth)}x${String(parsed.screenHeight)}`
    : "none";
}

function readPublishedValue(env: NodeJS.ProcessEnv): string | undefined {
  const raw = env[HOST_PRIMARY_DISPLAY_ENV];
  if (raw === undefined) return undefined;
  const result = HostPrimaryDisplayValueSchema.safeParse(raw.trim());
  if (!result.success) {
    throw new Error(
      `${HOST_PRIMARY_DISPLAY_ENV} is not a host display value; expected <width>x<height> or none`,
    );
  }
  return result.data;
}
export function hostDisplayDefault(env: NodeJS.ProcessEnv): Config["display"] {
  const published = readPublishedValue(env);
  if (published === undefined || published === "none") return DEFAULT_DISPLAY;
  const [width, height] = published.split("x");
  return {
    screenWidth: HostDisplayDimensionSchema.parse(Number(width)),
    screenHeight: HostDisplayDimensionSchema.parse(Number(height)),
  };
}
export function establishHostPrimaryDisplay(
  probe: HostDisplayProbe,
  env: NodeJS.ProcessEnv,
): string {
  const published = readPublishedValue(env);
  if (published !== undefined) return published;
  const value = encodeHostPrimaryDisplay(probe());
  env[HOST_PRIMARY_DISPLAY_ENV] = value;
  return value;
}

async function establishHostPrimaryDisplayAsync(
  probe: () => Promise<HostPrimaryDisplayObservation>,
  env: NodeJS.ProcessEnv,
): Promise<string> {
  const published = readPublishedValue(env);
  if (published !== undefined) return published;
  const value = encodeHostPrimaryDisplay(await probe());
  return readPublishedValue(env) ?? (env[HOST_PRIMARY_DISPLAY_ENV] = value);
}

export async function hostAwareResolutionEnvironmentAsync(
  probe: () => Promise<HostPrimaryDisplayObservation>,
  env: NodeJS.ProcessEnv = process.env,
): Promise<NodeJS.ProcessEnv> {
  await establishHostPrimaryDisplayAsync(probe, env);
  return env;
}

export function hostPrimaryDisplayEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const published = readPublishedValue(env);
  return published === undefined ? {} : { [HOST_PRIMARY_DISPLAY_ENV]: published };
}
