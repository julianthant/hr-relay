import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { z } from "zod";
import { loadVitest, modulesOf, projectFor } from "../test/vitest-api.js";
import { proofEvidence, UpgradeProofError } from "./accounts-upgrade-proof.js";

const receiptRoot = tmpdir();
const root = fileURLToPath(new URL("../..", import.meta.url));
const file = join(root, "tests/backend/storage/admission/installation.login-removal.integration.test.ts");
const commit = z.string().regex(/^[0-9a-f]{40}$/u);

function checkedBuild(candidate: string) {
  const git = (args: string[]) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  if (git(["rev-parse", "HEAD"]) !== candidate || git(["status", "--porcelain"]) !== "") throw new UpgradeProofError("candidate-mismatch");
}

export function verifiedReceipt(candidate: string, cases: readonly { state: string; evidence: unknown }[]) {
  if (cases.some(test => test.state === "failed")) throw new UpgradeProofError("upgrade-case-failed");
  if (cases.some(test => test.state !== "passed")) throw new UpgradeProofError("upgrade-case-incomplete");
  return { candidate: commit.parse(candidate), source: "synthetic-v5", ...proofEvidence(cases.map(test => test.evidence)) };
}

async function runProof(candidate: string) {
  const { createVitest } = await loadVitest(root);
  const runner = await createVitest({ root, run: true, watch: false, maxWorkers: 1, reporters: [], update: false, retry: 0 });
  try {
    const project = projectFor(runner, file);
    if (!project) throw new UpgradeProofError("upgrade-proof-uncollected");
    const result = await runner.runTestSpecifications([project.createSpecification(file)]);
    if (result.unhandledErrors.length) throw new UpgradeProofError("upgrade-run-failed");
    const [row, extra] = modulesOf(result);
    if (!row || extra || row.module.moduleId !== file || row.error) {
      throw new UpgradeProofError("upgrade-module-failed");
    }
    const receipt = verifiedReceipt(candidate, row.tests.map(test => {
      const evidence: unknown = Reflect.get(test.meta(), "workspaceUpgrade");
      return { state: test.result().state, evidence };
    }));
    if (row.module.state() !== "passed") throw new UpgradeProofError("upgrade-module-failed");
    return receipt;
  } finally { await runner.close(); }
}

export function writeReceipt(receipt: ReturnType<typeof verifiedReceipt>) {
  const path = join(mkdtempSync(join(receiptRoot, "relay-workspace-upgrade-")), "receipt.json");
  writeFileSync(path, JSON.stringify(receipt, null, 2) + "\n", { flag: "wx", mode: 0o600, flush: true });
  return path;
}

async function main() {
  const { values } = parseArgs({ options: { candidate: { type: "string" }, help: { type: "boolean" } } });
  if (values.help) {
    process.stdout.write("npx tsx scripts/proof/accounts-upgrade-receipt.ts --candidate <clean-head-sha>\nRuns the synthetic stopped workspace integration proof only.\n");
    return;
  }
  const candidate = commit.parse(values.candidate);
  checkedBuild(candidate);
  const receipt = await runProof(candidate);
  checkedBuild(candidate);
  const path = writeReceipt(receipt);
  process.stdout.write(`Synthetic workspace upgrade passed. Receipt ${path}\n`);
}

const entry = process.argv[1];
if (entry !== undefined && pathToFileURL(entry).href === import.meta.url) {
  try { await main(); }
  catch (error) {
    const code = error instanceof UpgradeProofError ? error.message : "upgrade-receipt-unavailable";
    process.stderr.write(code + "\n");
    process.exitCode = 1;
  }
}
