import { z } from "zod";

export type TaskTicket = { number: number; branch: string; body: string };
const issuesSchema = z.array(z.object({
  number: z.number().int().positive(), body: z.string().nullable(), author_association: z.string(), pull_request: z.unknown().optional(),
}));
const trusted = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);

async function readPage(page: number): Promise<{ issues: unknown; more: boolean }> {
  const response = await fetch(`https://api.github.com/repos/julianthant/hr-relay/issues?state=open&per_page=100&page=${page}`, {
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error(`Cannot read task tickets: HTTP ${response.status}`);
  return { issues: await response.json(), more: response.headers.get("link")?.includes('rel="next"') === true };
}

export async function resolveTaskTicket(branch: string, read = readPage): Promise<TaskTicket> {
  const matches: TaskTicket[] = [];
  for (let page = 1; ; page++) {
    const { issues, more } = await read(page);
    for (const issue of issuesSchema.parse(issues)) {
      if (issue.pull_request || !issue.body || !trusted.has(issue.author_association)) continue;
      const declarations = [...issue.body.matchAll(/^Branch:[ \t]*`?([^\s`]+)`?[ \t]*\r?$/gmu)];
      if (!declarations.some(match => match[1] === branch)) continue;
      if (declarations.length !== 1) throw new Error(`Ambiguous ticket branch: ${branch}`);
      matches.push({ branch, body: issue.body, number: issue.number });
    }
    if (!more) break;
  }
  const [match] = matches;
  if (!match || matches.length !== 1) throw new Error(`Expected one open ticket for ${branch}, found ${matches.length}`);
  return match;
}

export function requiredTests(body: string, files: readonly string[]): string[] {
  const paths = new Set<string>();
  const plain = body.replace(/(?<![\w*/])([*]{1,3}|_{1,3})([\w./-]+\.test\.[cm]?[jt]sx?)\1(?![\w*/])/gu, "$2");
  for (const [name] of plain.matchAll(/(?<![\w.*?/-])(?:[\w.-]+\/)*[\w.-]+\.test\.[cm]?[jt]sx?\b/gu)) {
    const path = name.replace(/^\.\//u, "");
    const matches = files.filter(file => file.startsWith("tests/") && (file === path || !path.startsWith("tests/") && file.endsWith(`/${path}`)));
    const [file] = matches;
    if (!file || matches.length !== 1) throw new Error(`Expected one tracked test for ${name}, found ${matches.length}`);
    if (file.startsWith("tests/perf/") || !file.endsWith(".test.ts")) throw new Error(`Ineligible task test: ${file}`);
    paths.add(file);
  }
  return [...paths];
}
