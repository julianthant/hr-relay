import { once } from "node:events";
import { existsSync, readdirSync, rmSync, watch, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DuoSetupRefusal } from "../../../../src/backend/storage/configuration/duo-signing.js";
import type { WorkerBrowserSessionFactory } from "../../../../src/workflow-kit/session.js";

const POLL_MS = 25;
const FREEZE_LIMIT_MS = 60_000;
const searchReleased = (controls: string) => join(controls, "release");
const freezeRequest = (controls: string) => join(controls, "freeze");
const duoPush = (controls: string) => join(controls, "duo-push");
const duoMissing = (controls: string) => join(controls, "duo-not-set-up");

async function pushApproved(controls: string, signal: AbortSignal) {
  while (existsSync(duoPush(controls))) {
    signal.throwIfAborted();
    await new Promise(resolve => setTimeout(resolve, POLL_MS));
  }
}

export function contactControls(folder: string) {
  const staged = () => readdirSync(folder).filter(name => name.startsWith("staged-contact-"));
  const mark = (name: string) => writeFileSync(join(folder, name), "");
  return {
    loseResponse: () => mark("lose-contact"),
    race: () => mark("race-contact"),
    staged,
    async firstStage(signal: AbortSignal) {
      const observer = watch(folder);
      try {
        while (staged().length === 0) await once(observer, "change", { signal });
      } finally {
        observer.close();
      }
    },
    submissions: () => readdirSync(folder).filter(name => name.startsWith("submitted-contact-")),
    release() {
      mark("release-contact");
      mark("second-staged");
      mark("saving-contact");
    },
  };
}

export function journeyWorkerControls(controls: string) {
  return {
    holdSearch() { rmSync(searchReleased(controls)); },
    searchHeld: () => readdirSync(controls).some(name => name.startsWith("entered-")),
    releaseSearch() { writeFileSync(searchReleased(controls), ""); },
    freeze() { writeFileSync(freezeRequest(controls), ""); },
    frozen: () => readdirSync(controls).some(name => name.startsWith("frozen-")),
    thaw() { rmSync(freezeRequest(controls), { force: true }); },
    askForDuo() { writeFileSync(duoPush(controls), ""); },
    approveDuo() { rmSync(duoPush(controls)); },
    removeDuoSetup() { writeFileSync(duoMissing(controls), ""); },
  };
}

export function stayFrozen(controls: string, onFrozen: () => void) {
  if (!existsSync(freezeRequest(controls))) return;
  onFrozen();
  const cell = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
  const deadline = performance.now() + FREEZE_LIMIT_MS;
  while (existsSync(freezeRequest(controls))) {
    if (performance.now() > deadline) throw new Error("the journey never thawed its worker");
    Atomics.wait(cell, 0, 0, POLL_MS);
  }
}

export function journeySessionFactory(controls: string, factory: WorkerBrowserSessionFactory): WorkerBrowserSessionFactory {
  if (existsSync(duoMissing(controls))) throw new DuoSetupRefusal("DUO_READY_CREDENTIAL_REQUIRED");
  return { ...factory,
    async open(input) {
      const resource = await factory.open(input);
      return { ...resource, authentication: { ...resource.authentication,
        async authenticate(...request) {
          if (existsSync(duoPush(controls))) await input.duoCeremony.withCeremony(() => pushApproved(controls, input.signal));
          return resource.authentication.authenticate(...request);
        } } };
    } };
}
