import { createServicenowDriver } from "../../systems/servicenow/driver/interpreter.js";
import { servicenowLoginRecipe, verifyServicenowAuthenticatedApplication } from "../../systems/servicenow/login.js";
import { createOnbaseDriver } from "../../systems/onbase/driver/interpreter.js";
import { onbaseLoginRecipe, verifyOnbaseAuthenticatedApplication } from "../../systems/onbase/login.js";
import { onbaseSession } from "../../systems/onbase/session.js";

import type { BrowserDriver } from "../../../workflow-kit/task.js";
import type { Clock } from "../../../rules/time/clock.js";
import type { BrowserSystemId } from "../../../rules/identity/ids.js";
import type { AuthenticatedApplicationVerifier, SystemLoginRecipe } from "../../systems/browser-shared/login-contract.js";
import { createCrmOnboardingDriver } from "../../systems/crm/driver/interpreter.js";
import { createKualiRrssDocumentDriver } from "../../systems/kuali/driver/interpreter.js";
import { kualiLoginRecipe, verifyKualiAuthenticatedApplication } from "../../systems/kuali/session.js";
import { crmLoginRecipe, verifyCrmAuthenticatedApplication } from "../../systems/crm/session.js";
import { createI9Driver } from "../../systems/i9/driver/interpreter.js";
import { i9LoginRecipe, verifyI9AuthenticatedApplication } from "../../systems/i9/login.js";
import { createNewKronosTimecardDriver } from "../../systems/new-kronos/driver/interpreter.js";
import {
  newKronosLoginRecipe,
  verifyNewKronosAuthenticatedApplication,
} from "../../systems/new-kronos/session.js";
import { createUcpathPersonOrgDriver } from "../../systems/ucpath/driver/interpreter.js";
import { ucpathLoginRecipe, verifyUcpathAuthenticatedApplication } from "../../systems/ucpath/session.js";
import type { Page } from "playwright";
import { holdNativeViewport } from "./native-viewport.js";

export interface BrowserSystemBinding {
  readonly system: BrowserSystemId;
  readonly exclusive?: boolean;

  readonly createDriver: (page: Page, clock: Clock, assertCurrent: () => void) => BrowserDriver;
  readonly login: SystemLoginRecipe;

  readonly verifyAuthenticated: AuthenticatedApplicationVerifier;
}

export type BrowserSystemBindings = Readonly<Partial<Record<BrowserSystemId, BrowserSystemBinding>>>;

export const BROWSER_SYSTEM_BINDINGS: BrowserSystemBindings = Object.freeze({
  servicenow: Object.freeze({ system: "servicenow", createDriver: createServicenowDriver,
    login: servicenowLoginRecipe, verifyAuthenticated: verifyServicenowAuthenticatedApplication }),
  [onbaseSession.system]: Object.freeze({ system: onbaseSession.system, exclusive: onbaseSession.exclusive,
    createDriver: (page: Page, clock: Clock, assertCurrent: () => void): BrowserDriver => createOnbaseDriver(assertCurrent, page, clock),
    login: onbaseLoginRecipe, verifyAuthenticated: verifyOnbaseAuthenticatedApplication,
  }),
  ucpath: Object.freeze({
    system: "ucpath",
    createDriver: (page: Page, clock: Clock, assertCurrent: () => void): BrowserDriver => {
      const driver = createUcpathPersonOrgDriver(assertCurrent, page, clock);
      return Object.freeze({ ...driver,
        readTransactionFindings: holdNativeViewport(page, assertCurrent, driver.readTransactionFindings),
        scanTerminationTransactions: holdNativeViewport(page, assertCurrent, driver.scanTerminationTransactions),
        stagePendingTerminationSweep: holdNativeViewport(page, assertCurrent, driver.stagePendingTerminationSweep),
      });
    },
    login: ucpathLoginRecipe,
    verifyAuthenticated: verifyUcpathAuthenticatedApplication,
  }),
  crm: Object.freeze({
    system: "crm",
    createDriver: (page: Page, _clock: Clock, assertCurrent: () => void): BrowserDriver => createCrmOnboardingDriver(assertCurrent, page),
    login: crmLoginRecipe,
    verifyAuthenticated: verifyCrmAuthenticatedApplication,
  }),
  i9: Object.freeze({
    system: "i9",
    createDriver: (page: Page, clock: Clock, assertCurrent: () => void): BrowserDriver => createI9Driver(assertCurrent, page, clock),
    login: i9LoginRecipe,
    verifyAuthenticated: verifyI9AuthenticatedApplication,
  }),
  kuali: Object.freeze({
    system: "kuali",
    createDriver: (page: Page, clock: Clock, assertCurrent: () => void): BrowserDriver =>
      createKualiRrssDocumentDriver(assertCurrent, page, clock),
    login: kualiLoginRecipe,
    verifyAuthenticated: verifyKualiAuthenticatedApplication,
  }),
  "new-kronos": Object.freeze({
    system: "new-kronos",
    createDriver: (page: Page, clock: Clock, assertCurrent: () => void): BrowserDriver => {
      const driver = createNewKronosTimecardDriver(assertCurrent, page, clock);
      return Object.freeze({ ...driver,
        readSeparationTimecard: holdNativeViewport(page, assertCurrent, driver.readSeparationTimecard),
      });
    },
    login: newKronosLoginRecipe,
    verifyAuthenticated: verifyNewKronosAuthenticatedApplication,
  }),
} as const satisfies BrowserSystemBindings);
