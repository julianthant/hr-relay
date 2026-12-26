import { workStudyTasks } from "./work-study-tasks.js";
import { readExactTransactionTask } from "./tasks/read-exact-transaction.js";
import { readTransactionEmployeeTask } from "./tasks/read-transaction-employee.js";
import { readEmergencyContactsTask } from "./tasks/read-emergency-contacts.js";
import { readContactsWithOtherPhonesTask } from "./tasks/read-contacts-with-other-phones.js";
import { stageEmergencyContactTask } from "./tasks/stage-emergency-contact.js";
import { probeEmergencyContactTask } from "./tasks/match-emergency-contact-plan.js";
import { verifyEmergencyContactTask } from "./tasks/verify-emergency-contact-plan.js";
import { saveEmergencyContactTask } from "./tasks/save-emergency-contact.js";
import { readHireReceiptTask } from "./tasks/read-hire-receipt.js";
import { readHireFindingsTask } from "./tasks/read-hire-findings.js";
import { matchHireTask } from "./tasks/match-hire.js";
import { verifyHireTask } from "./tasks/verify-hire.js";
import { stageHireTask } from "./tasks/stage-hire.js";
import { createHireTask } from "./tasks/create-hire.js";
import { searchPersonMatchTask } from "./tasks/search-person-match.js";
import { compensationTasks } from "./compensation-tasks.js";

export const personnelTasks = Object.freeze({
  ...compensationTasks,
  ...workStudyTasks,
  readExactTransaction: readExactTransactionTask,
  readContactsWithOtherPhones: readContactsWithOtherPhonesTask,
  readEmergencyContacts: readEmergencyContactsTask, stageEmergencyContact: stageEmergencyContactTask,
  probeEmergencyContact: probeEmergencyContactTask, verifyEmergencyContact: verifyEmergencyContactTask, saveEmergencyContact: saveEmergencyContactTask,
  readHireReceipt: readHireReceiptTask, readHireFindings: readHireFindingsTask, matchHire: matchHireTask, verifyHire: verifyHireTask,
  stageHire: stageHireTask, createHire: createHireTask,
  readTransactionEmployee: readTransactionEmployeeTask,
  searchPersonMatch: searchPersonMatchTask,
});
