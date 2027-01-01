import { Entry } from "@napi-rs/keyring";

export function blockKeychainWrites(reason: string) {
  const { setPassword, deletePassword } = Object.getOwnPropertyDescriptors(Entry.prototype);
  let attempted = false;
  const refuse = (): never => {
    attempted = true;
    throw new Error(reason);
  };
  Entry.prototype.setPassword = refuse;
  Entry.prototype.deletePassword = refuse;
  return {
    get attempted() { return attempted; },
    restore() { Object.defineProperties(Entry.prototype, { setPassword, deletePassword }); },
  };
}
