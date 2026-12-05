import { z } from "zod";

export const RuntimeProfileSchema = z.enum(["production", "staging", "development"]);
export type RuntimeProfile = z.infer<typeof RuntimeProfileSchema>;
export const runtimeProfiles = Object.freeze({
  production: Object.freeze({ backendPort: 3938, lockPort: 3939, launcherLockPort: 3944, frontendPort: 5174, namespace: "Relay" } as const),
  staging: Object.freeze({ backendPort: 3941, lockPort: 3942, launcherLockPort: 3945, frontendPort: 5175, namespace: "Relay-staging" } as const),
  development: Object.freeze({ backendPort: 3940, lockPort: 3943, launcherLockPort: 3946, frontendPort: 5176, namespace: "Relay-development" } as const),
});

export function profileForDashboardPort(port: string): RuntimeProfile | undefined {
  return RuntimeProfileSchema.options.find(profile => {
    const { backendPort, frontendPort } = runtimeProfiles[profile];
    return port === String(backendPort) || port === String(frontendPort);
  });
}

const PreviewPortSchema = z.number().int().min(1).max(65535);
const PreviewRuntimeSchema = z.strictObject({
  backendPort: PreviewPortSchema,
  lockPort: PreviewPortSchema,
  frontendPort: PreviewPortSchema,
  storeDirectory: z.string().min(1),
});
const previewPortFields = ["backendPort", "lockPort", "frontendPort"] as const;
const installedPorts = new Set<number>(Object.values(runtimeProfiles).flatMap(
  ({ backendPort, lockPort, launcherLockPort, frontendPort }) => [backendPort, lockPort, launcherLockPort, frontendPort],
));

export type PreviewRuntime = z.infer<typeof PreviewRuntimeSchema>;

export class PreviewRuntimeRefusedError extends Error {
  constructor(readonly field: keyof PreviewRuntime | "launch", reason: string, options?: ErrorOptions) {
    super(`preview runtime ${field}: ${reason}`, options);
    this.name = "PreviewRuntimeRefusedError";
  }
}

export function definePreviewRuntime(input: unknown): PreviewRuntime {
  const launch = PreviewRuntimeSchema.safeParse(input);
  if (!launch.success) {
    const field = PreviewRuntimeSchema.keyof().safeParse(launch.error.issues[0]?.path[0]);
    throw new PreviewRuntimeRefusedError(field.success ? field.data : "launch", "invalid or missing launch value");
  }
  for (const field of previewPortFields) {
    const port = launch.data[field];
    if (installedPorts.has(port) || previewPortFields.some(other => other !== field && launch.data[other] === port)) {
      throw new PreviewRuntimeRefusedError(field, "port must differ from installed and other preview ports");
    }
  }
  return Object.freeze(launch.data);
}

export const RebuildArtifactRootSchema = z.literal(".tracker/data/artifacts");

const RuntimeIsolationSchema = z.strictObject({
  stateRoot: z.literal(".tracker/data"),
  artifactRoot: RebuildArtifactRootSchema,
  backendPort: z.literal(3938),
  lockPort: z.literal(3939),
  frontendPort: z.literal(5174),
  processLockRoot: z.literal(".tracker/data/locks"),
  // Repo-relative roots keep runtime directories separate.
  browserProfileRoot: z.literal(".tracker/data/browsers"),
  browserSessionNamespace: z.literal("hrauto-rebuild"),
});

export type RuntimeIsolation = ReturnType<typeof defineRuntimeIsolation | typeof definePreviewIsolation>;

export function defineRuntimeIsolation(input: unknown, profile: RuntimeProfile) {
  const base = RuntimeIsolationSchema.parse(input);
  if (profile === "production") return Object.freeze(base);
  const { backendPort, frontendPort, lockPort } = runtimeProfiles[profile];
  return Object.freeze({ ...base, backendPort, frontendPort, lockPort });
}

export function definePreviewIsolation(base: Omit<z.infer<typeof RuntimeIsolationSchema>, "backendPort" | "lockPort" | "frontendPort">, { backendPort, lockPort, frontendPort }: PreviewRuntime) {
  return Object.freeze({ ...base, backendPort, lockPort, frontendPort });
}
