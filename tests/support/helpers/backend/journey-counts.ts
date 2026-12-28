type JourneyEvent = "requested" | "busy" | "acquired" | "session-started" | "session-ready" | "cleanup-started" | "cleanup-finished";

export function createJourneyCounter(
  env: Readonly<Record<string, string | undefined>>,
  write: (line: string) => void,
): (event: JourneyEvent) => void {
  if (env.GITHUB_ACTIONS !== "true" || env.GITHUB_WORKFLOW !== "Development" || env.SUITE !== "integration") return () => {};
  let pending = 0;
  let batch = 1;
  return event => {
    if (event === "busy") pending++;
    if (event === "busy" && pending < batch) return;
    if (pending && (event === "busy" || event === "acquired")) {
      write(`journey busy=${pending}\n`);
      pending = 0;
      batch = 64;
    }
    if (event !== "busy") write(`journey ${event}=1\n`);
  };
}
