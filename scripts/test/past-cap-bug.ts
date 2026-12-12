import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { z } from "zod";
import { maskTestDiagnostic } from "./test-diagnostic.js";

const reportSchema = z.object({
  shard: z.string().min(1),
  testResults: z.array(z.object({ name: z.string(), status: z.string(), message: z.string().optional() })),
});
const inputSchema = z.object({
  root: z.string().min(1), runId: z.string().min(1), runUrl: z.string().min(1), sha: z.string().min(1),
  jobUrls: z.record(z.string(), z.string()), reports: z.array(reportSchema),
});
const retryableStatuses = [403, 429];
const secondaryLimitSeconds = 60;
const messageLimit = 1000;
const shardTemp = /(?:(?<=file:\/\/)|(?<![\w./-]))\/(?:dev\/shm\/relay-tmp\.[\w-]+|home\/runner\/work\/_temp|tmp)(?![\w-]|\.\w)/gu;
const reportReserveMs = 30_000;
const bugTitle = "ci / past-cap-red-files";
const macFixesMilestone = 2;
const macReliabilityParentId = 6845004172;
const ticketLines = [
  "Outcome: The integration tests reported below pass on development.",
  "Stop when: The causes are documented and each failing file has a passing CI result after its fix.",
  "Owned paths: The reported test files and the source modules responsible for their failures.",
  "Branch: task/ci/past-cap-red-files",
  "Checks: Task CI on the pushed SHA and the affected past-cap shards on development.",
  "Skills: worker, diagnose, tdd, done-check, pr",
  "Tier: normal",
  "Kind: backend",
  "Milestone: Mac fixes",
  "Parent: #2535",
  "Blocked by: none",
  "Gate: none",
];

export type RunBug = { title: string; body: string };
export type SendResult = { status: number; retryAfterSeconds?: number };
export type Send = (request: { kind: "create" | "comment"; issue?: number; bug: RunBug }) => Promise<SendResult>;

export function readPastCapReports(dir: string): { shard: string; testResults: unknown }[] {
  return readdirSync(dir, { recursive: true, encoding: "utf8" }).filter(name => name.endsWith(".json")).map(name => ({
    shard: /past-cap-report-(\d+)/u.exec(name)?.[1] ?? name,
    ...z.object({ testResults: z.unknown() }).parse(JSON.parse(readFileSync(join(dir, name), "utf8"))),
  }));
}

export function pastCapRunBug(input: unknown): { files: string[]; bug: RunBug } {
  const { root, runId, runUrl, sha, jobUrls, reports } = inputSchema.parse(input);
  const failed = new Map<string, { shard: string; message: string }>();
  for (const report of reports) {
    for (const result of report.testResults) {
      if (result.status !== "passed") failed.set(relative(root, result.name), { shard: report.shard, message: result.message ?? "" });
    }
  }
  const files = [...failed.keys()].sort((a, b) => a.localeCompare(b));
  const lines = files.map(file => {
    const { shard, message } = failed.get(file) ?? { shard: "", message: "" };
    const link = jobUrls[shard] === undefined ? `shard ${shard}` : `[shard ${shard}](${jobUrls[shard]})`;
    const diagnostic = maskTestDiagnostic(message, shardTemp, root).slice(0, messageLimit);
    return `- ${file} (${link})${diagnostic ? `\n\n  \`\`\`\n  ${diagnostic.split("\n").join("\n  ")}\n  \`\`\`` : ""}`;
  });
  const body = [`Past-cap run [${runId}](${runUrl}) on ${sha} reported these failures.`, "", ...lines].join("\n");
  return { files, bug: { title: bugTitle, body } };
}

export function retryDelaySeconds(headers: Readonly<Record<string, string>>, nowSeconds: number): number | undefined {
  const retryAfter = Number(headers["retry-after"]);
  if (retryAfter > 0) return retryAfter;
  const reset = Number(headers["x-ratelimit-reset"]);
  return headers["x-ratelimit-remaining"] === "0" && reset > 0 ? Math.max(0, reset - nowSeconds) : undefined;
}

export async function fileRunBug(input: {
  bug: RunBug; openIssue?: number; send: Send; sleep: (ms: number) => Promise<void>; remainingMs: () => number;
}): Promise<boolean> {
  const request = { kind: input.openIssue === undefined ? "create" as const : "comment" as const, issue: input.openIssue, bug: input.bug };
  const first = await input.send(request);
  if (first.status === 201) return true;
  if (!retryableStatuses.includes(first.status)) return false;
  const waitMs = (first.retryAfterSeconds ?? secondaryLimitSeconds) * 1000;
  if (waitMs > input.remainingMs() - reportReserveMs) return false;
  await input.sleep(waitMs);
  return (await input.send(request)).status === 201;
}

export function ghSend(repo: string): Send {
  return async ({ kind, issue, bug }) => {
    const path = kind === "create" ? `repos/${repo}/issues` : `repos/${repo}/issues/${issue}/comments`;
    const fields = kind === "create"
      ? ["-f", `title=${bug.title}`, "-f", `body=${[...ticketLines, "", bug.body].join("\n")}`, "-f", "type=Bug",
        "-F", `milestone=${macFixesMilestone}`, "-F", `parent_issue_id=${macReliabilityParentId}`]
      : ["-f", `body=${bug.body}`];
    const run = spawnSync("gh", ["api", "--include", "-X", "POST", path, ...fields], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
    const [statusLine = "", ...lines] = run.stdout.split("\n");
    const headers = Object.fromEntries(lines.map(line => line.split(/:\s*/u)).filter(parts => parts.length === 2)
      .map(([name, value]) => [name?.toLowerCase() ?? "", value?.trim() ?? ""]));
    return { status: Number(statusLine.split(" ")[1]), retryAfterSeconds: retryDelaySeconds(headers, Date.now() / 1000) };
  };
}

export function findOpenIssue(repo: string, title: string): number | undefined {
  const run = spawnSync("gh", ["api", "--paginate", `repos/${repo}/issues?state=open&per_page=100`,
    "--jq", ".[] | select(.pull_request | not) | [.number, .title] | @tsv"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (run.status !== 0) throw new Error(`Could not list open issues: ${run.stderr}`);
  return run.stdout.split("\n")
    .filter(entry => entry.slice(entry.indexOf("\t") + 1) === title)
    .map(entry => Number(entry.slice(0, entry.indexOf("\t"))))
    .sort((a, b) => a - b)[0];
}
