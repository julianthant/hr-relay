export const runWatchScenario = {
  name: "Tell me when the operator-started run ends",
  message: "Tell me when this run is done.",
  reply: "Watching this run.",
  budget: { largestRequest: 6_000, total: 6_000 },
} as const;
