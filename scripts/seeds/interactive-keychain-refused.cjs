function refuseKeychain(exports) {
  exports.Entry = class Entry {
    constructor() {
      throw new Error("interactive-rehearsal-keychain-refused");
    }
  };
}

refuseKeychain(this);
