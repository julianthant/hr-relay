export const CONFIG_FINGERPRINT = "b".repeat(64);
export const IMPL_FINGERPRINT = "c".repeat(64);
export const INGRESS_SCHEMA_HASH = "a".repeat(64);
export const CONFIG_SNAPSHOT_ID = "44444444-4444-4444-8444-444444444444";

export function provenance(
  paths: readonly string[],
  source: "live" | "derived",
  observedAt: string,
): readonly unknown[] {
  return paths.map((path) => ({
    path,
    source,
    observedAt,
    originalObservedAt: observedAt,
  }));
}
