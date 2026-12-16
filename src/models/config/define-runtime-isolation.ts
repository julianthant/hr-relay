import { z } from "zod";

export const DashboardFrontendModeSchema = z.enum(["vite-dev", "built-bundle"]);

export const RuntimeProfileSchema = z.enum(["production", "staging", "development"]);
export type RuntimeProfile = z.infer<typeof RuntimeProfileSchema>;
export const runtimeProfiles = Object.freeze({
  production: Object.freeze({ backendPort: 3938, lockPort: 3939, launcherLockPort: 3944, frontendPort: 5174, namespace: "Relay" } as const),
  staging: Object.freeze({ backendPort: 3941, lockPort: 3942, launcherLockPort: 3945, frontendPort: 5175, namespace: "Relay-staging" } as const),
  development: Object.freeze({ backendPort: 3940, lockPort: 3943, launcherLockPort: 3946, frontendPort: 5176, namespace: "Relay-development" } as const),
});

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

export const branchProfilePorts = Object.freeze({ first: 18000, last: 18999 });

export const BranchNameSchema = z.string().min(1).refine(name =>
  !["main", "production", "development", "staging", "HEAD", "@"].includes(name)
  && !name.startsWith("-") && !name.endsWith(".") && !name.includes("..") && !name.includes("@{")
  && !/[ ~^:?*\\[]/u.test(name) && !Array.from(name).some(c => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127)
  && name.split("/").every(part => part !== "" && !part.startsWith(".") && !part.endsWith(".lock")));

export function branchFolder(branch: string): string {
  return `branch-${branch.normalize("NFKC").toLowerCase().replace(/[^a-z0-9_-]+/gu, "-").slice(0, 96)}`;
}

export const BranchProfileSchema = z.strictObject({
  branch: BranchNameSchema,
  profile: z.literal("development"),
  folder: z.string(),
  backendPort: PreviewPortSchema,
  lockPort: PreviewPortSchema,
  launcherLockPort: PreviewPortSchema,
  frontendPort: PreviewPortSchema,
}).refine(({ branch, folder, backendPort, lockPort, launcherLockPort, frontendPort }) =>
  folder === branchFolder(branch) && backendPort >= branchProfilePorts.first && frontendPort <= branchProfilePorts.last
  && (backendPort - branchProfilePorts.first) % 4 === 0 && lockPort === backendPort + 1
  && launcherLockPort === backendPort + 2 && frontendPort === backendPort + 3
  && ![backendPort, lockPort, launcherLockPort, frontendPort].some(port => installedPorts.has(port)));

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
  browserProfileRoot: z.literal(".tracker/data/browsers"),
  browserSessionNamespace: z.literal("hrauto-rebuild"),
});

export type RuntimeIsolation = ReturnType<typeof defineRuntimeIsolation>;

export function defineRuntimeIsolation(input: unknown, profile: RuntimeProfile, branch?: { readonly binding: z.infer<typeof BranchProfileSchema> }) {
  const base = RuntimeIsolationSchema.parse(input);
  if (branch !== undefined && profile !== "development") throw new TypeError("branch profile must be development");
  if (profile === "production") return Object.freeze(base);
  const { backendPort, frontendPort, lockPort } = branch === undefined ? runtimeProfiles[profile] : BranchProfileSchema.parse(branch.binding);
  return Object.freeze({ ...base, backendPort, frontendPort, lockPort });
}
