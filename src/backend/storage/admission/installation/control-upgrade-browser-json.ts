import { canonicalJsonStringify } from "../../../../rules/validation/canonical-json.js";
import { parseStoppedBrowserRootUpgradeSource, type StoppedBrowserRootsDocument } from "../../browser-root-contract.js";

export function publishedBrowserJson(plan: StoppedBrowserRootsDocument): string {
  if (plan.roots.some(row => row.launch.state !== "closed" || row.native?.phase !== "observed")) throw new Error("runtime-control: profile-control-upgrade-browser-closure-unproved");
  return canonicalJsonStringify(parseStoppedBrowserRootUpgradeSource({ ...plan, roots: plan.roots.map(({ native: _native, ...row }) => row) }));
}
