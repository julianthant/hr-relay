import { once } from "node:events";
import { existsSync, readdirSync, rmSync, watch, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DuoSetupRefusal } from "../../../../src/backend/storage/configuration/duo-signing.js";
import type { WorkerBrowserSessionFactory } from "../../../../src/workflow-kit/session.js";

const POLL_MS = 25;
const searchReleased = (controls: string) => join(controls, "release");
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
    loseInquiryReply() { writeFileSync(join(controls, "lose-inquiry"), ""); },
    failSigner() { writeFileSync(join(controls, "fail-signer"), ""); },
    inquiryClicks: () => readdirSync(controls).filter(name => name.startsWith("inquiry-click-")).length,
    holdSearch() { rmSync(searchReleased(controls)); },
    searchHeld: () => readdirSync(controls).some(name => name.startsWith("entered-")),
    releaseSearch() { writeFileSync(searchReleased(controls), ""); },
    askForDuo() { writeFileSync(duoPush(controls), ""); },
    approveDuo() { rmSync(duoPush(controls)); },
    removeDuoSetup() { writeFileSync(duoMissing(controls), ""); },
  };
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
