import { existsSync, readFileSync, readdirSync, watch, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createDeterministicContactPersistence } from "../../../../src/backend/systems/ucpath/driver/contact-fake.js";
import { createDeterministicUcpathPersonOrgDriver } from "../../../../src/backend/systems/ucpath/driver/fake.js";
import { UcpathContactPageSnapshotSchema } from "../../../../src/models/ui/ucpath-emergency-contact.js";
import { systemClock } from "../../../../src/rules/time/clock.js";
import fixture from "../../fixtures/ui/ucpath/emergency-contact.fixture.json" with { type: "json" };

export function contactControls(folder: string) {
  const mark = (name: string) => writeFileSync(join(folder, name), "");
  return {
    loseResponse: () => mark("lose-contact"),
    race: () => mark("race-contact"),
    staged: () => readdirSync(folder).filter(name => name.startsWith("staged-contact-")),
    submissions: () => readdirSync(folder).filter(name => name.startsWith("submitted-contact-")),
    release: () => mark("release-contact"),
  };
}

async function untilMarked(folder: string, name: string) {
  await new Promise<void>(resolve => {
    const check = () => {
      if (!existsSync(join(folder, name))) return;
      observer.close();
      resolve();
    };
    const observer = watch(folder, check);
    check();
  });
}

export function contactJourneyDriver(folder: string) {
  const file = join(folder, "contacts.json");
  const racing = () => existsSync(join(folder, "race-contact"));
  const initial = UcpathContactPageSnapshotSchema.parse({ ...fixture.page, displayedEid: "10800001", displayedName: "Example, Manual" });
  const store = createDeterministicContactPersistence(initial, () => systemClock.now().toISOString());
  const session = store.session();
  const driver = createDeterministicUcpathPersonOrgDriver(undefined, undefined, session.port, {
    ...session.save,
    async save(capability) {
      await session.save.save(capability);
      writeFileSync(join(folder, `submitted-contact-${crypto.randomUUID()}`), "");
      if (racing()) {
        writeFileSync(join(folder, "saving-contact"), "");
        await untilMarked(folder, "release-contact");
      }
      if (existsSync(join(folder, "lose-contact"))) throw new Error("Synthetic lost Save response");
      writeFileSync(file, JSON.stringify(store.snapshot()));
    },
  });
  return {
    ...driver,
    async readEmergencyContacts(input: Parameters<typeof driver.readEmergencyContacts>[0]) {
      if (existsSync(file)) store.replacePersisted(UcpathContactPageSnapshotSchema.parse(JSON.parse(readFileSync(file, "utf8"))));
      return driver.readEmergencyContacts(input);
    },
    async stageEmergencyContact(...args: Parameters<typeof driver.stageEmergencyContact>) {
      const result = await driver.stageEmergencyContact(...args);
      if (racing()) {
        const first = args[0].contact.cellPhone === "2025550111";
        writeFileSync(join(folder, `staged-contact-${String(process.pid)}`), "");
        if (!first) writeFileSync(join(folder, "second-staged"), "");
        await untilMarked(folder, first ? "second-staged" : "saving-contact");
      }
      return result;
    },
  };
}
