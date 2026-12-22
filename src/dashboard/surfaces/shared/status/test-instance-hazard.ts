export interface ResolvedSystemInstance {
  readonly system: string;
  readonly instance: "prod" | "test";
}

export function testInstanceSystems(
  resolvedInstances: readonly ResolvedSystemInstance[],
): readonly string[] {
  return resolvedInstances.filter(({ instance }) => instance === "test").map(({ system }) => system);
}

export function testInstanceHazardTitle(systems: readonly string[]): string {
  return `TEST ${systems.join(", ")}: nothing reached production.`;
}
