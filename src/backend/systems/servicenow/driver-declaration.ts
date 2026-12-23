import { declareDriverFor } from "../../../workflow-kit/task-registry.js";
import type { z } from "zod";
import type { InquiryTarget, InquiryVerdictSchema } from "../../../models/systems/servicenow/inquiry.js";
import type { MutationCapability } from "../../../models/ui/driver.js";

export interface InquiryReceiptReader {
  readAttachment(ticketNumber: string): Promise<unknown>;
}

interface ServicenowDriver {
  readonly system: "servicenow";
  readonly inquiryReceipt?: InquiryReceiptReader;
  bindAttachment(target: InquiryTarget, bytes: Uint8Array): void;
  stage(target: InquiryTarget): Promise<void>;
  lookup(target: InquiryTarget): Promise<z.output<typeof InquiryVerdictSchema>>;
  submit(target: InquiryTarget, capability: MutationCapability): Promise<unknown>;
}

export const servicenowDriver = declareDriverFor<ServicenowDriver>()("servicenow", "semantic-ready");
export type { ServicenowDriver };
