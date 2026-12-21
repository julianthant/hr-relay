import { UcpathOathDriverSchema, type UcpathOathDriver } from "../../../../models/ui/ucpath-oath-signature.js";

export function refuseOathOperations(): UcpathOathDriver {
  return UcpathOathDriverSchema.parse({
    async readOathProfile() { throw new Error("UCPath fixture requires an explicit Oath Signature profile"); },
    async stageOathSignature() { throw new Error("UCPath fixture requires an explicit Oath Signature profile"); },
    async saveOathSignature() { throw new Error("UCPath fixture requires an explicit Oath Signature save"); },
  });
}
