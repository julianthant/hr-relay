export function usesIndependentDialogReferences(storyId: string): boolean {
  const [surface, group] = storyId.split("/");
  if (surface === "shell") return !["filter", "filtered-search", "search"].includes(group);
  if (surface === "notifications") return group === "toast" || group === "result" || group === "bell";
  return ["queue", "sign-in", "run-panel", "run-dialog", "sessions", "notifications", "analytics", "assistant"].includes(surface);
}
