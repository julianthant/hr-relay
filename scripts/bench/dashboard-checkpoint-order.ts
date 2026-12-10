export type CheckpointLaunchKind = "first-use" | "timed" | "relaunch" | "profiled";

export function checkpointLaunchKinds(runs: number): CheckpointLaunchKind[] {
  return ["first-use", ...Array.from({ length: runs }, () => "timed" as const), "relaunch", "profiled"];
}

export async function launchInOrder<Kind extends string, Result>(
  kinds: readonly Kind[], walk: (kind: Kind) => Promise<{ finish: () => Promise<Result> }>,
): Promise<Result[]> {
  const finished: Result[] = [];
  for (const kind of kinds) finished.push(await (await walk(kind)).finish());
  return finished;
}
