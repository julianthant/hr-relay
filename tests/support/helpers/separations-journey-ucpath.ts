import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { UCPATH_SMART_HR_SAVE_AND_SUBMIT_BUTTON, UcpathTransactionRowSchema } from "../../../src/models/ui/ucpath-smart-hr-termination.js";
import { UcpathTerminationEmploymentRecordObservationSchema } from "../../../src/models/ui/ucpath-termination-transactions.js";
import type { Clock } from "../../../src/rules/time/clock.js";
import { COMPOSITION_EID, COMPOSITION_UCPATH_NAME } from "./separations-composition-data.js";
import { createSeparationsSessionDrivers } from "./separations-session-drivers.js";

const LostSubmitSchema = z.enum(["landed", "not-landed", "crash"]);
export type LostSubmit = z.infer<typeof LostSubmitSchema>;
const TransactionsSchema = z.strictObject({ rows: z.array(UcpathTransactionRowSchema), employmentRecords: z.array(UcpathTerminationEmploymentRecordObservationSchema) });
type Transactions = z.infer<typeof TransactionsSchema>;

const PENDING_TERMINATION: Transactions = {
  rows: [{ transactionId: "T009000777", emplId: COMPOSITION_EID, action: "TER", approvalStatus: "Pending", startDate: "06/15/2026", displayedName: COMPOSITION_UCPATH_NAME }],
  employmentRecords: [{ transactionId: "T009000777", emplRecord: "0", positionNumber: "40012345" }],
};
const transactionsFile = (controls: string) => join(controls, "ucpath-transactions.json");
const clicksFile = (controls: string) => join(controls, "ucpath-clicks");
const lostSubmitFile = (controls: string) => join(controls, "lose-ucpath-submit");

const readTransactions = (controls: string): Transactions => existsSync(transactionsFile(controls))
  ? TransactionsSchema.parse(JSON.parse(readFileSync(transactionsFile(controls), "utf8"))) : structuredClone(PENDING_TERMINATION);

function takeLostSubmit(controls: string): LostSubmit | undefined {
  const file = lostSubmitFile(controls);
  if (!existsSync(file)) return undefined;
  const lost = LostSubmitSchema.parse(readFileSync(file, "utf8"));
  rmSync(file);
  return lost;
}

export function journeyUcpathControls(controls: string) {
  return {
    startWithNoTransactions() { writeFileSync(transactionsFile(controls), JSON.stringify({ rows: [], employmentRecords: [] })); },
    loseNextSubmit(lost: LostSubmit) { writeFileSync(lostSubmitFile(controls), lost); },
    awaitingReceipt: () => existsSync(join(controls, "awaiting-receipt")),
    clicks: () => existsSync(clicksFile(controls)) ? readFileSync(clicksFile(controls), "utf8").trimEnd().split("\n") : [],
    transactions: () => readTransactions(controls).rows.map(row => row.transactionId),
  };
}

export function journeySeparationsUcpath(controls: string, clock: Clock) {
  const sessions = createSeparationsSessionDrivers(clock);
  const { ucpath } = sessions;
  const driver = sessions.ucpathDriver();
  const load = () => { Object.assign(ucpath, readTransactions(controls)); };
  const submit = async (id: never, capability: never) => {
    const proof = await driver.commit(id, capability);
    writeFileSync(transactionsFile(controls), JSON.stringify({ rows: ucpath.rows, employmentRecords: ucpath.employmentRecords }));
    return proof;
  };
  load();
  return { ...driver,
    scanTerminationTransactions(input: Parameters<typeof driver.scanTerminationTransactions>[0]) {
      load();
      return driver.scanTerminationTransactions(input);
    },
    async commit(id: never, capability: never) {
      appendFileSync(clicksFile(controls), `${String(id)}\n`);
      const lost = id === UCPATH_SMART_HR_SAVE_AND_SUBMIT_BUTTON ? takeLostSubmit(controls) : undefined;
      if (lost === undefined) return submit(id, capability);
      if (lost !== "not-landed") await submit(id, capability);
      if (lost === "crash") {
        writeFileSync(join(controls, "awaiting-receipt"), "");
        return new Promise<never>(() => {});
      }
      throw new Error("Synthetic lost UCPath submission");
    } };
}
