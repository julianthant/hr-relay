export function swapPayRule(code: string): string | undefined {
  if (code.startsWith("N/A") || !code || code.trim() !== code) return undefined;
  const segments = code.split("-");
  if (segments.some(segment => !segment.trim())) return undefined;
  const matches = segments.flatMap((segment, index) =>
    index > 0 && index < segments.length - 1 && (segment === "CT" || segment === "OT") ? [index] : []);
  const index = matches[0];
  if (matches.length !== 1 || index === undefined) return undefined;
  segments[index] = segments[index] === "CT" ? "OT" : "CT";
  return segments.join("-");
}
