import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, it } from "vitest";
import { RuntimeAdmission } from "../../../../../src/backend/storage/admission/admission.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function syntheticAdmission() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "state-path-walk-")));
  roots.push(root);
  const stateRoot = join(root, "state"), artifactRoot = join(root, "artifacts");
  mkdirSync(stateRoot, { mode: 0o700 }); mkdirSync(artifactRoot, { mode: 0o700 });
  return { admission: RuntimeAdmission.issue.syntheticRoots(stateRoot, artifactRoot), statePath: join(stateRoot, "state.db") };
}

it("refuses a state-path walk on a released admission before the walk runs", () => {
  const { admission } = syntheticAdmission();
  admission.release();
  let walked = false;
  assert.throws(() => admission.checks.withStatePaths(() => { walked = true; }), /released/u);
  assert.equal(walked, false);
});

it("refuses the walk's result when the admission is released during the walk", () => {
  const { admission, statePath } = syntheticAdmission();
  assert.throws(() => admission.checks.withStatePaths(assertPath => {
    assertPath(statePath);
    admission.release();
    return "unproved";
  }), /released/u);
});

it("returns the walk's result and closes its path check once the walk ends", () => {
  const { admission, statePath } = syntheticAdmission();
  try {
    let check: ((path: string) => void) | undefined;
    assert.equal(admission.checks.withStatePaths(assertPath => { check = assertPath; assertPath(statePath); return "walked"; }), "walked");
    assert.ok(check);
    const closed = check;
    assert.throws(() => { closed(statePath); }, /state path walk closed/u);
  } finally { admission.release(); }
});
